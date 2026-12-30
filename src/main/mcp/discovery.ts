import type {PluginCapability} from '../plugins/capabilities';
import type {McpClient} from '../../shared/types/agent';
import {pluginDiscovery} from './clientPolicy';

const property={type:'string',minLength:1,maxLength:128};
function descriptor(name:string,description:string,properties:Record<string,unknown>,required:string[]){
  return {name,description,inputSchema:{type:'object',additionalProperties:false,properties,required}};
}
const catalog=descriptor('connbase_plugin_list','列出当前客户端可调用的插件，可按标识或名称筛选。',{query:property},[]);
const schemas=descriptor('connbase_plugin_tools','查看一个插件可调用的工具名称和参数定义。',{pluginId:property},['pluginId']);
const invoke=descriptor('connbase_plugin_call','按插件标识、完整工具名和参数对象调用已授权工具。',
  {pluginId:property,tool:property,arguments:{type:'object'}},['pluginId','tool','arguments']);
const describe=({toolName,info}:PluginCapability)=>({
  name:toolName,inputSchema:info.inputSchema,description:'ConnBase 插件 '+info.id+' · '+info.name+'。'+info.description,
});

export function pluginDescriptors(client:McpClient,visible:PluginCapability[]){
  const {flat,lazy}=pluginDiscovery(client.discovery,visible.length);
  return [...(flat?visible.map(describe):[]),...(lazy?[catalog,schemas,invoke]:[])];
}
export type PluginRoute =
  | {action:'invoke';plugin:PluginCapability;args:unknown}
  | {action:'list';data:unknown}
  | {action:'invalid'};

/** Only the already filtered capabilities enter either discovery path. No transport exposes targets. */
export function routePlugin(client:McpClient,visible:PluginCapability[],name:string,input:unknown):PluginRoute|undefined{
  const {flat,lazy}=pluginDiscovery(client.discovery,visible.length);
  const direct=flat && visible.find(p=>p.toolName===name);
  if(direct)return {action:'invoke',plugin:direct,args:input};
  if(!lazy || ![catalog.name,schemas.name,invoke.name].includes(name))return;
  const invalid={action:'invalid'} as const;
  const args=input===undefined?{}:input;
  if(!args || typeof args!=='object' || Array.isArray(args))return invalid;
  const fields=Object.keys(args);
  const {query,pluginId,tool,arguments:params}=args as Record<string,unknown>;
  if(name===catalog.name){
    if(fields.length && (fields.length!==1 || typeof query!=='string' || !query.trim() || query.length>128))return invalid;
    const term=typeof query==='string'?query.toLowerCase().trim():'';
    const groups=new Map<string,{pluginId:string;version:string;tools:number;matches:boolean}>();
    for(const {info:{id,version,name}} of visible){
      const row=groups.get(id)??{pluginId:id,version,tools:0,matches:false};
      row.tools++;
      row.matches||=(id+' '+name).toLowerCase().includes(term);
      groups.set(id,row);
    }
    return {action:'list',data:[...groups.values()].filter(r=>r.matches).map(({matches,...item})=>item)};
  }
  if(typeof pluginId!=='string' || !pluginId || pluginId.length>128)return invalid;
  const available=visible.filter(p=>p.info.id===pluginId);
  if(name===schemas.name)return fields.length===1?{action:'list',data:available.map(describe)}:invalid;
  if(fields.length!==3 || typeof tool!=='string' || !params || typeof params!=='object' || Array.isArray(params))return invalid;
  const plugin=available.find(p=>p.toolName===tool);
  if(plugin)return {action:'invoke',plugin,args:params};
}
