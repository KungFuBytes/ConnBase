import type {ActionSchema,JsonValue,ToolAction} from '../../../sdk';
import type {LocalTool,PluginExtension} from '../types/localTools';
import type {PluginChannel} from '../types/pluginScript';

const reserved=new Set(['__proto__','constructor','prototype','connectionId','connectionName','lifecycle']);
const plain=(value:unknown):value is Record<string,unknown>=>!!value && typeof value==='object' &&
  (Object.getPrototypeOf(value)===Object.prototype || Object.getPrototypeOf(value)===null) && !Array.isArray(value);
const text=(value:unknown,max:number)=>typeof value==='string' && !!value.trim() && value.length<=max &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(value);
const unique=(values:unknown):values is unknown[]=>Array.isArray(values) && values.length===new Set(values).size;
const only=(value:Record<string,unknown>,keys:string[])=>Object.keys(value).every(key=>keys.includes(key));
const actionId=(value:unknown):value is string=>typeof value==='string' && /^[a-z][a-z0-9_]{0,23}$/.test(value) && !reserved.has(value);
const channel=(value:unknown):value is PluginChannel=>value==='ai' || value==='mcp' || value==='cli';

// Object keys can be reordered by a registry. The order of actions, channels and choices is significant.
export function orderedFields(_key:string,value:unknown){
  return plain(value)?Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value;
}

function validSchema(input:unknown){
  let count=0;
  function check(value:unknown,depth:number):boolean{
    if(depth>5 || ++count>128 || !plain(value))return false;
    if(Object.hasOwn(value,'description') && !text(value.description,256))return false;
    const allow=(...keys:string[])=>only(value,['type','description',...keys]);
    const range=(low:string,high:string,cap?:number)=>{
      for(const key of [low,high]){
        if(!Object.hasOwn(value,key))continue;
        const n=value[key];
        if(typeof n!=='number' || !Number.isFinite(n) ||
          (cap!==undefined && (!Number.isSafeInteger(n) || n<0 || n>cap)) ||
          (value.type==='integer' && !Number.isSafeInteger(n)))return false;
      }
      const bounds=value as Record<string,number>;
      return !(bounds[low]>bounds[high]);
    };
    switch(value.type){
      case 'object':{
        const fields=value.properties;
        if(!allow('properties','required','additionalProperties') || value.additionalProperties!==false ||
          !plain(fields) || Object.keys(fields).length>32)return false;
        if(Object.hasOwn(value,'required') && (!unique(value.required) ||
          !value.required.every(key=>typeof key==='string' && Object.hasOwn(fields,key))))return false;
        return Object.entries(fields).every(([key,field])=>/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(key) &&
          !reserved.has(key) && check(field,depth+1));
      }
      case 'array':return allow('items','minItems','maxItems') && range('minItems','maxItems',1024) && check(value.items,depth+1);
      case 'boolean':return allow();
      case 'number':case 'integer':return allow('minimum','maximum') && range('minimum','maximum');
      case 'string':{
        if(!allow('enum','minLength','maxLength') || !range('minLength','maxLength',65536))return false;
        if(!Object.hasOwn(value,'enum'))return true;
        const {minLength=0,maxLength=65536}=value as {minLength?:number;maxLength?:number};
        return unique(value.enum) && value.enum.length>=1 && value.enum.length<=64 && value.enum.every(item=>
          typeof item==='string' && text(item,128) && Array.from(item).length>=minLength && Array.from(item).length<=maxLength);
      }
      default:return false;
    }
  }
  return plain(input) && input.type==='object' && check(input,0);
}

export function validActions(items:unknown,roles?:string[]):items is ToolAction[]{
  if(!Array.isArray(items) || items.length===0 || items.length>16)return false;
  const ids=new Set<string>();
  for(const item of items){
    if(!plain(item) || !only(item,['id','label','description','channels','inputSchema',...(roles?['roles']:[])]) ||
      (roles && (!unique(item.roles) || !item.roles.length ||
        item.roles.some(role=>typeof role!=='string'||!roles.includes(role)))) ||
      !actionId(item.id) || ids.has(item.id) || !text(item.label,48) || !text(item.description,256) ||
      !unique(item.channels) || !item.channels.length || !item.channels.every(channel) ||
      !validSchema(item.inputSchema))return false;
    ids.add(item.id);
  }
  return true;
}

// No coercion, defaults, arbitrary schema code or data-dependent error messages.
export function checkActionInput(action:ToolAction,input:unknown):Record<string,JsonValue>{
  let nodes=0;
  function check(schema:ActionSchema,value:unknown,path:string):void{
    const fail=()=>{throw Error('动作参数不符合声明，请检查 '+path);};
    if(++nodes>65536)fail();
    switch(schema.type){
      case 'object':
        if(!plain(value))return fail();
        for(const key of schema.required??[])if(!Object.hasOwn(value,key))throw Error('动作参数缺少 '+path+'.'+key);
        for(const [key,child] of Object.entries(value)){
          if(!Object.hasOwn(schema.properties,key))fail();
          check(schema.properties[key],child,path+'.'+key);
        }
        return;
      case 'array':
        if(!Array.isArray(value) || value.length<(schema.minItems??0) || value.length>(schema.maxItems??1024) ||
          Object.keys(value).length!==value.length)return fail();
        for(const [i,child] of value.entries())check(schema.items,child,path+'['+i+']');
        return;
      case 'string':{
        if(typeof value!=='string' || value.length>65536 || /[\p{Cs}]/u.test(value))return fail();
        const length=Array.from(value).length;
        if(length<(schema.minLength??0) || length>(schema.maxLength??65536) ||
          (schema.enum && !schema.enum.includes(value)))fail();
        return;
      }
      case 'number':case 'integer':
        if(typeof value!=='number' || !Number.isFinite(value) || (schema.type==='integer' && !Number.isSafeInteger(value)) ||
          value<(schema.minimum??-Infinity) || value>(schema.maximum??Infinity))fail();
        return;
      case 'boolean':if(typeof value!=='boolean')fail();return;
      default:return fail();
    }
  }
  check(action.inputSchema,input,'arguments');
  const json=JSON.stringify(input);
  if(new TextEncoder().encode(json).length>65536)throw Error('动作参数不能超过 64 KiB');
  return JSON.parse(json);
}

export type ActionGrant=`${PluginChannel}:action:${string}`;
export function actionGrant(value:unknown):value is ActionGrant{
  if(typeof value!=='string')return false;
  const parts=value.split(':');
  return parts.length===3 && channel(parts[0]) && parts[1]==='action' && actionId(parts[2]);
}
export function toolActions(ext?:PluginExtension){
  const runtime=ext?.runtime;
  return runtime && (runtime.type==='quickjs'||runtime.type==='wasm') && !runtime.bindings?runtime.actions??[]:[];
}
/** Bound actions have transient grants only. Never include them in persistent channel grants. */
export function boundActions(ext?:PluginExtension):import('../../../sdk').BoundToolAction[]{
  const rt=ext?.runtime;
  return rt && (rt.type==='quickjs'||rt.type==='wasm') && rt.bindings ?
    (rt.actions??[]) as import('../../../sdk').BoundToolAction[]:[];
}
export function actionGrants(ext?:PluginExtension,scope?:PluginChannel):ActionGrant[]{
  return toolActions(ext).flatMap(action=>action.channels.filter(c=>!scope || scope===c)
    .map(c=>(c+':action:'+action.id) as ActionGrant));
}
export function parseGrant(tool:Pick<LocalTool,'extension'>,grant:ActionGrant){
  const [channel,,id]=grant.split(':');
  const action=toolActions(tool.extension).find(item=>item.id===id && item.channels.includes(channel as PluginChannel));
  if(!action)throw Error('插件未声明此动作或调用入口');
  return {action,channel:channel as PluginChannel};
}
export function actionName(id:string,action:string,base:string){
  return 'cb_'+id.replace(/[^a-z0-9]/g,'_').slice(0,18)+'__'+action+'_'+base.slice(-16);
}
