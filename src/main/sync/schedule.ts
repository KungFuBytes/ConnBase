import {randomUUID} from 'node:crypto';
import {validate as uuid} from 'uuid';
import {validScope} from './scope';
import {syncIntervals,type SyncScope,type SchedulePause,type SyncInterval,type WebDavDestination} from '../../shared/types/sync';
import type {CryptoStore} from '../security/cryptoStore';
import type {Snapshot} from './snapshot';
import {checksum,davLocation,davUrl} from './transport';

export interface StoredSchedule {
  id:string;
  target:string;
  location:string;
  minutes:SyncInterval;
  scope:SyncScope;
  lastUpload:number;
  content:string;
  credential:string;
  paused?:SchedulePause;
}

export const targetKey=(dest:WebDavDestination)=>checksum(JSON.stringify([dest.kind,davUrl(dest),dest.username]));

// The envelope salt and creation time change even for identical workspace content.
export function contentKey({createdAt,...portable}:Snapshot){
  return checksum(JSON.stringify(portable));
}

export function validSchedule(job?:StoredSchedule){
  if(job===undefined)return true;
  try{
    return !!job && Object.keys(job).every(k=>['id','target','location','minutes','scope','lastUpload',
      'content','credential','paused'].includes(k)) &&
      uuid(job.id) && syncIntervals.includes(job.minutes) && validScope(job.scope) &&
      typeof job.credential==='string' && /^enc:safe:[a-zA-Z0-9+/]+={0,2}$/.test(job.credential) &&
      job.location===davLocation(job.location) && [job.content,job.target].every(key=>typeof key==='string' && /^[a-f0-9]{64}$/.test(key)) &&
      Number.isSafeInteger(job.lastUpload) && job.lastUpload>0 && Number.isFinite(new Date(job.lastUpload).getTime()) &&
      (job.paused===undefined || ['restored','remote','verify','credentials','snapshot','scope'].includes(job.paused));
  }catch{return false;}
}

export function sealSchedule(crypto:CryptoStore,dest:WebDavDestination,password:string,minutes:SyncInterval,
  scope:SyncScope,data:Snapshot):StoredSchedule{
  const credential=crypto.encrypt(JSON.stringify({username:dest.username,secret:dest.secret,password}));
  if(!credential)throw Error('无法加密定时上传凭据。');
  return {id:randomUUID(),location:davUrl(dest),target:targetKey(dest),credential,scope:structuredClone(scope),minutes,
    lastUpload:Date.now(),content:contentKey(data)};
}

export function openSchedule(crypto:CryptoStore,job:StoredSchedule){
  try{
    const {username,secret,password}=JSON.parse(crypto.decrypt(job.credential)??'');
    const dest:WebDavDestination={kind:'webdav',url:job.location,username,secret};
    if(targetKey(dest)!==job.target || typeof password!=='string'||!password.trim()||
      Array.from(password).length<10||Array.from(password).length>128)throw Error();
    return {dest,password};
  }catch{throw Error('无法读取定时上传凭据，请重新设置。');}
}
