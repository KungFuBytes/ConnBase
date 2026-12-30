import {randomUUID} from 'node:crypto';
import {isIP} from 'node:net';
import {domainToASCII} from 'node:url';
import {validate as uuid} from 'uuid';
import type {NetworkRef,NetworkRoute,EnvTag} from '../../shared/types/connection';
import {allowedHop,validTunnelToken,MAX_ROUTE_LAYERS,type NetworkLayer,type NetworkLogin,type NetworkDraft} from '../../shared/types/network';
import type {CryptoStore} from '../security/cryptoStore';

export interface StoredProfile extends NetworkLayer,NetworkRef {credential?:string}
export type RouteHop=NetworkLogin & NetworkRef;

const fields=['env','kind','name','host','port','auth','username','fingerprint'];
const secrets=['token','password','privateKey','passphrase'];
const safe=(s:unknown,size=255):s is string=>typeof s==='string' && s===s.trim() && s.length>0 &&
  s.length<=size && !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(s);
const keys=(o:unknown,list:string[])=>!!o && typeof o==='object' && !Array.isArray(o) &&
  Object.keys(o).every(k=>list.includes(k));

export function validEndpoint(host:string,port:number){
  if(!Number.isInteger(port) || port<1 || port>65535 || !safe(host))return false;
  if(isIP(host))return true;
  if(/[\s:/@\\?#%[\]]/.test(host))return false;
  const domain=domainToASCII(host);
  return domain.length<=253 && domain.split('.').every(s=>/^[a-zA-Z0-9_-]{1,63}$/.test(s));
}
export function isNetworkRef(ref:NetworkRef) {
  return keys(ref,['id','revision']) && uuid(ref.id) && uuid(ref.revision);
}
export function validRoute(path?:NetworkRoute) {
  return path===undefined || path==='unbound' || (Array.isArray(path) && path.length>0 &&
    path.length<=MAX_ROUTE_LAYERS && Array.from(path).every(isNetworkRef) && new Set(path.map(p=>p.id)).size===path.length);
}
export function validLayer(p:NetworkLayer,probe=false) {
  if(!safe(p.name,56)||!['local','dev','staging','prod'].includes(p.env)||!validEndpoint(p.host,p.port))return false;
  if(p.kind==='http-tunnel')return p.auth==='token' && p.username==='' && p.fingerprint===undefined &&
    !p.host.includes('%') && (isIP(p.host)!==0 || (domainToASCII(p.host)===p.host.toLowerCase() &&
      p.host.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(s))));
  const user=safe(p.username) && !p.username.includes(':') && Buffer.byteLength(p.username)<=255;
  if(p.kind==='ssh')return user && (p.auth==='password'||p.auth==='privateKey') &&
    ((probe && p.fingerprint===undefined) || (typeof p.fingerprint==='string' && /^SHA256:[a-zA-Z0-9+/]{43}$/.test(p.fingerprint)));
  return (p.kind==='http-connect'||p.kind==='socks5') && p.fingerprint===undefined &&
    (p.auth==='none' ? p.username==='' : p.auth==='password' && user);
}
export function validSecrets(p:NetworkLogin){
  if(p.kind==='http-tunnel')return p.auth==='token' && validTunnelToken(p.token) && p.password===undefined &&
    p.privateKey===undefined && p.passphrase===undefined;
  if(p.token!==undefined||p.auth==='token')return false;
  if(p.auth==='privateKey')return p.password===undefined && typeof p.privateKey==='string' &&
    !!p.privateKey.trim() && Buffer.byteLength(p.privateKey)<=1024*1024 &&
    (p.passphrase===undefined || (typeof p.passphrase==='string' && p.passphrase.length<=4096));
  if(p.privateKey!==undefined || p.passphrase!==undefined)return false;
  return p.auth==='none'?p.password===undefined:typeof p.password==='string' && p.password.length>0 &&
    Buffer.byteLength(p.password)<=(p.kind==='ssh'?4096:255);
}
export function validateDraft(input:NetworkDraft,probe=false) {
  if(!keys(input,[...fields,...secrets,'replace']) || !validLayer(input,probe) || !validSecrets(input) ||
    (input.replace!==undefined && !isNetworkRef(input.replace)))throw Error('请核对网络配置、登录凭据与 SSH 指纹。');
}
export function validProfiles(profiles:StoredProfile[]|undefined) {
  if(profiles===undefined)return true;
  if(!Array.isArray(profiles) || profiles.length>128 || !profiles.every(p=>keys(p,[...fields,'id','revision','credential']) &&
    uuid(p.id) && uuid(p.revision) && validLayer(p) && (p.credential===undefined || (p.auth!=='none' &&
    typeof p.credential==='string' && /^enc:safe:[a-zA-Z0-9+/]+={0,2}$/.test(p.credential)))))return false;
  return new Set(profiles.map(p=>p.id)).size===profiles.length &&
    new Set(profiles.map(p=>p.env+':'+p.name.toLowerCase())).size===profiles.length;
}

export function sealProfile(crypto:CryptoStore,draft:NetworkDraft,profiles:StoredProfile[]):StoredProfile {
  validateDraft(draft);
  const {replace,token,password,privateKey,passphrase,...fields}=draft;
  if(replace && !profiles.some(p=>p.id===replace.id && p.revision===replace.revision))
    throw Error('网络配置已变化，请刷新后再保存。');
  const credential=draft.auth==='none'?undefined:crypto.encrypt(JSON.stringify({token,password,privateKey,passphrase}));
  if(draft.auth!=='none' && !credential)throw Error('无法加密网络凭据。');
  return {...fields,id:replace?.id??randomUUID(),revision:randomUUID(),credential};
}

export function routeProfiles(route:NetworkRoute|undefined,env:EnvTag,profiles:StoredProfile[]){
  if(route===undefined)return [];
  if(route==='unbound' || !validRoute(route))throw Error('请先重新配置网络路由，或明确选择直连。');
  return route.map((ref,index)=>{
    const profile=profiles.find(p=>p.id===ref.id && p.revision===ref.revision);
    if(!profile || profile.env!==env || (profile.auth!=='none' && !profile.credential))
      throw Error('网络路由已变化、缺少凭据或环境不匹配，请重新选择。');
    if(!allowedHop(profile.kind,index))throw Error('HTTP 隧道只能用作第一跳。');
    return profile;
  });
}

export function openProfile(crypto:CryptoStore,profile:StoredProfile):RouteHop {
  const {credential,...hop}=profile;
  if(hop.auth==='none')return hop;
  try {
    const auth=JSON.parse(crypto.decrypt(credential)??'');
    if(!keys(auth,secrets) || !validSecrets({...hop,...auth}))throw Error();
    return {...hop,...auth};
  }catch{throw Error('网络凭据读取失败，配置已保留。');}
}
