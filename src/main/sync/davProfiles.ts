import {randomUUID} from 'node:crypto';
import {validate as uuid} from 'uuid';
import {davLocation,davUrl} from './transport';
import type {CryptoStore} from '../security/cryptoStore';
import type {DavProfile,SavedDav,WebDavDestination} from '../../shared/types/sync';

export interface StoredDav {id:string;url:string;credential:string}

export function validDavProfiles(items?:StoredDav[]){
  if(items===undefined)return true;
  try{
    return Array.isArray(items)&&items.length<=32&&new Set(items.map(p=>p.id)).size===items.length&&
      items.every(p=>p&&Object.keys(p).length===3&&uuid(p.id)&&davLocation(p.url)===p.url&&
        typeof p.credential==='string'&&/^enc:safe:[A-Za-z0-9+/]+={0,2}$/.test(p.credential));
  }catch{return false;}
}

export function sealDav(crypto:CryptoStore,d:WebDavDestination):StoredDav{
  if(d?.kind!=='webdav'||Object.keys(d).length!==4)throw Error('WebDAV 账号格式无效。');
  const id=randomUUID(),url=davUrl(d);
  const credential=crypto.encrypt(JSON.stringify({id,url,username:d.username,secret:d.secret}));
  if(!credential)throw Error('无法加密 WebDAV 应用密码。');
  return {id,url,credential};
}

// The client supplies a reference and the exact file address it displayed.
// Never combine a saved password with editable server or account fields.
export function resolveDav(crypto:CryptoStore,profiles:StoredDav[],req:SavedDav):WebDavDestination{
  const p=profiles.find(p=>p.id===req?.profileId);
  if(!p||req.kind!=='savedDav'||Object.keys(req).length!==3||req.url!==p.url)
    throw Error('WebDAV 账号与地址不符，请重新选择。');
  try{
    const data=JSON.parse(crypto.decrypt(p.credential)??'');
    if(data.id!==p.id||data.url!==p.url||Object.keys(data).length!==4)throw Error();
    const dest={kind:'webdav' as const,url:p.url,username:data.username,secret:data.secret};
    if(davUrl(dest)!==p.url)throw Error();
    return dest;
  }catch{throw Error('无法读取 WebDAV 账号，已保留原记录。');}
}

export function openDav(crypto:CryptoStore,p:StoredDav){
  return resolveDav(crypto,[p],{kind:'savedDav',url:p.url,profileId:p.id});
}

export const accountHint=(username:string)=>[...username][0]+'***';
export function davProfile(crypto:CryptoStore,p:StoredDav):DavProfile{
  return {id:p.id,url:p.url,account:accountHint(openDav(crypto,p).username)};
}
