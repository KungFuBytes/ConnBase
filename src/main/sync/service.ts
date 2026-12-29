import {profileItems} from './network';
import {sensitiveReview,type SensitiveReview} from './review';
import {randomUUID} from 'node:crypto';
import type {SnippetDestination,SnippetRef,WebDavDestination,SyncDestination,SyncScope} from '../../shared/types/sync';
import {s3Url} from './s3';
import {makeS3Transport,type S3Transport} from './s3Transport';
import {snippetKey} from './snippetProfiles';
import {makeSnippetTransport,type SnippetTransport} from './snippetTransport';
import type {RemoteFile} from './transport';
import {syncIntervals,type SyncRequest,type SyncPreview,type ScheduledDestination,type S3Destination,
  type SchedulePause,type SyncScheduleStatus,type ScheduleResult} from '../../shared/types/sync';
import {targetKey,contentKey,loginApproval,type StoredSchedule} from './schedule';
import type {AppStore} from '../storage/appStore';
import {decodeSnapshot,encodeSnapshot} from './envelope';
import {counts,restoreSelection} from './snapshot';
import {approvedVersion,ScopeError,validScope} from './scope';
import {SyncRefusal,checksum,davUrl,readFileTarget,requireTag,webdav,writeFileTarget,type SyncTransport} from './transport';

type PickFile=(send:boolean)=>Promise<string|null>;
type Pending={
  id:string;expires:number;revision:number;panelStamp:string;
  target:string;path:string;digest?:string;options:string;scope:string;session?:AbortSignal;review?:SensitiveReview;selectionRequired:boolean;
};
const stale='本机或远端内容已变化，请重新预览。';
function newTarget(d:SyncDestination){
  return d.kind==='snippet'?'留空 ID 新建片段。':'改用新文件名。';
}
function remoteChanged(d:SyncDestination){
  return Error('另一台设备可能已修改远端快照，或所选连接、路由、模型、面板、凭据、SQL 和设置范围不符。请完整恢复并保持原范围，或'+newTarget(d));
}

function inputs(req:SyncRequest){
  if(!req || !['send','receive'].includes(req.direction) || !validScope(req.scope) ||
     Object.keys(req).some(k=>!['direction','destination','password','scope','scheduleMinutes'].includes(k)) || !['file','webdav','savedDav','snippet','s3'].includes(req.destination?.kind))throw Error('同步选项无效。');
  const password=req.password;
  if(typeof password!=='string'||!password.trim()||password.length>256||Array.from(password).length<10||
    Array.from(password).length>128 || Buffer.from(password).toString()!==password)
    throw Error('同步口令需为 10 至 128 个字符，不能全为空白。');
  const d=req.destination;
  if(d.kind==='webdav')davUrl(d);
  if(req.scheduleMinutes!==undefined && ((d.kind!=='webdav'&&d.kind!=='savedDav'&&d.kind!=='s3')||req.direction!=='send'||!syncIntervals.includes(req.scheduleMinutes)))
    throw Error('定时上传仅支持保存到 WebDAV 或 S3，请核对间隔。');
  if(req.scheduleMinutes&&req.scope.serviceSecrets.some(id=>id.startsWith('j:')))
    throw Error('本次将替换原定时任务。请先单独保存服务账号，或改为仅本次上传。');
  return checksum(JSON.stringify([d.kind,req.direction,req.scheduleMinutes,
    password,d.kind==='savedDav'?[d.profileId,d.url]:d.kind==='webdav'?[d.url,d.username,d.secret]:d.kind==='s3'?[d.endpoint,d.region,d.bucket,
      d.objectKey,d.forcePathStyle,d.accessKeyId,d.secret,d.sessionToken,d.profileId]:
      d.kind==='snippet'?[d.provider,d.instance,d.id,d.remember,d.token]:undefined]));
}
function identity(d:SyncDestination,path:string){
  if(d.kind==='snippet')return snippetKey(d);
  return d.kind==='file'?checksum(path):targetKey(d);
}
function address(d:Exclude<SyncDestination,{kind:'file'}>){
  if(d.kind==='webdav')return davUrl(d);
  if(d.kind==='s3')return s3Url(d);
  const label=d.provider==='github'?'GitHub Secret Gist':d.provider==='gitee'?'Gitee 代码片段':d.instance;
  return label+' · '+(d.id||'新建片段');
}

/** Keep only a fingerprint of the reviewed options between calls. No password or query cache. */
export class SyncService{
  private pending?:Pending;
  private active?:AbortController;

  constructor(private store:AppStore,private pick:PickFile,private dav:SyncTransport=webdav,
    private snippets:SnippetTransport=makeSnippetTransport(),private s3:S3Transport=makeS3Transport(),
    private approve?:(review:SensitiveReview)=>Promise<boolean>,private beforeCommit?:()=>Promise<void>){}

  private destination(req:SyncRequest){
    const d=req.destination;
    if(d.kind==='savedDav')return this.store.resolveDav(d);
    if(d.kind==='s3')return this.store.resolveS3(d);
    return d.kind==='snippet'?this.store.resolveSnippet(d,req.direction==='send'):d;
  }

  private async read(d:SyncDestination,path:string,send:boolean,signal:AbortSignal):Promise<RemoteFile|undefined>{
    if(d.kind==='file')return readFileTarget(path,send,signal);
    if(d.kind==='s3')return this.s3.read(d,signal);
    if(d.kind==='webdav')return this.dav.read(d,signal);
    if(d.id)return {raw:await this.snippets.read(d,signal)};
  }

  testS3(d:S3Destination,save:boolean,session?:AbortSignal){
    return this.run(session,async signal=>{
      if(typeof save!=='boolean'||(save&&d?.profileId))throw Error('请填写新的 S3 配置。');
      this.pending=undefined;
      const revision=this.store.syncRevision;
      const dest=this.store.resolveS3(d);
      await this.s3.test(dest,signal);
      signal.throwIfAborted();
      if(revision!==this.store.syncRevision)throw Error(stale);
      if(save)return this.store.saveS3(dest);
    });
  }

  saveDav(d:WebDavDestination){
    if(this.active)throw Error('请等待当前同步结束。');
    this.pending=undefined;
    return this.store.saveDav(d);
  }

  forgetDav(id:string){
    if(this.active)throw Error('请等待当前同步结束。');
    this.store.forgetDav(id);
    this.pending=undefined;
  }

  forgetS3(id:string){
    if(this.active)throw Error('请等待当前同步结束。');
    this.store.forgetS3(id);
    this.pending=undefined;
  }

  forgetSnippet(ref:SnippetRef){
    if(this.active)throw Error('请等待当前同步结束。');
    this.store.forgetSnippet(ref);
    this.pending=undefined;
  }

  private async writeSnippet(d:SnippetDestination,signal:AbortSignal,raw:string,scope:SyncScope,prior:string|undefined,
    check:()=>void):Promise<SnippetRef>{
    const profile=this.store.prepareSnippet(d);
    // These providers have no common conditional write. Narrow the race after encryption.
    if(d.id){
      const current=await this.snippets.read(d,signal);
      if(checksum(current)!==prior)throw Error(stale);
    }
    check();
    const id=await this.snippets.write(d,signal,raw);
    const ref={provider:d.provider,instance:d.instance,id};
    try{
      signal.throwIfAborted();
      const saved=await this.snippets.read({...d,id},signal);
      check();
      if(saved!==raw)throw Error();
      this.store.recordSync({target:snippetKey(ref),digest:approvedVersion(checksum(raw),scope)},{snippet:{...profile,id}});
    }catch{throw Error('片段写入后未能确认版本。请在服务端核对最新片段，勿重复上传。');}
    return ref;
  }

  private automatic?:string;
  private clock?:{id:string;next:number;retry?:boolean;paused?:SchedulePause};

  status():SyncScheduleStatus|null{
    const job=this.store.syncSchedule;
    if(!job)return null;
    const {id,location,minutes,scope,lastUpload}=job;
    const tick=this.clock?.id===id?this.clock:undefined;
    return {id,kind:job.s3?'s3':'webdav',location,minutes,scope:structuredClone(scope),lastUpload,paused:job.paused??tick?.paused,
      running:this.automatic===id,retry:!!tick?.retry,nextCheck:tick?.next??lastUpload+minutes*60000};
  }

  removeSchedule(id:string){
    if(this.active && !this.automatic)throw Error('当前正在同步，请先停止同步。');
    this.store.stopSchedule(id);
    if(this.automatic===id)this.active?.abort();
  }

  shutdown(){
    this.pending=undefined;
    this.active?.abort();
  }

  /** Only a successful conditional write followed by an exact readback advances the receipt. */
  private async upload(dest:ScheduledDestination,signal:AbortSignal,raw:string,scope:SyncScope,tag?:string,job?:StoredSchedule){
    const target=targetKey(dest);
    const revision=this.store.syncRevision;
    if(dest.kind==='s3')await this.s3.write(dest,signal,raw,tag);
    else await this.dav.write(dest,signal,raw,tag);
    try{
      signal.throwIfAborted();
      const saved=await this.read(dest,'',false,signal);
      if(this.beforeCommit)await this.beforeCommit();
      signal.throwIfAborted();
      if(saved?.raw!==raw||revision!==this.store.syncRevision)throw Error();
      if(job||dest.kind==='s3')requireTag(saved);
      this.store.recordSync({target,digest:approvedVersion(checksum(raw),scope)},{schedule:job && {...job,lastUpload:Date.now()}});
    }catch{throw Error('上传后未能确认版本。请重新下载核对，勿直接重复上传。');}
  }

  /** A timer cannot approve a new endpoint, change scope, or supersede a manual preview. */
  async scheduled(session?:AbortSignal,forceId?:string):Promise<ScheduleResult>{
    if(session?.aborted)return 'deferred';
    const job=this.store.syncSchedule,status=this.status();
    if(forceId!==undefined && (!job||job.id!==forceId))throw Error('定时上传已变化，请重新打开。');
    if(!job || !status || status.paused || this.active || (!forceId && status.nextCheck>Date.now()) ||
      (this.pending && this.pending.expires>=Date.now() && !this.pending.session?.aborted))return 'deferred';
    const id=this.automatic=job.id;
    const next=()=>Date.now()+job.minutes*60000;
    this.clock={id,next:next()};
    const revision=this.store.syncRevision;
    try{
      return await this.run<ScheduleResult>(session,async signal=>{
        let failure:SchedulePause|'retry'='snapshot';
        try{
          const data=this.store.syncSnapshot(job.scope);
          const content=contentKey(data);
          if(content===job.content)return 'unchanged';
          failure='credentials';
          const {dest,password,approval}=this.store.openSchedule(id);
          if(loginApproval(data)!==approval)throw new ScopeError();
          const digest=this.store.lastSync(job.target);
          failure='remote';
          if(!digest)throw Error();
          failure='retry';
          const existing=await this.read(dest,'',false,signal);
          signal.throwIfAborted();
          failure='remote';
          if(!existing || approvedVersion(checksum(existing.raw),job.scope)!==digest)throw Error();
          const tag=requireTag(existing);
          if(this.store.syncRevision!==revision)return 'deferred';
          failure='snapshot';
          const raw=await encodeSnapshot(data,password);
          signal.throwIfAborted();
          if(this.store.syncRevision!==revision)return 'deferred';
          failure='verify';
          await this.upload(dest,signal,raw,job.scope,tag,{...job,content});
          return 'uploaded';
        }catch(error){
          if(signal.aborted && failure!=='verify')return 'deferred';
          if(error instanceof ScopeError)failure='scope';
          if(error instanceof SyncRefusal)failure=error.reason;
          if(failure==='retry'){
            this.clock={id,next:next(),retry:true};
            return 'retry';
          }
          // Keep a local stop even if the workspace cannot be written. A later
          // launch must still verify the old receipt before making another PUT.
          this.clock={id,next:next(),paused:failure};
          try{
            if(this.beforeCommit)await this.beforeCommit();
            this.store.stopSchedule(id,failure);
          }catch{/* keep the original file */}
          return 'paused';
        }
      });
    }finally{
      this.automatic=undefined;
      if(!this.clock.retry && !this.clock.paused)this.clock={id,next:next()};
    }
  }

  cancel(){
    if(this.automatic)return;
    this.pending=undefined;
    this.active?.abort();
  }

  private async run<T>(session:AbortSignal|undefined,job:(signal:AbortSignal)=>Promise<T>){
    if(this.active)throw Error('已有同步操作，请稍后重试。');
    const control=this.active=new AbortController();
    const signal=session?AbortSignal.any([control.signal,session]):control.signal;
    try{
      signal.throwIfAborted();
      return await job(signal);
    }catch(error){
      if(signal.aborted)throw Error('同步已取消。若已开始上传，请核对远端文件。');
      throw error;
    }finally{this.active=undefined;}
  }

  preview(req:SyncRequest,session?:AbortSignal,reviewId?:string):Promise<SyncPreview|null>{
    return this.run(session,async signal=>{
      const previous=this.pending;
      this.pending=undefined;
      const options=inputs(req),dest=this.destination(req),send=req.direction==='send';
      if(reviewId!==undefined && (send || !previous || previous.id!==reviewId || previous.session!==session ||
        previous.options!==options || previous.expires<Date.now() || previous.revision!==this.store.syncRevision))throw Error(stale);
      const path=reviewId!==undefined?previous!.path:dest.kind==='file'?await this.pick(send):address(dest);
      signal.throwIfAborted();
      if(!path)return null;
      const target=identity(dest,path),revision=this.store.syncRevision;
      if(reviewId!==undefined && previous!.target!==target)throw Error(stale);
      const receipt=dest.kind!=='file'?this.store.lastSync(target):undefined;
      const file=await this.read(dest,path,send,signal);
      signal.throwIfAborted();
      const digest=file?checksum(file.raw):undefined;
      if(reviewId!==undefined && previous!.digest!==digest)throw Error(stale);
      if(send && (digest?approvedVersion(digest,req.scope):undefined)!==receipt)throw remoteChanged(dest);
      if(!send && !file)throw Error('未找到要恢复的快照。请核对文件地址。');
      if(send && file && (dest.kind==='webdav'||dest.kind==='s3'))requireTag(file);
      const remote=file?await decodeSnapshot(file.raw,req.password):undefined;
      signal.throwIfAborted();
      if(revision!==this.store.syncRevision)throw Error(stale);
      // When the file contains only unselected settings, show its catalog without
      // touching target files. The user must choose a key before Apply is possible.
      const selectionRequired=!send&&!!remote&&!req.scope.panels.length&&!req.scope.serviceSecrets.length&&
        !!(remote.panels.length||remote.serviceSecrets.length)&&
        !remote.models.length&&!remote.connections.length&&!remote.snippets.length&&!remote.profiles.length&&
        !remote.groups.length&&!remote.tagNames.length&&(!req.scope.settings.length||!Object.keys(remote.settings).length);
      const {data,partial}=send?{data:this.store.syncSnapshot(req.scope),partial:false}:
        selectionRequired?{data:{...remote!,panels:[],serviceSecrets:[],settings:{}},partial:true}:restoreSelection(remote!,req.scope);
      const reading=!send&&dest.kind==='snippet'?this.store.prepareSnippet(dest):undefined;
      const plan=send||selectionRequired?{...counts(data),conflicts:[],skipped:0}:this.store.previewSnapshot(data,reading);
      const id=randomUUID();
      const description=sensitiveReview(data,req,path);
      const review=description.logins.length||description.panelCount||(!send&&description.pins.length)?description:undefined;
      const panelStamp=this.store.panelStamp(req.scope);
      this.pending={id,path,options,review,selectionRequired,scope:approvedVersion('',req.scope),
        revision,panelStamp,target,digest,expires:Date.now()+180000,session};
      const job=this.store.syncSchedule;
      const scheduleEffect=!job?undefined:!send?'pause':req.scheduleMinutes?'replace':job.target===target?'remove':undefined;
      const names=new Map(data.profiles.map(p=>[p.id,p.name]));
      return {id,location:path,createdAt:data.createdAt,counts:plan,scheduleEffect,selectionRequired,...this.store.describeExtras(data),
        items:data.connections.map(c=>({route:data.routes[c.id]?.map(n=>names.get(n)!),name:c.name,env:c.env,type:c.type,host:c.host,port:c.port})),
        titles:data.snippets.map(s=>s.title),
        destinationCounts:send&&remote?counts(remote):undefined,
        settings:data.settings,partial,catalog:send?undefined:this.store.archiveCatalog(remote!,reading),
        detached:data.snippets.filter(s=>!s.connectionId).length,
        profiles:profileItems(data),hostKeys:[...description.pins],logins:[...description.logins],
        availableLogins:send?description.logins.length:Object.keys(remote!.profileSecrets).length+Object.keys(remote!.connectionSecrets).length+Object.keys(remote!.modelSecrets).length+remote!.serviceSecrets.length,
        unbound:data.connections.filter(c=>c.route==='unbound'&&!data.routes[c.id]).length};
    });
  }

  apply(req:SyncRequest,id:string,session?:AbortSignal):Promise<SnippetRef|void>{
    return this.run(session,async signal=>{
      const p=this.pending;
      this.pending=undefined;
      const options=inputs(req);
      if(!p || p.selectionRequired || p.id!==id || p.expires<Date.now() || p.session!==session || p.options!==options || p.scope!==approvedVersion('',req.scope))throw Error('预览已失效，请重新预览。');
      const dest=this.destination(req),send=req.direction==='send';
      const path=dest.kind==='file'?p.path:address(dest);
      const check=()=>{
        signal.throwIfAborted();
        if(identity(dest,path)!==p.target || p.revision!==this.store.syncRevision ||
          p.panelStamp!==this.store.panelStamp(req.scope))throw Error(stale);
      };
      check();
      if(p.review){
        if(!this.approve||!await this.approve(p.review))throw Error('已取消敏感内容确认，未同步。');
        signal.throwIfAborted();
        if(p.expires<Date.now())throw Error(stale);
        check();
      }
      const file=await this.read(dest,path,send,signal);
      check();
      if((file?checksum(file.raw):undefined)!==p.digest)throw Error(stale);
      if(send){
        if(file)await decodeSnapshot(file.raw,req.password);
        check();
        const data=this.store.syncSnapshot(req.scope);
        const raw=await encodeSnapshot(data,req.password);
        check();
        if(dest.kind==='file')return writeFileTarget(path,raw,signal);
        if(this.store.lastSync(p.target)!==(p.digest?approvedVersion(p.digest,req.scope):undefined))throw remoteChanged(dest);
        if(dest.kind==='snippet')return this.writeSnippet(dest,signal,raw,req.scope,p.digest,check);
        const job=req.scheduleMinutes?
          this.store.prepareSchedule(dest,req.password,req.scheduleMinutes,req.scope,data,
            req.destination.kind==='savedDav'?req.destination.profileId:undefined):undefined;
        await this.upload(dest,signal,raw,req.scope,file?requireTag(file):undefined,job);
      }else{
        if(!file || !p.digest)throw Error(stale);
        const remote=await decodeSnapshot(file.raw,req.password);
        if(this.beforeCommit)await this.beforeCommit();
        check();
        const {data,partial}=restoreSelection(remote,req.scope);
        const receipt=dest.kind==='file'?undefined:{target:p.target,digest:p.digest,partial};
        const profile=dest.kind==='snippet'?this.store.prepareSnippet(dest):undefined;
        this.store.mergeSnapshot(data,receipt,profile);
      }
    });
  }
}
