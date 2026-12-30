import {connectionBindings,toolViews,type LocalTool} from '../types/localTools';
import type {PluginLocalizations} from '../../../sdk';

export const defaultPluginLocale='zh-CN';
export const validPluginLocale=(key:unknown):key is string=>typeof key==='string' &&
  /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2}|-[0-9]{3})?$/.test(key);

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('请核对 localizations 的语言、翻译文本和对应入口');
}
function dictionary(value:unknown):asserts value is Record<string,unknown>{
  check(typeof value==='object' && value!==null && !Array.isArray(value) && Object.keys(value).length);
}
function words(value:unknown,max:number){
  check(typeof value==='string' && value.length>0 && value.length<=max && value.trim()===value &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value));
}
function labels(value:unknown,keys:string[]){
  dictionary(value);
  for(const [id,label] of Object.entries(value)){
    check(keys.includes(id));
    words(label,64);
  }
}

export function checkLocalizations(tool:LocalTool,value:unknown):asserts value is PluginLocalizations{
  dictionary(value);
  check(Object.keys(value).length<=16);
  const profile=tool.connector?.profile;
  const views=toolViews(tool.extension);
  for(const [locale,entry] of Object.entries(value)){
    check(validPluginLocale(locale));
    dictionary(entry);
    for(const [kind,part] of Object.entries(entry)){
      switch(kind){
        case 'name':words(part,64);break;
        case 'description':words(part,512);break;
        case 'views':{
          labels(part,views.map(v=>v.id));
          const translated=part as Record<string,string>;
          check(new Set(views.map(v=>v.slot+'/'+(Object.hasOwn(translated,v.id)?translated[v.id]:v.label))).size===views.length);
          break;
        }
        case 'bindings':labels(part,connectionBindings(tool.extension).map(b=>b.role));break;
        case 'actions':labels(part,profile?.actions?.map(a=>a.id)??[]);break;
        case 'filesystems':labels(part,profile?.filesystems?.map(f=>f.id)??[]);break;
        case 'fields':
          dictionary(part);
          for(const [key,copy] of Object.entries(part)){
            const field=profile?.fields?.find(f=>f.key===key);
            check(field);
            dictionary(copy);
            for(const [attr,translation] of Object.entries(copy)){
              if(attr==='label')words(translation,64);
              else if(attr==='description')words(translation,256);
              else if(attr==='placeholder' && ['text','password','textarea'].includes(field.type))words(translation,128);
              else if(attr==='options' && (field.type==='select' || field.type==='radio'))
                labels(translation,field.options.map(o=>o.value));
              else check(false);
            }
          }
          break;
        default:check(false);
      }
    }
  }
}

function own<T>(data:Record<string,T>|undefined,key:string):T|undefined{
  return data && Object.hasOwn(data,key)?data[key]:undefined;
}

// Always project from the verified original. Keep identity, permissions and driver values unchanged.
export function localizedTool(original:LocalTool,locale:string):LocalTool{
  const copy=own(original.localizations,locale);
  if(!copy)return original;
  const tool=structuredClone(original);
  tool.name=copy.name??original.name;
  tool.description=copy.description??original.description;
  const profile=tool.connector?.profile;
  for(const item of profile?.fields??[]){
    const f=own(copy.fields,item.key);
    if(!f)continue;
    if(f.label)item.label=f.label;
    if(f.description)item.description=f.description;
    if(f.placeholder && (item.type==='text'||item.type==='textarea'||item.type==='password'))item.placeholder=f.placeholder;
    if(item.type==='select'||item.type==='radio')
      for(const option of item.options)option.label=own(f.options,option.value)??option.label;
  }
  for(const item of profile?.actions??[])item.label=own(copy.actions,item.id)??item.label;
  for(const item of profile?.filesystems??[])item.label=own(copy.filesystems,item.id)??item.label;
  for(const item of toolViews(tool.extension))item.label=own(copy.views,item.id)??item.label;
  for(const item of connectionBindings(tool.extension))item.label=own(copy.bindings,item.role)??item.label;
  return tool;
}
