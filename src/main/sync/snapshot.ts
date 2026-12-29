import {isDeepStrictEqual} from 'node:util';
import {randomUUID,createHash} from 'node:crypto';
import type {ConnectionConfig,ConnectionGroup} from '../../shared/types/connection';
import type {AppSettings,SavedSnippet} from '../../shared/types/workspace';
import type {SyncCounts,SyncPlan} from '../../shared/types/sync';
import {validPluginLocale} from '../../shared/plugins/localization';
import {validObjectIdentity,sqlObjectKey,type SqlObjectIdentity} from '../../shared/types/objectPins';
import {isLabelName,labelKey,normalizeTagNames} from '../../shared/utils/connectionLabels';
import {isStoredConnection,type StoredConnection} from '../storage/connectionVault';
import {exportConnection,isConnectionGroup} from '../storage/exportConnection';
import {pinRevision,type StoredObjectPin} from '../storage/objectPins';

export interface SyncReceipt {target:string;digest:string}
export function validReceipts(rows?:SyncReceipt[]){
  const hash=(s:string)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
  return rows===undefined || (Array.isArray(rows) && rows.length<=128 &&
    rows.every(r=>r && Object.keys(r).length===2 && hash(r.target) && hash(r.digest)) &&
    new Set(rows.map(r=>r.target)).size===rows.length);
}
interface Catalog {
  connections:StoredConnection[];
  groups:ConnectionGroup[];
  tagNames:string[];
  snippets:SavedSnippet[];
  settings:AppSettings;
  objectPins?:StoredObjectPin[];
}
export interface Snapshot {
  version:1;
  createdAt:string;
  groups:ConnectionGroup[];
  tagNames:string[];
  connections:ConnectionConfig[];
  snippets:SavedSnippet[];
  pins:{connectionId:string;object:SqlObjectIdentity}[];
  settings:Omit<AppSettings,'confirmBeforeDestructive'>;
}

function allowed(value:object,keys:string[]){
  return !!value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).every(k=>keys.includes(k));
}
const date=(s:string)=>typeof s==='string' && Number.isFinite(Date.parse(s));
const list=(items:unknown[],limit=4096)=>Array.isArray(items) && items.length<=limit;
const labels=(names:string[])=>list(names) && names.every(isLabelName) && new Set(names.map(labelKey)).size===names.length;
function validPreferences(s:Snapshot['settings']){
  return allowed(s,['fontSize','theme','defaultPageSize','pluginLocale','sidebarWidth']) &&
    ['light','dark'].includes(s.theme) && (s.pluginLocale===undefined || validPluginLocale(s.pluginLocale)) &&
    Number.isInteger(s.fontSize) && s.fontSize>=6 && s.fontSize<=96 &&
    Number.isInteger(s.defaultPageSize) && s.defaultPageSize>0 && s.defaultPageSize<=10000 &&
    typeof s.sidebarWidth==='number' && Number.isInteger(s.sidebarWidth) && s.sidebarWidth>=210 && s.sidebarWidth<=480;
}

export function checkSnapshot(data:Snapshot){
  const invalid=()=>{throw Error('快照包含不支持的字段或无效引用。');};
  if(!allowed(data,['version','createdAt','settings','groups','tagNames','connections','snippets','pins']) ||
    data.version!==1 || !date(data.createdAt) || !validPreferences(data.settings) || !list(data.groups) ||
    !labels(data.tagNames) || !list(data.connections) || !list(data.snippets) || !list(data.pins,16384))invalid();
  if(!data.groups.every((g,i)=>allowed(g,['id','name','order','color']) && g.id==='g'+i && isConnectionGroup(g)) ||
    !labels(data.groups.map(g=>g.name)))invalid();
  const groups=new Set(data.groups.map(g=>g.id));
  const tags=new Set(data.tagNames.map(labelKey));
  const ids=new Set<string>();
  data.connections.forEach((c,i)=>{
    if(!c || c.id!=='c'+i || !date(c.createdAt) || !date(c.updatedAt) || !isStoredConnection({config:c,credentials:{}}) ||
      !isDeepStrictEqual(c,JSON.parse(JSON.stringify(exportConnection(c)))) ||
      (c.groupId!==undefined && !groups.has(c.groupId)) ||
      (c.tags!==undefined && (!labels(c.tags) || !c.tags.every(t=>tags.has(labelKey(t))))))invalid();
    ids.add(c.id);
  });
  if(!data.snippets.every((s,i)=>allowed(s,['id','connectionId','title','description','content','tags','dbType','database','createdAt','updatedAt']) &&
    s.id==='s'+i && typeof s.title==='string' && !!s.title.trim() && typeof s.content==='string' &&
    typeof s.dbType==='string' && !!s.dbType && date(s.createdAt) && date(s.updatedAt) && labels(s.tags) &&
    (s.connectionId===undefined || ids.has(s.connectionId)) &&
    (s.description===undefined || typeof s.description==='string') &&
    (s.database===undefined || (typeof s.database==='string' && s.dbType!=='sqlite'))))invalid();
  const pins=new Set<string>();
  for(const p of data.pins){
    if(!allowed(p,['connectionId','object']) || !ids.has(p.connectionId) || !validObjectIdentity(p.object))invalid();
    const key=p.connectionId+':'+sqlObjectKey(p.object);
    if(pins.has(key))invalid();
    pins.add(key);
  }
}

// Re-number all references within the archive. Local credentials, trust and capabilities stay in this process.
export function snapshot(state:Catalog,includeSql:boolean):Snapshot{
  const aliases=new Map(state.connections.map(({config},i)=>[config.id,'c'+i]));
  const sections=new Map(state.groups.map((g,i)=>[g.id,'g'+i]));
  const {pluginLocale,theme,fontSize,defaultPageSize,sidebarWidth}=state.settings;
  const revisions=new Map<string,string>();
  const pins:Snapshot['pins']=[];
  for(const pin of state.objectPins??[]){
    const id=pin.connectionId;
    const rev=revisions.get(id)??pinRevision(state.connections,id);
    revisions.set(id,rev);
    if(rev===pin.revision)pins.push({connectionId:aliases.get(id)!,object:pin.object});
  }
  const result:Snapshot=JSON.parse(JSON.stringify({
    version:1,createdAt:new Date().toISOString(),pins,
    settings:{pluginLocale,theme,fontSize,defaultPageSize,sidebarWidth:sidebarWidth??244},
    groups:state.groups.map(({id,name,color,order})=>({id:sections.get(id),name,color,order})),
    tagNames:state.tagNames,
    connections:state.connections.map(({config:c})=>({...exportConnection(c),
      id:aliases.get(c.id),groupId:c.groupId?sections.get(c.groupId):undefined})),
    snippets:includeSql?state.snippets.map((s,i)=>({
      id:'s'+i,title:s.title,description:s.description,content:s.content,tags:s.tags,dbType:s.dbType,
      connectionId:s.connectionId?aliases.get(s.connectionId):undefined,
      database:s.dbType==='sqlite'?undefined:s.database,createdAt:s.createdAt,updatedAt:s.updatedAt,
    })):[],
  }));
  checkSnapshot(result);
  if(Buffer.byteLength(JSON.stringify(result))>8*1024*1024)throw Error('工作台快照超过 8 MiB，请减少收藏的 SQL。');
  return result;
}

export const counts=(s:Snapshot):SyncCounts=>({connections:s.connections.length,snippets:s.snippets.length,
  pins:s.pins.length,groups:s.groups.length,tags:s.tagNames.length});

// A shared name is never sufficient to select a target. Compare the complete portable record.
// Returning an unchanged copy on the next restore prevents duplicate rows and duplicate SQL.
function matchIndex(rows:{id:string;name:string;value:unknown}[]){
  // Two local profiles can differ only by non-portable fields (passwords or file paths).
  // Each existing row may satisfy at most one incoming row.
  const names=new Map<string,Map<string,string[]>>();
  const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  function add(name:string,id:string,digest:string){
    if(!names.has(name))names.set(name,new Map());
    const contents=names.get(name)!;
    if(!contents.has(digest))contents.set(digest,[]);
    contents.get(digest)!.push(id);
  }
  for(const row of rows.slice().reverse())add(row.name,row.id,hash(row.value));
  return (original:string,value:unknown)=>{
    const digest=hash(value);
    let name=original;
    for(let n=1;names.has(name);n++){
      const known=names.get(name)!.get(digest)?.pop();
      if(known)return {id:known,name,fresh:false};
      name=original+' (同步副本 '+n+')';
    }
    const id=randomUUID();
    names.set(name,new Map());
    return {id,name,fresh:true};
  };
}
const configValue=(c:ConnectionConfig)=>({...exportConnection(c),id:undefined,name:undefined,createdAt:undefined,updatedAt:undefined});
const sqlValue=(s:SavedSnippet)=>[s.dbType,s.connectionId,s.dbType==='sqlite'?undefined:s.database,s.content,s.description,s.tags];

export function merge(state:Catalog,data:Snapshot,applySettings:boolean){
  checkSnapshot(data);
  const plan:SyncPlan={connections:0,groups:0,tags:0,pins:0,snippets:0,skipped:0,conflicts:[]};
  const groups=state.groups.slice(),sections=new Map<string,string>();
  const byName=new Map(groups.map(g=>[labelKey(g.name),g.id]));
  for(const g of data.groups){
    let id=byName.get(labelKey(g.name));
    if(!id){id=randomUUID();groups.push({...g,id});plan.groups++;}
    sections.set(g.id,id);
  }
  const tagNames=normalizeTagNames([...state.tagNames,...data.tagNames]);
  plan.tags=tagNames.length-state.tagNames.length;
  const connections=state.connections.slice(),aliases=new Map<string,string>();
  const match=matchIndex(connections.map(({config:c})=>({id:c.id,name:c.name,value:configValue(c)})));
  for(const row of data.connections){
    const config={...row,groupId:row.groupId?sections.get(row.groupId):undefined,
      tags:row.tags?normalizeTagNames(row.tags,tagNames):undefined};
    const {id,name,fresh}=match(row.name,configValue(config));
    aliases.set(row.id,id);
    if(!fresh){plan.skipped++;continue;}
    if(name!==row.name)plan.conflicts.push({kind:'connection',name:row.name,copy:name});
    connections.push({config:structuredClone({...config,id,name}),credentials:{}});
    plan.connections++;
  }
  const snippets=state.snippets.slice();
  const similar=matchIndex(snippets.map(s=>({id:s.id,name:s.title,value:sqlValue(s)})));
  for(const row of data.snippets){
    const s={...row,connectionId:row.connectionId?aliases.get(row.connectionId):undefined};
    const {id,name,fresh}=similar(s.title,sqlValue(s));
    if(!fresh){plan.skipped++;continue;}
    if(name!==s.title)plan.conflicts.push({kind:'snippet',name:s.title,copy:name});
    snippets.push(structuredClone({...s,id,title:name}));
    plan.snippets++;
  }
  const objectPins=state.objectPins?.slice()??[];
  const saved=new Set(objectPins.map(p=>JSON.stringify([p.connectionId,p.revision,sqlObjectKey(p.object)])));
  const revisions=new Map<string,string>();
  for(const pin of data.pins){
    const connectionId=aliases.get(pin.connectionId)!;
    const revision=revisions.get(connectionId)??pinRevision(connections,connectionId);
    revisions.set(connectionId,revision);
    const key=JSON.stringify([connectionId,revision,sqlObjectKey(pin.object)]);
    if(saved.has(key)){plan.skipped++;continue;}
    saved.add(key);
    objectPins.push({id:randomUUID(),connectionId,revision,object:structuredClone(pin.object)});
    plan.pins++;
  }
  const settings=applySettings?{...state.settings,...data.settings}:state.settings;
  return {plan,patch:{connections,groups,tagNames,settings,snippets,objectPins}};
}
