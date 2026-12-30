import {serviceLabel} from './serviceAccounts';
import type {Snapshot} from './snapshot';
import type {SyncRequest} from '../../shared/types/sync';
import {loginLabel,networkLoginLabel} from './network';

export interface SensitiveReview {
  direction:SyncRequest['direction'];
  location:string;
  recurring:boolean;
  logins:string[];
  pins:string[];
  panelCount:number;
  serviceCount:number;
  tunnelCount:number;
}
const safe=(s:string)=>s.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,'�');
const endpoint=(c:{name:string;host:string;port:number;env:string})=>
  safe(c.name)+' · '+c.env.toUpperCase()+' · '+safe(c.host)+':'+c.port;

// Only descriptions may be used in the renderer or native confirmation, never login values.
export function sensitiveReview(data:Snapshot,req:SyncRequest,location:string):SensitiveReview{
  const logins:string[]=[],pins:string[]=[];
  let tunnelCount=0;
  for(const c of data.connections){
    const values=data.connectionSecrets[c.id];
    if(!values)continue;
    logins.push('连接 · '+endpoint(c)+' · '+loginLabel(c,values));
    if(values.jumpFingerprint)pins.push(safe(c.ssh.host)+':'+c.ssh.port+' · '+values.jumpFingerprint);
  }
  for(const p of data.profiles){
    if(data.profileSecrets[p.id]){
      logins.push('网络 · '+endpoint(p)+' · '+networkLoginLabel(p.auth));
      if(p.auth==='token')tunnelCount++;
    }
    if(p.fingerprint)pins.push(endpoint(p)+' · '+p.fingerprint);
  }
  for(const p of data.models){
    if(data.modelSecrets[p.id])logins.push('模型 · '+safe(p.name)+' · '+safe(p.baseUrl)+' · API Key');
  }
  for(const d of data.serviceSecrets){
    const {name,detail}=serviceLabel(d);
    logins.push('同步服务 · '+name+' · '+safe(detail));
  }
  return {tunnelCount,serviceCount:data.serviceSecrets.length,panelCount:data.panels.length,direction:req.direction,location:safe(location),recurring:!!req.scheduleMinutes,logins,pins};
}
