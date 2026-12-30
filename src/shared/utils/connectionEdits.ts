import type {EditField,EditFields} from '../../../sdk';

export const editLabels:Record<keyof EditFields,string>={
  name:'连接名称',note:'备注',color:'标记颜色',host:'主机地址',port:'端口',username:'用户名',password:'密码',database:'默认数据库',
};
export const editLimits={
  name:128,note:512,color:7,host:253,username:256,password:4096,database:256,
} as const;
export const connectionColor=(value:unknown)=>typeof value==='string' && (!value || /^#[0-9a-fA-F]{6}$/.test(value));
export const connectionNote=(value:unknown)=>typeof value==='string' && value.length<=editLimits.note &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);

export function fieldDefinition(key:keyof EditFields):EditField{
  if(key==='port')return {key,type:'integer',min:1,max:65535};
  const type=key==='host'?'hostname':key==='color'||key==='password'?key:'text';
  return {key,type,maxLength:editLimits[key],allowEmpty:key!=='host' && key!=='name'};
}

// Validate guest objects again in the main process, before looking up the selected driver.
export function validEditFields(value:unknown):value is EditFields{
  if(!value || typeof value!=='object' || Array.isArray(value) ||
     (Object.getPrototypeOf(value)!==Object.prototype && Object.getPrototypeOf(value)!==null))return false;
  return Object.entries(value).every(([key,v])=>{
    if(!Object.hasOwn(editLabels,key))return false;
    const field=fieldDefinition(key as keyof EditFields);
    if(field.type==='integer')return Number.isSafeInteger(v) && v>=field.min && v<=field.max;
    if(typeof v!=='string' || v.length>field.maxLength || (!field.allowEmpty && !v))return false;
    if(key==='password')return !/[\u0000\p{Cs}]/u.test(v);
    if(key==='color')return connectionColor(v);
    if(key==='note')return connectionNote(v);
    return v===v.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v);
  });
}
