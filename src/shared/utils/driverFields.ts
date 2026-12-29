import type {ConnectionConfig, DriverField, DriverSecret, DriverValue, FieldCondition} from '../types/connection';

type Values=Pick<ConnectionConfig,'driverOptions'|'driverSecrets'|'savedSecrets'>;
type Options=Record<string,DriverValue>;
const record=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==='object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v)===Object.prototype || Object.getPrototypeOf(v)===null);
const integer=(v:unknown):v is number=>typeof v==='number' && Number.isInteger(v) && v>=-2147483648 && v<=2147483647;
const text=(v:unknown,max:number,multi=false):v is string=>typeof v==='string' && !!v.trim() && v.length<=max &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(v) &&
  (multi || !/[\t\n\r]/.test(v));
const label=(v:unknown,max:number)=>text(v,max) && v.trim()===v;
const key=(k:string)=>/^[a-z][a-zA-Z0-9_]{0,31}$/.test(k) && !Object.hasOwn(Object.prototype,k) && k!=='prototype';
const sensitive=(k:string)=>/password|passphrase|secret|token|credential|api_?key|private_?key|access_?key/i.test(k);

export function driverSecret(k: string):DriverSecret {return `driver.${k}`;}
export function isDriverSecret(k:unknown):k is DriverSecret {
  return typeof k==='string' && k.startsWith('driver.') && key(k.slice(7));
}
export function validDriverMap(input:unknown,secret:boolean) {
  if(input===undefined)return true;
  if(!record(input))return false;
  const entries=Object.entries(input);
  return entries.length>0 && entries.length<=24 && entries.every(([k,v])=>key(k) &&
    (secret ? text(v,4096) : !sensitive(k) && (integer(v) || typeof v==='boolean' || text(v,4096,true))));
}

function accepts(f:DriverField,v:unknown) {
  switch(f.type) {
    case 'boolean': return typeof v==='boolean';
    case 'number': return integer(v) && v>=(f.min??-2147483648) && v<=(f.max??2147483647);
    case 'radio': case 'select': return f.options.some(item=>item.value===v);
    case 'password': return text(v,4096);
    case 'text': return text(v,256);
    case 'textarea': return text(v,4096,true);
  }
}

function validCondition(node:unknown,prior:Map<string,DriverField>,depth=0):boolean {
  if(!record(node) || depth>3)return false;
  const keys=Object.keys(node);
  if(keys.length===1) {
    const op=keys[0],list=node[op];
    if(op==='not')return validCondition(list,prior,depth+1);
    return (op==='allOf'||op==='anyOf') && Array.isArray(list) && list.length>0 && list.length<=8 &&
      list.every(c=>validCondition(c,prior,depth+1));
  }
  if(keys.length!==2 || typeof node.field!=='string' || !Array.isArray(node.oneOf))return false;
  const field=prior.get(node.field);
  return !!field && field.type!=='password' && node.oneOf.length>0 && node.oneOf.length<=16 &&
    node.oneOf.length===new Set(node.oneOf).size && node.oneOf.every(v=>accepts(field,v));
}

/** Only earlier, non-secret fields may control another field. A single pass determines visibility. */
export function validDriverFields(value:unknown):value is DriverField[] {
  if(!Array.isArray(value) || !value.length || value.length>24)return false;
  const prior=new Map<string,DriverField>(), labels=new Set<string>();
  for(const item of value) {
    if(!record(item))return false;
    const f=item as DriverField;
    if(typeof f.key!=='string'||!key(f.key)||prior.has(f.key)||!label(f.label,48)||labels.has(f.label) ||
      (f.description!==undefined && !label(f.description,160)) ||
      (f.required!==undefined && typeof f.required!=='boolean') ||
      (f.visibleWhen!==undefined && !validCondition(f.visibleWhen,prior)) ||
      (f.requiredWhen!==undefined && !validCondition(f.requiredWhen,prior)) ||
      (sensitive(f.key) && f.type!=='password'))return false;
    const allowed=['key','type','label','required','description','visibleWhen','requiredWhen'];
    switch(f.type) {
      case 'password': case 'text': case 'textarea':
        if(f.placeholder!==undefined && !label(f.placeholder,80))return false;
        allowed.push('placeholder');
        break;
      case 'number':
        if((f.min!==undefined && !integer(f.min)) || (f.max!==undefined && !integer(f.max)) ||
          (f.min??-2147483648)>(f.max??2147483647))return false;
        allowed.push('min','max');
        break;
      case 'radio': case 'select':
        if(!Array.isArray(f.options)||!f.options.length||f.options.length>32 ||
          !f.options.every(option=>record(option) && Object.keys(option).length===2 &&
            label(option.label,48) && label(option.value,64)) ||
          new Set(f.options.map(o=>o.value)).size!==f.options.length ||
          new Set(f.options.map(o=>o.label)).size!==f.options.length)return false;
        allowed.push('options');
        break;
      case 'boolean': break;
      default: return false;
    }
    if(f.type!=='password')allowed.push('default');
    if(Object.keys(item).some(k=>!allowed.includes(k)) || (f.default!==undefined && !accepts(f,f.default)))return false;
    prior.set(f.key,f);
    labels.add(f.label);
  }
  return true;
}

// Missing and hidden answers are unknown. Negation must never turn them into consent.
function matches(c:FieldCondition,options:Options):boolean|undefined {
  if('field' in c)return Object.hasOwn(options,c.field)?c.oneOf.includes(options[c.field]):undefined;
  if('not' in c) {
    const result=matches(c.not,options);
    return result===undefined?undefined:!result;
  }
  const any='anyOf' in c;
  let unknown=false;
  for(const child of any?c.anyOf:c.allOf) {
    const result=matches(child,options);
    if(result===any)return any;
    if(result===undefined)unknown=true;
  }
  return unknown?undefined:!any;
}

export function driverDefaults(fields:DriverField[]=[]) {
  const defaults:Options={};
  for(const f of fields)if(f.default!==undefined)defaults[f.key]=f.default;
  return Object.keys(defaults).length ? defaults : undefined;
}

export function driverHint(f:DriverField) {
  switch(f.type) {
    case 'number': return '请输入 '+(f.min??-2147483648)+' 至 '+(f.max??2147483647)+' 的整数';
    case 'text': return '单行，最多 256 个字符';
    case 'textarea': return '最多 4096 个字符';
    case 'password': return '本机加密保存，单行最多 4096 个字符';
    default: return '请选择清单中的选项';
  }
}

export function driverForm(fields:DriverField[]=[],input:Values) {
  const visible:DriverField[]=[],required=new Set<string>(),errors:Record<string,string>={};
  const options:Options={},secrets:Record<string,string>={};
  const values:Values={};
  for(const f of fields) {
    if(f.visibleWhen && !matches(f.visibleWhen,options))continue;
    visible.push(f);
    if(f.required || (f.requiredWhen && matches(f.requiredWhen,options)))required.add(f.key);
    const secret=f.type==='password';
    const v=secret ? input.driverSecrets?.[f.key] : input.driverOptions?.[f.key];
    if(v===undefined) {
      if(required.has(f.key) && !(secret && input.savedSecrets?.includes(driverSecret(f.key))))
        errors[f.key]='请填写'+f.label;
    } else if(!accepts(f,v))errors[f.key]='请核对'+f.label+'。'+driverHint(f);
    else if(secret)secrets[f.key]=v as string;
    else options[f.key]=v;
  }
  if(Object.keys(options).length)values.driverOptions=options;
  if(Object.keys(secrets).length)values.driverSecrets=secrets;
  if(input.savedSecrets)values.savedSecrets=input.savedSecrets.filter(name=>!isDriverSecret(name) ||
    visible.some(f=>f.type==='password' && driverSecret(f.key)===name));
  return {visible,required,errors,values,problem:Object.values(errors)[0]??''};
}

/** Reject wrong classifications and hidden values at the host boundary, even if a client skips the form. */
export function requireDriverValues(fields:DriverField[]|undefined,input:Values) {
  if(!validDriverMap(input.driverOptions,false) || !validDriverMap(input.driverSecrets,true) ||
    (input.savedSecrets!==undefined && !Array.isArray(input.savedSecrets)))throw Error('连接器参数格式无效。');
  const {problem,values}=driverForm(fields,input);
  if(problem)throw Error(problem);
  const size=(obj:object|undefined)=>Object.keys(obj??{}).length;
  if(size(input.driverOptions)!==size(values.driverOptions) || size(input.driverSecrets)!==size(values.driverSecrets) ||
    input.savedSecrets?.length!==values.savedSecrets?.length)throw Error('连接器参数与当前清单不匹配，请核对字段和凭据。');
}
