import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import type {McpBridgeConfig,McpClient,McpClientChange,McpClientPolicy,McpClientReceipt,McpDiscovery} from '../../shared/types/agent';

const hex=/^[a-f0-9]{64}$/;
const id=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const tool=/^(?:[a-zA-Z0-9_.-]{1,128}|(?:plugin|builtin):\*|plugin:[a-z0-9]+(?:[.-][a-z0-9]+)*:\*)$/;
const unsafe=/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/;
const digest=(text:string)=>createHash('sha256').update(text).digest();
const exact=(o:unknown,keys:string[]):o is Record<string,unknown>=>!!o && typeof o==='object' &&
  !Array.isArray(o) && keys.length===Object.keys(o).length && keys.every(k=>Object.hasOwn(o,k));
const text=(value:unknown,max:number):value is string=>typeof value==='string' && value.length>0 &&
  value.length<=max && value===value.trim() && !unsafe.test(value);
const policyKeys=['name','connections','tools','discovery'];

function list(value:unknown,limit:number,valid:(s:string)=>boolean):value is string[]{
  return Array.isArray(value) && value.length<=limit && new Set(value).size===value.length &&
    value.every(s=>text(s,160)&&valid(s));
}
function validPolicy(value:Record<string,unknown>):value is Record<string,unknown> & McpClientPolicy{
  return text(value.name,48) && list(value.tools,512,s=>tool.test(s)) &&
    list(value.connections,512,()=>true) && !(value.connections.length>1 && value.connections.includes('*')) &&
    (value.discovery==='auto'||value.discovery==='flat'||value.discovery==='lazy'||value.discovery==='both');
}
export function validClients(value:unknown):value is McpClient[]{
  return Array.isArray(value) && value.length<=32 && value.every(c=>exact(c,[...policyKeys,'id','fingerprint']) &&
    text(c.id,36) && id.test(c.id) && text(c.fingerprint,64) && hex.test(c.fingerprint) && validPolicy(c)) &&
    ['id','name','fingerprint'].every(field=>new Set(value.map(c=>c[field].toLowerCase())).size===value.length);
}
export function validBridge(value:unknown):value is McpBridgeConfig{
  return exact(value,['enabled','excludeProd','port','cliToken','clients','allowedConnectionIds']) &&
    typeof value.enabled==='boolean' && typeof value.excludeProd==='boolean' && typeof value.port==='number' &&
    Number.isInteger(value.port) && value.port>=0 && value.port<=65535 &&
    text(value.cliToken,64) && hex.test(value.cliToken) && validClients(value.clients) &&
    list(value.allowedConnectionIds,10000,s=>s!=='*');
}
export function issueClient(policy:unknown,clientId=randomUUID() as string){
  if(!exact(policy,policyKeys)||!validPolicy(policy))throw Error('请检查客户端名称、工具、连接和发现模式');
  const token=randomBytes(32).toString('hex');
  const record:McpClient={...structuredClone(policy),id:clientId,fingerprint:digest(token).toString('hex')};
  return {token,record};
}
export function clientChange(clients:McpClient[],change:McpClientChange):McpClientReceipt{
  if(!change || typeof change!=='object')throw Error('请检查 MCP 客户端操作');
  if(change.kind==='create' && exact(change,['kind','policy'])){
    const {record,token}=issueClient(change.policy);
    clients.push(record);
    if(!validClients(clients))throw Error('客户端名称不能重复，最多可创建 32 个客户端');
    return {id:record.id,token};
  }
  const index=clients.findIndex(c=>'id' in change && c.id===change.id);
  const current=clients[index];
  if(!current)throw Error('MCP 客户端不存在，请刷新');
  const {id,fingerprint,...policy}=current;
  if(change.kind==='rotate' && exact(change,['kind','id'])){
    const issued=issueClient(policy,id);
    clients[index]=issued.record;
    return {id,token:issued.token};
  }
  if(change.kind==='remove' && exact(change,['kind','id']))clients.splice(index,1);
  else if(change.kind==='update' && exact(change,['kind','id','policy']) &&
    exact(change.policy,policyKeys) && validPolicy(change.policy)){
    clients[index]={...structuredClone(change.policy),id,fingerprint};
    if(!validClients(clients))throw Error('客户端名称不能重复');
  }else throw Error('请检查客户端操作、名称、工具和连接');
  return {id};
}
export function matchClient(clients:McpClient[],token:string){
  if(!hex.test(token))return;
  const input=digest(token);
  return clients.find(c=>timingSafeEqual(input,Buffer.from(c.fingerprint,'hex')));
}
export function allowsConnection(client:McpClient,connectionId:string){
  return client.connections.includes('*') || client.connections.includes(connectionId);
}
export function allowedTool(client:McpClient,name:string,pluginId?:string){
  return client.tools.includes(name) || (pluginId ?
    client.tools.includes('plugin:*') || client.tools.includes('plugin:'+pluginId+':*') :
    client.tools.includes('builtin:*'));
}
export function pluginDiscovery(mode:McpDiscovery,count:number){
  return {flat:mode==='flat'||mode==='both'||(mode==='auto'&&count<=40),
    lazy:count>0 && (mode==='lazy'||mode==='both'||(mode==='auto'&&count>40))};
}
