import {lstatSync,mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {identity,persistSettings,type ExtensionGrants} from './extensionGrants';
import type {CryptoStore} from '../security/cryptoStore';
import type {LocalTool} from '../../shared/types/localTools';
import {isRecord,requireValid} from '../tools/localToolPackage';

const invalid='面板存储请求无效';
const unreadable='无法读取面板设置，已保留原文件。请检查系统安全存储或恢复备份。';
const quota='面板最多可保存 32 项设置，合计不超过 16 KiB';
const denied='请先授权面板存储';
const unavailable='系统安全存储不可用，未保存面板设置';

// Only these fixed messages may cross into the untrusted iframe.
export function storageFailure(error:unknown){
  const known=[invalid,unreadable,quota,denied,unavailable];
  return error instanceof Error && known.includes(error.message)?error.message:'面板存储请求失败';
}
function validKey(key:unknown):key is string{
  return typeof key==='string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(key);
}
function validValue(value:unknown):value is string{
  return typeof value==='string' && !value.includes('\0') && Buffer.byteLength(value)<=4096;
}
function checkQuota(entries:Map<string,string>){
  requireValid(entries.size<=32 && Buffer.byteLength(JSON.stringify([...entries]))<=16*1024,quota);
}

function decode(text:string,scope:string){
  const data:unknown=JSON.parse(text);
  requireValid(isRecord(data) && Object.keys(data).length===3 && data.version===1 && data.scope===scope &&
    Array.isArray(data.entries) && data.entries.length<=32,unreadable);
  const entries=new Map<string,string>();
  for(const pair of data.entries){
    requireValid(Array.isArray(pair) && pair.length===2 && validKey(pair[0]) && validValue(pair[1]) &&
      !entries.has(pair[0]),unreadable);
    entries.set(pair[0],pair[1]);
  }
  checkQuota(entries);
  return entries;
}

// The renderer never supplies the directory, package identity, or encryption context.
// Requests are serialized on the main thread, including across two panels of one package.
export class PanelStorage {
  private readonly folder:string;
  constructor(directory:string,private vault:CryptoStore,private grants:ExtensionGrants){
    this.folder=join(directory,'panel-state');
  }

  private read(path:string,scope:string){
    try{
      const stat=lstatSync(path,{throwIfNoEntry:false});
      if(!stat)return new Map<string,string>();
      requireValid(stat.isFile() && stat.size>0 && stat.size<=128*1024,unreadable);
      const encrypted:unknown=JSON.parse(readFileSync(path,'utf8'));
      requireValid(typeof encrypted==='string' && encrypted,unreadable);
      return decode(this.vault.decrypt(encrypted)!,scope);
    }catch{throw Error(unreadable);}
  }

  request(tool:LocalTool,data:unknown):string|null{
    requireValid(this.grants.state(tool)['storage:local'],denied);
    requireValid(!this.vault.status().locked,'应用已锁定');
    requireValid(isRecord(data) && validKey(data.key),invalid);
    const {key,op}=data;
    requireValid((op==='get' || op==='set' || op==='delete') && Object.keys(data).length===(op==='set'?3:2),invalid);
    const scope=identity(tool);
    const path=join(this.folder,scope+'.json');
    mkdirSync(this.folder,{recursive:true,mode:0o700});
    requireValid(lstatSync(this.folder).isDirectory(),unreadable);
    const entries=this.read(path,scope);
    if(op==='get')return entries.get(key)??null;
    if(op==='delete'){
      if(!entries.delete(key))return null;
    }else{
      requireValid(validValue(data.value),invalid);
      if(entries.get(key)===data.value)return null;
      entries.set(key,data.value);
    }
    checkQuota(entries);
    const sealed=this.vault.encrypt(JSON.stringify({version:1,scope,entries:[...entries]}));
    requireValid(sealed,unavailable);
    persistSettings(path,sealed);
    return null;
  }
}
