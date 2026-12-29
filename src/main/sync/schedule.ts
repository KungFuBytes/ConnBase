import {randomUUID} from 'node:crypto';
import {validate as uuid} from 'uuid';
import {s3Target,s3Url,resolveS3} from './s3';
import {validScope} from './scope';
import {syncIntervals,type SyncScope,type SchedulePause,type SyncInterval,type ScheduledDestination,type S3Profile} from '../../shared/types/sync';
import type {CryptoStore} from '../security/cryptoStore';
import type {Snapshot} from './snapshot';
import {checksum,davLocation,davUrl} from './transport';

export interface StoredSchedule {
  id:string;
  target:string;
  location:string;
  s3?:S3Profile;
  davProfileId?:string;
  minutes:SyncInterval;
  scope:SyncScope;
  lastUpload:number;
  content:string;
  credential:string;
  paused?:SchedulePause;
}

export const targetKey=(dest:ScheduledDestination)=>checksum(JSON.stringify(dest.kind==='s3'?
  [dest.kind,s3Url(dest),s3Target(dest).region,dest.accessKeyId]:[dest.kind,davUrl(dest),dest.username]));

function validLocation(job:StoredSchedule){
  if(!Object.hasOwn(job,'s3'))return job.location===davLocation(job.location);
  const p=job.s3;
  if(!p || !(p.id===''||uuid(p.id)) || Object.keys(p).length!==6)return false;
  const current=s3Target(p);
  return p.endpoint===current.endpoint && p.region===current.region && job.location===s3Url(p);
}

// Seal this check with the scheduler credentials. A timer must not start
// sending different secrets when a profile or its target is edited.
export function loginApproval(data:Snapshot){
  const endpoints=new Map(data.profiles.map(({id,...p})=>[id,p]));
  const connections=data.connections.filter(c=>data.connectionSecrets[c.id]).map(c=>
    [c.type,c.connectorId,c.connectorSource,c.host,c.port,c.username,c.database,c.authSource,c.env,c.sshAuthMethod,c.ssh,c.ssl,
      data.routes[c.id]?.map(n=>endpoints.get(n)),data.connectionSecrets[c.id]]);
  const profiles=data.profiles.filter(p=>data.profileSecrets[p.id]).map(p=>[endpoints.get(p.id),data.profileSecrets[p.id]]);
  const models=data.models.filter(m=>data.modelSecrets[m.id]).map(m=>[m.kind,m.baseUrl,m.model,data.modelSecrets[m.id]]);
  if(!connections.length&&!profiles.length&&!models.length&&!data.serviceSecrets.length)return undefined;
  return checksum(JSON.stringify([connections,profiles,models,data.serviceSecrets]));
}

// The envelope salt and creation time change even for identical workspace content.
export function contentKey({createdAt,...portable}:Snapshot){
  return checksum(JSON.stringify(portable));
}

export function validSchedule(job?:StoredSchedule){
  if(job===undefined)return true;
  try{
    return !!job && Object.keys(job).every(k=>['id','target','location','minutes','scope','lastUpload',
      'content','credential','paused','s3','davProfileId'].includes(k)) &&
      uuid(job.id) && syncIntervals.includes(job.minutes) && validScope(job.scope) &&
      job.scope.serviceSecrets.every(id=>/^[dst]:/.test(id)) &&
      typeof job.credential==='string' && /^enc:safe:[a-zA-Z0-9+/]+={0,2}$/.test(job.credential) &&
      (job.davProfileId===undefined||(!job.s3&&uuid(job.davProfileId)))&&
      validLocation(job) && [job.content,job.target].every(key=>typeof key==='string' && /^[a-f0-9]{64}$/.test(key)) &&
      Number.isSafeInteger(job.lastUpload) && job.lastUpload>0 && Number.isFinite(new Date(job.lastUpload).getTime()) &&
      (job.paused===undefined || ['restored','remote','verify','credentials','snapshot','scope'].includes(job.paused));
  }catch{return false;}
}

export function sealSchedule(crypto:CryptoStore,dest:ScheduledDestination,password:string,minutes:SyncInterval,
  scope:SyncScope,data:Snapshot,davProfileId?:string):StoredSchedule{
  const s3=dest.kind==='s3'?{...s3Target(dest),id:dest.profileId}:undefined;
  const credentials=dest.kind==='s3'?{accessKeyId:dest.accessKeyId,secret:dest.secret,
    sessionToken:dest.sessionToken,target:targetKey(dest),password}:{username:dest.username,secret:dest.secret,password};
  const credential=crypto.encrypt(JSON.stringify({...credentials,approval:loginApproval(data)}));
  if(!credential)throw Error('无法加密定时上传凭据。');
  return {id:randomUUID(),...(s3?{s3}:{}),...(davProfileId?{davProfileId}:{}),location:dest.kind==='s3'?s3Url(dest):davUrl(dest),target:targetKey(dest),credential,scope:structuredClone(scope),minutes,
    lastUpload:Date.now(),content:contentKey(data)};
}

export function openSchedule(crypto:CryptoStore,job:StoredSchedule){
  try{
    const saved=JSON.parse(crypto.decrypt(job.credential)??'');
    const {username,secret,password}=saved;
    if(job.s3 && saved.target!==job.target)throw Error();
    const dest:ScheduledDestination=job.s3?resolveS3(crypto,[],{kind:'s3',...s3Target(job.s3),
      profileId:'',accessKeyId:saved.accessKeyId,secret,sessionToken:saved.sessionToken}):
      {kind:'webdav',url:job.location,username,secret};
    if(targetKey(dest)!==job.target || typeof password!=='string'||!password.trim()||
      Array.from(password).length<10||Array.from(password).length>128)throw Error();
    return {dest,password,approval:saved.approval as string|undefined};
  }catch{throw Error('无法读取定时上传凭据，请重新设置。');}
}
