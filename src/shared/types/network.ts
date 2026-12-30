import type {EnvTag,NetworkRef,NetworkRoute} from './connection';

export type NetworkKind='socks5'|'http-connect'|'ssh'|'http-tunnel';
export interface NetworkLayer {
  name:string;
  env:EnvTag;
  kind:NetworkKind;
  host:string;
  port:number;
  auth:'none'|'password'|'privateKey'|'token';
  username:string;
  fingerprint?:string;
}
export interface NetworkLogin extends NetworkLayer {
  token?:string;
  password?:string;
  privateKey?:string;
  passphrase?:string;
}
export interface NetworkDraft extends NetworkLogin { replace?:NetworkRef }
export interface NetworkProfile extends NetworkLayer,NetworkRef {
  ready:boolean;
  uses:number;
}
export interface NetworkProbe {
  draft:NetworkDraft;
  prefix?:NetworkRoute;
  target?:{host:string;port:number};
}
export interface NetworkResult {success:boolean;message:string;fingerprint?:string}

export const MAX_ROUTE_LAYERS=8;
export const validTunnelToken=(value:unknown):value is string=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
export const allowedHop=(kind:NetworkKind,index:number)=>kind!=='http-tunnel'||index===0;

export function sameRoute(a?:NetworkRoute,b?:NetworkRoute){
  if(!Array.isArray(a)||!Array.isArray(b))return a===b;
  return a.length===b.length && a.every((p,i)=>p.id===b[i].id && p.revision===b[i].revision);
}
