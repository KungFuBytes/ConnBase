import {archiveServices,localServices,checkServices,planServices,projectServices,type AccountState,type ServiceSecret} from './serviceAccounts';
import type {StoredSnippet} from './snippetProfiles';
import type {SyncServiceItem} from '../../shared/types/sync';
import type {CryptoStore} from '../security/cryptoStore';
import {mergeProfiles} from './mergeProfiles';
import {checkNetwork,localNetwork,projectNetwork,loginLabel,readLogin,importLogin,profileItems,
  type NetworkData,type LocalAccess} from './network';
import {isDeepStrictEqual} from 'node:util';
import {matchIndex} from './matchIndex';
import {checkExtras,emptyExtras,extraCatalog,describeExtras,projectExtras,planExtras,type Extras,type SyncSources} from './extras';
import {randomUUID} from 'node:crypto';
import type {ConnectionConfig,ConnectionGroup} from '../../shared/types/connection';
import type {AppSettings,SavedSnippet} from '../../shared/types/workspace';
import {coverage,restoredScope,ScopeError,selected,validCoverage,validScope,type Coverage} from './scope';
import {preferenceKeys,type SyncCatalog,type SyncCounts,type SyncPlan,type SyncPreferences,type SyncScope} from '../../shared/types/sync';
import {validPluginLocale} from '../../shared/plugins/localization';
import {validObjectIdentity,sqlObjectKey,type SqlObjectIdentity} from '../../shared/types/objectPins';
import {isLabelName,labelKey,normalizeTagNames} from '../../shared/utils/connectionLabels';
import {isStoredConnection} from '../storage/connectionVault';
import {exportConnection,isConnectionGroup} from '../storage/exportConnection';
import {pinRevision,type StoredObjectPin} from '../storage/objectPins';

export interface SyncReceipt {target:string;digest:string}
export function validReceipts(rows?:SyncReceipt[]){
  const hash=(s:string)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
  return rows===undefined || (Array.isArray(rows) && rows.length<=128 &&
    rows.every(r=>r && Object.keys(r).length===2 && hash(r.target) && hash(r.digest)) &&
    new Set(rows.map(r=>r.target)).size===rows.length);
}
interface Catalog extends LocalAccess,AccountState {
  groups:ConnectionGroup[];
  tagNames:string[];
  snippets:SavedSnippet[];
  settings:AppSettings;
  objectPins?:StoredObjectPin[];
}
export interface Snapshot extends NetworkData,Extras {
  version:5;
  serviceSecrets:ServiceSecret[];
  coverage:Coverage;
  createdAt:string;
  groups:ConnectionGroup[];
  tagNames:string[];
  connections:ConnectionConfig[];
  snippets:SavedSnippet[];
  pins:{connectionId:string;object:SqlObjectIdentity}[];
  settings:SyncPreferences;
}

function allowed(value:object,keys:string[]){
  return !!value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).every(k=>keys.includes(k));
}
const date=(s:string)=>typeof s==='string' && Number.isFinite(Date.parse(s));
const list=(items:unknown[],limit=4096)=>Array.isArray(items) && items.length<=limit;
const labels=(names:string[])=>list(names) && names.every(isLabelName) && new Set(names.map(labelKey)).size===names.length;
function validPreferences(s:SyncPreferences,full:boolean){
  if(!allowed(s,[...preferenceKeys]))return false;
  if(full && !preferenceKeys.every(k=>k==='pluginLocale'||Object.hasOwn(s,k)))return false;
  const integer=(n:unknown,min:number,max:number)=>typeof n==='number'&&Number.isInteger(n)&&n>=min&&n<=max;
  return (!Object.hasOwn(s,'theme')||s.theme==='light'||s.theme==='dark') &&
    (!Object.hasOwn(s,'pluginLocale')||validPluginLocale(s.pluginLocale)) &&
    (!Object.hasOwn(s,'fontSize')||integer(s.fontSize,6,96)) &&
    (!Object.hasOwn(s,'defaultPageSize')||integer(s.defaultPageSize,1,10000)) &&
    (!Object.hasOwn(s,'sidebarWidth')||integer(s.sidebarWidth,210,480));
}

export function checkSnapshot(data:Snapshot){
  const invalid=()=>{throw Error('快照包含不支持的字段或无效引用。');};
  if(!allowed(data,['version','serviceSecrets','models','modelSecrets','panels','profiles','routes','profileSecrets','connectionSecrets','createdAt','coverage','settings','groups','tagNames','connections','snippets','pins']) ||
    data.version!==5 || !date(data.createdAt) || !validCoverage(data.coverage) ||
    !validPreferences(data.settings,data.coverage.allSettings) || !list(data.groups) ||
    !labels(data.tagNames) || !list(data.connections) || !list(data.snippets) || !list(data.pins,16384))invalid();
  if(!data.coverage.pins && data.pins.length)invalid();
  checkExtras(data);
  checkServices(data.serviceSecrets);
  if(!Array.isArray(data.profiles))invalid();
  if(!data.serviceSecrets.length&&!data.panels.length&&!data.models.length&&!data.profiles.length && !Object.keys(data.settings).length && !data.groups.length && !data.tagNames.length && !data.connections.length && !data.snippets.length)invalid();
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
  checkNetwork(data);
  if(!data.coverage.allConnections){
    const usedGroups=new Set(data.connections.map(c=>c.groupId));
    const usedTags=new Set(data.connections.flatMap(c=>c.tags??[]).map(labelKey));
    if(data.groups.some(g=>!usedGroups.has(g.id)) || data.tagNames.some(t=>!usedTags.has(labelKey(t))))invalid();
  }
  if(!data.snippets.every((s,i)=>allowed(s,['id','connectionId','title','description','content','tags','dbType','database','createdAt','updatedAt']) &&
    s.id==='s'+i && typeof s.title==='string' && !!s.title.trim() && typeof s.content==='string' &&
    typeof s.dbType==='string' && !!s.dbType && date(s.createdAt) && date(s.updatedAt) && labels(s.tags) &&
    (s.connectionId===undefined || ids.has(s.connectionId)) &&
    (s.description===undefined || typeof s.description==='string') &&
    (s.database===undefined || (!!s.connectionId && typeof s.database==='string' && s.dbType!=='sqlite'))))invalid();
  const pins=new Set<string>();
  for(const p of data.pins){
    if(!allowed(p,['connectionId','object']) || !ids.has(p.connectionId) || !validObjectIdentity(p.object))invalid();
    const key=p.connectionId+':'+sqlObjectKey(p.object);
    if(pins.has(key))invalid();
    pins.add(key);
  }
}

type Material=NetworkData & Extras & Pick<Snapshot,'serviceSecrets'|'groups'|'tagNames'|'connections'|'snippets'|'pins'|'settings'|'createdAt'>;

function available(settings:SyncPreferences){
  return preferenceKeys.filter(key=>settings[key]!==undefined);
}

function live(state:Catalog):Material{
  const revisions=new Map<string,string>();
  const pins:Snapshot['pins']=[];
  for(const pin of state.objectPins??[]){
    const id=pin.connectionId;
    const rev=revisions.get(id)??pinRevision(state.connections,id);
    revisions.set(id,rev);
    if(rev===pin.revision)pins.push({connectionId:id,object:pin.object});
  }
  return {serviceSecrets:[],...emptyExtras(),...localNetwork(state),connections:state.connections.map(c=>c.config),snippets:state.snippets,
    groups:state.groups,tagNames:state.tagNames,pins,createdAt:new Date().toISOString(),
    settings:{...state.settings,sidebarWidth:state.settings.sidebarWidth??244}};
}

// The picker only needs labels and stable references. No query text, credentials or file paths.
function catalog(data:Material,services:SyncServiceItem[],sources?:SyncSources,local?:LocalAccess):SyncCatalog{
  const rows=new Map(local?.connections.map(row=>[row.config.id,row]));
  return {
    services,
    ...(local?extraCatalog(sources):describeExtras(data,sources)),
    profiles:profileItems(data,local?.networkProfiles),
    connections:data.connections.map(c=>{
      const {id,name,env,type,host,port}=exportConnection(c);
      const values=local?rows.get(id)!.credentials:data.connectionSecrets[id];
      const route=c.route?(Object.hasOwn(data.routes,id)?data.routes[id]:'unbound'):undefined;
      return {id,name,env,type,host,port,route,login:values&&route!=='unbound'?loginLabel(c,values):undefined};
    }),
    snippets:data.snippets.map(({id,title,connectionId,dbType,updatedAt})=>({id,title,connectionId,dbType,updatedAt})),
    settings:available(data.settings),
  };
}

export function localCatalog(state:Catalog,crypto:CryptoStore,sources?:SyncSources){
  return catalog(live(state),localServices(state,crypto),sources,state);
}
export function archiveCatalog(data:Snapshot,state:Catalog,crypto:CryptoStore,sources?:SyncSources,reading?:StoredSnippet){
  return catalog(data,archiveServices(state,crypto,data.serviceSecrets,reading),sources);
}

// Filter before serializing or enforcing size limits. Renumber only selected rows.
function project(data:Material,scope:SyncScope,source?:Coverage,local?:{state:Catalog;crypto:CryptoStore;sources?:SyncSources}):Snapshot{
  if(!validScope(scope))throw new ScopeError();
  const rows=selected(data.connections,scope.connections,c=>c.id);
  const snippets=selected(data.snippets,scope.snippets,s=>s.id);
  const keys=selected(available(data.settings),scope.settings,k=>k);
  const aliases=new Map(rows.map((c,i)=>[c.id,'c'+i]));
  const used=new Set(rows.map(c=>c.groupId));
  const tags=new Set(rows.flatMap(c=>c.tags??[]).map(labelKey));
  const groups=scope.connections==='all'?data.groups:data.groups.filter(g=>used.has(g.id));
  const sections=new Map(groups.map((g,i)=>[g.id,'g'+i]));
  const tagNames=scope.connections==='all'?data.tagNames:data.tagNames.filter(t=>tags.has(labelKey(t)));
  const network=projectNetwork(data,scope,aliases,local);
  const extras=projectExtras(scope,source?data:undefined,local?.sources);
  const serviceSecrets=projectServices(scope.serviceSecrets,source?data.serviceSecrets:undefined,local);
  if(!serviceSecrets.length&&!extras.models.length&&!extras.panels.length&&!network.profiles.length&&!rows.length&&!snippets.length&&!groups.length&&!tagNames.length&&!keys.length)throw new ScopeError();
  const policy=coverage(scope);
  if(source && !source.allSettings)policy.allSettings=false;
  const result:Snapshot=JSON.parse(JSON.stringify({
    version:5,serviceSecrets,...network,...extras,createdAt:data.createdAt,coverage:policy,
    settings:Object.fromEntries(keys.map(k=>[k,data.settings[k]])),
    groups:groups.map(({id,name,color,order})=>({id:sections.get(id),name,color,order})),
    tagNames,
    connections:rows.map(c=>({...exportConnection(c),id:aliases.get(c.id),groupId:c.groupId?sections.get(c.groupId):undefined})),
    pins:scope.pins?data.pins.filter(p=>aliases.has(p.connectionId)).map(p=>({
      connectionId:aliases.get(p.connectionId),object:p.object,
    })):[],
    snippets:snippets.map((s,i)=>{
      const connectionId=s.connectionId?aliases.get(s.connectionId):undefined;
      return {id:'s'+i,title:s.title,description:s.description,content:s.content,tags:s.tags,dbType:s.dbType,
        connectionId,database:connectionId && s.dbType!=='sqlite'?s.database:undefined,
        createdAt:s.createdAt,updatedAt:s.updatedAt};
    }),
  }));
  checkSnapshot(result);
  if(Buffer.byteLength(JSON.stringify(result))>8*1024*1024)throw Error('工作台快照超过 8 MiB，请减少所选内容。');
  return result;
}

export function snapshot(state:Catalog,scope:SyncScope,crypto:CryptoStore,sources?:SyncSources){
  return project(live(state),scope,undefined,{state,crypto,sources});
}

export function restoreSelection(source:Snapshot,scope:SyncScope){
  checkSnapshot(source);
  const picked=project(source,scope,source.coverage);
  const partial=!isDeepStrictEqual(counts(picked),counts(source))||
    Object.keys(picked.settings).length!==Object.keys(source.settings).length;
  // On a complete restore retain the sender's policy so the same selection can be updated.
  return {data:partial?picked:source,partial};
}

export const counts=(s:Snapshot):SyncCounts=>({connections:s.connections.length,snippets:s.snippets.length,
  serviceSecrets:s.serviceSecrets.length,models:s.models.length,modelSecrets:Object.keys(s.modelSecrets).length,panels:s.panels.length,
  profiles:s.profiles.length,profileSecrets:Object.keys(s.profileSecrets).length,
  connectionSecrets:Object.keys(s.connectionSecrets).length,pins:s.pins.length,groups:s.groups.length,tags:s.tagNames.length});

const configValue=(c:ConnectionConfig)=>({...exportConnection(c),route:c.route,id:undefined,name:undefined,createdAt:undefined,updatedAt:undefined});
const sqlValue=(s:SavedSnippet)=>[s.dbType,s.connectionId,s.dbType==='sqlite'?undefined:s.database,s.content,s.description,s.tags];

export function merge(state:Catalog,data:Snapshot,crypto:CryptoStore,sources?:SyncSources,reading?:StoredSnippet){
  checkSnapshot(data);
  const plan:SyncPlan={serviceSecrets:0,models:0,panels:0,modelSecrets:Object.keys(data.modelSecrets).length,profiles:0,profileSecrets:Object.keys(data.profileSecrets).length,
    connectionSecrets:Object.keys(data.connectionSecrets).length,connections:0,groups:0,tags:0,pins:0,snippets:0,skipped:0,conflicts:[]};
  const accounts=planServices(state,crypto,data.serviceSecrets,plan,reading);
  const extras=planExtras(data,sources,plan);
  const {networkProfiles,aliases:hops}=mergeProfiles(crypto,state.networkProfiles??[],data,plan);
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
  const prior=new Map(connections.map(c=>[c.config.id,c]));
  const match=matchIndex(connections.map(({config:c})=>({id:c.id,name:c.name,value:configValue(c)})));
  for(const row of data.connections){
    const login=data.connectionSecrets[row.id];
    const route=data.routes[row.id]?.map(n=>hops.get(n)!)??row.route;
    const config={...row};
    if(route)config.route=route;
    if(row.groupId)config.groupId=sections.get(row.groupId)!;
    if(row.tags)config.tags=normalizeTagNames(row.tags,tagNames);
    const {id,name,fresh}=match(row.name,configValue(config),key=>{
      const old=prior.get(key)!;
      if(!login)return !Object.keys(old.credentials).length;
      return !!loginLabel(old.config,old.credentials)&&isDeepStrictEqual(readLogin(crypto,old),login);
    });
    aliases.set(row.id,id);
    if(!fresh){plan.skipped++;continue;}
    if(name!==row.name)plan.conflicts.push({kind:'connection',name:row.name,copy:name});
    connections.push(importLogin(crypto,structuredClone({...config,id,name}),login));
    plan.connections++;
  }
  const snippets=state.snippets.slice(),sqlIds:string[]=[];
  const similar=matchIndex(snippets.map(s=>({id:s.id,name:s.title,value:sqlValue(s)})));
  for(const row of data.snippets){
    const s={...row,connectionId:row.connectionId?aliases.get(row.connectionId):undefined};
    const {id,name,fresh}=similar(s.title,sqlValue(s));
    sqlIds.push(id);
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
  const settings={...state.settings,...data.settings};
  const scope=restoredScope(data.coverage,[...aliases.values()],sqlIds,available(data.settings),
    [...hops.values()].map(p=>p.id),Object.keys(data.connectionSecrets).map(c=>aliases.get(c)!),
    Object.keys(data.profileSecrets).map(n=>hops.get(n)!.id),extras.models,extras.modelSecrets,extras.panels,accounts.ids);
  return {plan,scope,changes:extras.changes,patch:{...accounts.patch,networkProfiles,connections,groups,tagNames,settings,snippets,objectPins}};
}
