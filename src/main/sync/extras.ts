import {createHash} from 'node:crypto';
import type {AgentStore} from '../agent/agentStore';
import type {ModelProfile} from '../../shared/types/agent';
import type {LocalTool} from '../../shared/types/localTools';
import type {SyncScope,SyncPanelItem,SyncModelItem,SyncPlan} from '../../shared/types/sync';
import {isToolVersion} from '../../shared/utils/toolVersion';
import {isPluginId} from '../tools/localToolExtension';
import {identity} from '../plugins/extensionGrants';
import {validKey,validValue,checkQuota,type PanelStorage} from '../plugins/panelStorage';
import {ScopeError,selected} from './scope';
import type {PreparedChange} from './restoreBatch';
import {matchIndex} from './matchIndex';

export interface SyncSources {agent:AgentStore;storage:PanelStorage;list:()=>LocalTool[]}
type Model=Omit<ModelProfile,'isBuiltin'|'savedApiKey'|'apiKey'>;
interface Entry {pluginId:string;version:string;scope:string;key:string;value:string}
export interface Extras {
  models:Model[];
  modelSecrets:Record<string,string>;
  panels:Entry[];
}
export const emptyExtras=():Extras=>({models:[],modelSecrets:{},panels:[]});
export const entryId=(p:Entry)=>p.scope+':'+p.key;

function meta({id,name,kind,model,baseUrl,temperature,maxTokens}:Model):Model{
  return {id,name,kind,model,baseUrl,temperature,maxTokens};
}
function validModel(p:Model){
  const safe=(v:string,max=256)=>typeof v==='string'&&!!v.trim()&&v.length<=max&&!/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(v);
  if(!p||!safe(p.name,512)||!safe(p.model)||!safe(p.baseUrl,2048)||
    Object.keys(p).some(k=>!Object.hasOwn(meta(p),k))||
    !['deepseek-builtin','openai-compatible','anthropic'].includes(p.kind)||
    (p.temperature!==undefined&&(!Number.isFinite(p.temperature)||p.temperature<0||p.temperature>1.5))||
    (p.maxTokens!==undefined&&(!Number.isSafeInteger(p.maxTokens)||p.maxTokens<=0)))return false;
  try{
    const u=new URL(p.baseUrl);
    return ['https:','http:'].includes(u.protocol)&&!u.username&&!u.password&&!u.search&&!u.hash;
  }catch{return false;}
}
export function checkExtras({models,modelSecrets,panels}:Extras){
  const invalid=()=>{throw Error('快照中的模型或面板设置无效。');};
  if(!Array.isArray(models)||models.length>4096||!models.every((m,i)=>validModel(m)&&m.id==='m'+i)||
    !modelSecrets||Object.getPrototypeOf(modelSecrets)!==Object.prototype||
    !Array.isArray(panels)||panels.length>4096)invalid();
  const ids=new Set(models.map(p=>p.id));
  for(const [id,key] of Object.entries(modelSecrets)){
    if(!ids.has(id)||typeof key!=='string'||!key.trim()||key.length>16384||/[\r\n\0]/.test(key))invalid();
  }
  const seen=new Map<string,{owner:string;entries:Map<string,string>}>();
  for(const p of panels){
    if(!p||Object.keys(p).length!==5||typeof p.pluginId!=='string'||!isPluginId(p.pluginId,false)||
      typeof p.version!=='string'||!isToolVersion(p.version)||typeof p.scope!=='string'||!/^[0-9a-f]{64}$/.test(p.scope)||
      !validKey(p.key)||!validValue(p.value))invalid();
    const owner=p.pluginId+'@'+p.version;
    const group=seen.get(p.scope)??{owner,entries:new Map<string,string>()};
    if(group.owner!==owner||group.entries.has(p.key))invalid();
    group.entries.set(p.key,p.value);
    seen.set(p.scope,group);
  }
  for(const item of seen.values())checkQuota(item.entries);
}

function authorized(s?:SyncSources){
  const tools=s?.list().filter(t=>s.storage.canSync(t))??[];
  return new Map(tools.map(t=>[identity(t),t]));
}
const matching=(tool:LocalTool|undefined,p:Entry)=>tool?.id===p.pluginId&&tool.version===p.version;

function localPanels(s:SyncSources,ids?:string[]){
  const rows:Entry[]=[];
  const wanted=ids&&new Set(ids.map(id=>id.split(':')[0]));
  for(const [scope,tool] of authorized(s)){
    if(wanted&&!wanted.has(scope))continue;
    for(const [key,value] of s.storage.syncEntries(tool)){
      rows.push({scope,pluginId:tool.id,version:tool.version,key,value});
    }
  }
  return rows;
}

function modelItem({id,name,kind,model,baseUrl}:Model,hasKey:boolean):SyncModelItem{
  return {id,name,kind,model,baseUrl,hasKey};
}

function panelItems(rows:Entry[],s?:SyncSources):SyncPanelItem[]{
  const tools=rows.length?authorized(s):new Map<string,LocalTool>();
  return rows.map(p=>({id:entryId(p),pluginId:p.pluginId,version:p.version,key:p.key,
    available:matching(tools.get(p.scope),p)}));
}

export function describeExtras(data:Extras,s?:SyncSources){
  return {models:data.models.map(p=>modelItem(p,Object.hasOwn(data.modelSecrets,p.id))),
    panels:panelItems(data.panels,s)};
}

export function extraCatalog(s?:SyncSources){
  return {models:s?s.agent.syncProfiles().map(p=>modelItem(p,!!p.apiKey?.trim())):[],
    panels:s?panelItems(localPanels(s),s):[]};
}

// A second process may edit a selected key without incrementing this instance's revision.
// Include missing entries as well so a new local value always needs a replacement preview.
export function panelStamp(ids:string[],s?:SyncSources){
  if(!ids.length||!s)return '';
  const entries=new Map(localPanels(s,ids).map(p=>[entryId(p),p.value]));
  const state=ids.map(id=>[id,entries.get(id)??null]);
  return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

export function projectExtras(scope:SyncScope,archive?:Extras,s?:SyncSources):Extras{
  const data=emptyExtras();
  if(scope.models.length){
    const rows=archive?.models??s?.agent.syncProfiles()??[];
    const models=selected(rows,scope.models,p=>p.id);
    const keys=new Set(scope.modelSecrets);
    for(const source of models){
      const id='m'+data.models.length;
      data.models.push({...meta(source),id});
      if(keys.delete(source.id)){
        const value=archive?archive.modelSecrets[source.id]:(source as ModelProfile).apiKey;
        if(!value?.trim())throw new ScopeError();
        data.modelSecrets[id]=value;
      }
    }
    if(keys.size)throw new ScopeError();
  }
  if(scope.panels.length){
    const rows=archive?.panels??(s?localPanels(s,scope.panels):[]);
    data.panels=selected(rows,scope.panels,entryId);
  }
  return data;
}

export function planExtras(data:Extras,s:SyncSources|undefined,plan:SyncPlan){
  const changes:PreparedChange[]=[],models:string[]=[],modelSecrets:string[]=[];
  if(data.models.length){
    if(!s)throw Error('模型配置不可用。');
    const value=(p:Model)=>[p.kind,p.baseUrl,p.model,p.temperature,p.maxTokens];
    const local=s.agent.syncProfiles(),byId=new Map(local.map(p=>[p.id,p]));
    const match=matchIndex(local.map(p=>({id:p.id,name:p.name,value:value(p)})));
    const added:ModelProfile[]=[];
    for(const row of data.models){
      const apiKey=data.modelSecrets[row.id];
      const {id,name,fresh}=match(row.name,value(row),id=>(byId.get(id)?.apiKey||undefined)===apiKey);
      models.push(id);
      if(apiKey)modelSecrets.push(id);
      if(!fresh){plan.skipped++;continue;}
      added.push({...meta(row),id,name,apiKey});
      if(name!==row.name)plan.conflicts.push({kind:'model',name:row.name,copy:name});
    }
    plan.models=added.length;
    if(added.length)changes.push(s.agent.prepareProfiles(added));
  }
  if(data.panels.length){
    const tools=authorized(s);
    const grouped=new Map<LocalTool,Map<string,string>>();
    for(const p of data.panels){
      const tool=tools.get(p.scope);
      if(!tool||!matching(tool,p))throw Error('请先安装并启用相同的插件包，授予面板存储权限后再恢复。');
      const group=grouped.get(tool)??new Map<string,string>();
      group.set(p.key,p.value);
      grouped.set(tool,group);
    }
    for(const [tool,group] of grouped){
      const {change,added,skipped,replaced}=s!.storage.prepareEntries(tool,group);
      plan.panels+=added+replaced.length;
      plan.skipped+=skipped;
      if(change)changes.push(change);
      for(const key of replaced)plan.conflicts.push({kind:'panel',name:tool.id,copy:key});
    }
  }
  return {changes,models,modelSecrets,panels:data.panels.map(entryId)};
}
