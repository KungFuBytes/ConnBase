import type {SnippetDestination,SnippetProvider,SnippetRef} from '../../shared/types/sync';
import type {CryptoStore} from '../security/cryptoStore';
import {checksum} from './transport';

export interface StoredSnippet extends SnippetRef {credential?:string}

export function instanceUrl(provider:SnippetProvider,input:string){
  if(provider==='github'||provider==='gitee'){
    if(input!=='')throw Error('请使用平台固定的服务地址。');
    return '';
  }
  try{
    if(provider!=='gitlab'||typeof input!=='string'||input.length>2048||
      !/^https:\/\/[^\s\\/%?#@]+(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(input)||
      /\/(?:\.{1,2})(?:\/|$)|\/api\/v4\/?$/i.test(input))throw Error();
    const url=new URL(input);
    if(url.username||url.password||!url.hostname||url.href.length>2048)throw Error();
    return url.href.replace(/\/$/,'');
  }catch{throw Error('请填写 GitLab 实例的 HTTPS 根地址，不含账号、参数或 /api/v4。');}
}

export function validId(provider:SnippetProvider,id:string){
  if(typeof id!=='string')return false;
  if(provider==='gitlab')return /^[1-9]\d{0,15}$/.test(id)&&Number.isSafeInteger(Number(id));
  return provider==='github'?/^[a-f0-9]{5,64}$/.test(id):/^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export const tokenOk=(token:string)=>typeof token==='string'&&/^[!-~]{1,4096}$/.test(token);
export const sameSite=(a:SnippetRef,b:SnippetRef)=>a.provider===b.provider&&a.instance===b.instance;
export const snippetKey=(s:SnippetRef)=>checksum(JSON.stringify(['snippet',s.provider,s.instance,s.id]));
export function validSnippetProfiles(items?:StoredSnippet[]){
  if(items===undefined)return true;
  try{
    return Array.isArray(items)&&items.length<=32&&items.every((p,i)=>
      !!p && Object.keys(p).every(k=>['provider','instance','id','credential'].includes(k)) &&
      instanceUrl(p.provider,p.instance)===p.instance && validId(p.provider,p.id) &&
      (p.credential===undefined || (typeof p.credential==='string' && /^enc:safe:[a-zA-Z0-9+/]+={0,2}$/.test(p.credential))) &&
      items.findIndex(other=>sameSite(other,p))===i);
  }catch{return false;}
}

export function resolveSnippet(crypto:CryptoStore,items:StoredSnippet[],request:SnippetDestination,send:boolean):SnippetDestination{
  const {provider,token,id,remember}=request;
  const instance=instanceUrl(provider,request.instance);
  if(typeof remember!=='boolean'||!(id===''&&send || validId(provider,id)))throw Error('请核对片段 ID，恢复时必须填写。');
  const dest:SnippetDestination={kind:'snippet',provider,instance,id,remember,token};
  const profile=items.find(p=>sameSite(p,dest));
  if(!profile && items.length>=32)throw Error('片段服务已达 32 个，请先移除不用的本机记录。');
  if(token===''&&profile?.credential){
    try{
      const saved=JSON.parse(crypto.decrypt(profile.credential)??'');
      if(!sameSite(dest,saved)||!tokenOk(saved.token))throw Error();
      dest.token=saved.token;
    }catch{throw Error('无法读取此服务的访问令牌，请重新填写。');}
  }
  if(!tokenOk(dest.token))throw Error('请填写本服务的访问令牌，不含空格和换行。');
  return dest;
}

export function sealSnippet(crypto:CryptoStore,s:SnippetDestination):StoredSnippet{
  const {provider,instance,id,token}=s;
  const credential=s.remember?crypto.encrypt(JSON.stringify({provider,instance,token})):undefined;
  if(s.remember&&!credential)throw Error('无法加密片段服务令牌。');
  return {provider,instance,id,credential};
}

export function withSnippet(items:StoredSnippet[]|undefined,next?:StoredSnippet){
  if(!next)return items;
  const result=[next,...(items??[]).filter(p=>!sameSite(next,p))];
  if(!validSnippetProfiles(result))throw Error('无效的片段记录。');
  return result;
}
