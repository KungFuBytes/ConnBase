import {isDeepStrictEqual} from 'node:util';
import type {CryptoStore} from '../security/cryptoStore';
import type {S3Destination,SnippetDestination,SnippetRef,SyncPlan,SyncServiceItem,WebDavDestination} from '../../shared/types/sync';
import {openDav,sealDav,validDavProfiles,accountHint,type StoredDav} from './davProfiles';
import {resolveS3,validateS3Login,sealS3,validS3Profiles,s3Url,type StoredS3} from './s3';
import {instanceUrl,validId,tokenOk,sameSite,resolveSnippet,sealSnippet,validSnippetProfiles,type StoredSnippet} from './snippetProfiles';
import {openSchedule,type StoredSchedule} from './schedule';
import {checksum,davUrl} from './transport';
import {ScopeError,selected} from './scope';

export interface AccountState {
  snippetProfiles?:StoredSnippet[];
  s3Profiles?:StoredS3[];
  davProfiles?:StoredDav[];
  syncSchedule?:StoredSchedule;
}

// The snapshot carries the precise destination, never a local ID, saved ciphertext,
// scheduled job, workspace password, last-write receipt or renderer persistence flag.
export type ServiceSecret=WebDavDestination|Omit<S3Destination,'profileId'>|Omit<SnippetDestination,'remember'>;
const labels={github:'GitHub Gist',gitee:'Gitee 代码片段',gitlab:'GitLab 代码片段'};
const siteKey=(p:SnippetRef)=>'t:'+checksum(JSON.stringify([p.provider,p.instance,p.id]));
const ref=(p:SnippetRef)=>({provider:p.provider,instance:p.instance,id:p.id});
const snippetLabel=(p:SnippetRef)=>(p.instance?p.instance+' · ':'')+p.id;
const bucketLabel=(p:StoredS3|Omit<S3Destination,'profileId'>)=>s3Url(p)+' · '+p.region;
const invalid='快照中的同步服务凭据无效或重复。';

function portable(d:WebDavDestination|S3Destination|SnippetDestination):ServiceSecret{
  if(d.kind==='s3'){
    const {profileId,...value}=d;
    return value;
  }
  if(d.kind==='snippet'){
    const {remember,...value}=d;
    return value;
  }
  return {kind:d.kind,url:davUrl(d),username:d.username,secret:d.secret};
}

export function checkServices(items:ServiceSecret[]){
  if(!Array.isArray(items)||items.length>97)throw Error(invalid);
  const seen=new Set<string>();
  for(const d of items){
    try{
      let key:string;
      if(d.kind==='webdav'){
        if(Object.keys(d).length!==4||davUrl(d)!==d.url)throw Error();
        key=JSON.stringify([d.kind,d.url,d.username]);
      }else if(d.kind==='s3'){
        if(Object.hasOwn(d,'profileId'))throw Error();
        const actual=validateS3Login({...d,profileId:''});
        if(!isDeepStrictEqual(d,portable(actual)))throw Error();
        key=JSON.stringify([d.kind,d.endpoint,d.region,d.bucket,d.objectKey,d.forcePathStyle,d.accessKeyId]);
      }else if(d.kind==='snippet'){
        if(Object.keys(d).length!==5||instanceUrl(d.provider,d.instance)!==d.instance||
          !validId(d.provider,d.id)||!tokenOk(d.token))throw Error();
        key=JSON.stringify([d.kind,d.provider,d.instance]);
      }else throw Error();
      if(seen.has(key))throw Error();
      seen.add(key);
    }catch{throw Error(invalid);}
  }
}

function savedS3(crypto:CryptoStore,p:StoredS3){
  const {credential,id,...target}=p;
  return portable(resolveS3(crypto,[p],{...target,kind:'s3',profileId:id,accessKeyId:'',secret:'',sessionToken:''}));
}
function savedSnippet(crypto:CryptoStore,p:StoredSnippet){
  return portable(resolveSnippet(crypto,[p],{...ref(p),kind:'snippet',token:'',remember:true},false));
}
interface Entry extends SyncServiceItem {open:()=>ServiceSecret}
function entries(state:AccountState,crypto:CryptoStore){
  const rows:Entry[]=[];
  for(const [index,p] of (state.davProfiles??[]).entries()){
    rows.push({id:'d:'+p.id,name:'WebDAV · 账号 '+(index+1),detail:p.url,open:()=>openDav(crypto,p)});
  }
  for(const [index,p] of (state.s3Profiles??[]).entries()){
    rows.push({id:'s:'+p.id,name:'S3 · 配置 '+(index+1),detail:bucketLabel(p),open:()=>savedS3(crypto,p)});
  }
  for(const p of state.snippetProfiles??[]){
    if(p.credential)rows.push({id:siteKey(p),name:labels[p.provider],detail:snippetLabel(p),open:()=>savedSnippet(crypto,p)});
  }
  const job=state.syncSchedule;
  if(job&&!job.s3?.id&&!job.davProfileId){
    rows.push({id:'j:'+job.id,name:(job.s3?'S3':'WebDAV')+' · 定时任务',detail:job.location,
      open:()=>portable(openSchedule(crypto,job).dest)});
  }
  return rows;
}

export function localServices(state:AccountState,crypto:CryptoStore):SyncServiceItem[]{
  return entries(state,crypto).map(({open,...item})=>{
    if(item.id.startsWith('d:')){
      const d=open();
      if(d.kind==='webdav')item.detail=accountHint(d.username)+' · '+d.url;
    }
    return item;
  });
}

export function projectServices(ids:string[],archive?:ServiceSecret[],local?:{state:AccountState;crypto:CryptoStore}){
  if(!ids.length)return [];
  if(archive)return selected(archive.map((d,i)=>({id:'r'+i,d})),ids,p=>p.id).map(p=>p.d);
  if(!local)throw new ScopeError();
  return selected(entries(local.state,local.crypto),ids,p=>p.id).map(p=>p.open());
}

export function serviceLabel(d:ServiceSecret){
  if(d.kind==='webdav')return {name:'WebDAV',detail:accountHint(d.username)+' · '+d.url};
  if(d.kind==='s3')return {name:'S3',detail:bucketLabel(d)};
  return {name:labels[d.provider],detail:snippetLabel(d)};
}

// Each snippet service has one current reference. Never replace an existing account
// or the token being used to read this archive without the user managing it separately.
function existing(state:AccountState,crypto:CryptoStore,d:ServiceSecret,reading?:StoredSnippet):{id?:string;blocked?:string}{
  const conflict='本机已有不同记录，请先核对并移除旧记录，或取消选择此项。';
  if(d.kind==='snippet'){
    if(reading&&sameSite(reading,d)){
      if(reading.credential&&isDeepStrictEqual(d,savedSnippet(crypto,reading)))return {id:siteKey(reading)};
      return {blocked:'正在使用该服务读取快照，请在同步窗口单独保存访问令牌。'};
    }
    const p=state.snippetProfiles?.find(p=>sameSite(p,d));
    if(!p)return {};
    if(p.id!==d.id)return {blocked:conflict};
    if(!p.credential)return {};
    return isDeepStrictEqual(d,savedSnippet(crypto,p))?{id:siteKey(p)}:{blocked:conflict};
  }
  if(d.kind==='webdav'){
    for(const p of state.davProfiles??[]){
      if(p.url!==d.url)continue;
      const login=openDav(crypto,p);
      if(login.username!==d.username)continue;
      return login.secret===d.secret?{id:'d:'+p.id}:{blocked:conflict};
    }
  }else{
    let different=false;
    for(const p of state.s3Profiles??[]){
      if(p.endpoint!==d.endpoint||p.bucket!==d.bucket||p.region!==d.region||
        p.objectKey!==d.objectKey||p.forcePathStyle!==d.forcePathStyle)continue;
      const current=savedS3(crypto,p);
      if(isDeepStrictEqual(d,current))return {id:'s:'+p.id};
      if(current.kind==='s3'&&d.accessKeyId===current.accessKeyId)different=true;
    }
    if(different)return {blocked:conflict};
  }
  return {};
}

export function archiveServices(state:AccountState,crypto:CryptoStore,items:ServiceSecret[],reading?:StoredSnippet):SyncServiceItem[]{
  return items.map((d,i)=>({id:'r'+i,...serviceLabel(d),blocked:existing(state,crypto,d,reading).blocked}));
}

export function planServices(state:AccountState,crypto:CryptoStore,items:ServiceSecret[],plan:SyncPlan,reading?:StoredSnippet){
  const ids:string[]=[];
  const davProfiles=state.davProfiles?.slice()??[];
  const s3Profiles=state.s3Profiles?.slice()??[];
  let snippetProfiles=state.snippetProfiles?.slice()??[];
  for(const d of items){
    const match=existing(state,crypto,d,reading);
    if(match.blocked)throw Error(match.blocked);
    if(match.id){ids.push(match.id);plan.skipped++;continue;}
    if(d.kind==='webdav'){
      const row=sealDav(crypto,d);
      davProfiles.push(row);ids.push('d:'+row.id);
    }else if(d.kind==='s3'){
      const row=sealS3(crypto,{...d,profileId:''});
      s3Profiles.push(row);ids.push('s:'+row.id);
    }else{
      const row=sealSnippet(crypto,{...d,remember:true});
      snippetProfiles=snippetProfiles.filter(p=>!sameSite(p,d));
      snippetProfiles.push(row);ids.push(siteKey(row));
    }
    plan.serviceSecrets++;
  }
  if(!validDavProfiles(davProfiles)||!validS3Profiles(s3Profiles)||!validSnippetProfiles(snippetProfiles))
    throw Error('每类同步服务最多保留 32 条本机记录，请减少所选账号。');
  return {ids,patch:plan.serviceSecrets?{davProfiles,s3Profiles,snippetProfiles}:{}};
}
