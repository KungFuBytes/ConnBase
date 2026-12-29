import {randomUUID} from 'node:crypto';
import type {SyncRequest,SyncPreview} from '../../shared/types/sync';
import type {AppStore} from '../storage/appStore';
import {decodeSnapshot,encodeSnapshot} from './envelope';
import {counts} from './snapshot';
import {checksum,davUrl,readFileTarget,requireTag,webdav,writeFileTarget,type SyncTransport} from './transport';

type PickFile=(send:boolean)=>Promise<string|null>;
type Pending={
  id:string;expires:number;revision:number;
  target:string;path:string;digest?:string;options:string;session?:AbortSignal;
};
const stale='本机或远端内容已变化，请重新预览。';
const remoteChanged='另一台设备可能已修改远端快照。请先下载并确认恢复，或改用新文件名。';

function inputs(req:SyncRequest){
  if(!req || !['send','receive'].includes(req.direction) || typeof req.includeSql!=='boolean' ||
     typeof req.applySettings!=='boolean'|| !['file','webdav'].includes(req.destination?.kind))throw Error('同步选项无效。');
  const password=req.password;
  if(typeof password!=='string'||!password.trim()||password.length>256||Array.from(password).length<10||
    Array.from(password).length>128 || Buffer.from(password).toString()!==password)
    throw Error('同步口令需为 10 至 128 个字符，不能全为空白。');
  const d=req.destination;
  if(d.kind==='webdav')davUrl(d);
  return JSON.stringify([d.kind,req.direction,req.includeSql,req.applySettings]);
}
const identity=(req:SyncRequest,path:string)=>checksum(JSON.stringify([req.destination.kind,path,
  req.destination.kind==='webdav'?req.destination.username:undefined]));

/** Only the approved target, revision and content digest live between calls. No password or query cache. */
export class SyncService{
  private pending?:Pending;
  private active?:AbortController;

  constructor(private store:AppStore,private pick:PickFile,private dav:SyncTransport=webdav){}

  cancel(){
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

  preview(req:SyncRequest,session?:AbortSignal):Promise<SyncPreview|null>{
    return this.run(session,async signal=>{
      this.pending=undefined;
      const options=inputs(req),dest=req.destination,send=req.direction==='send';
      const path=dest.kind==='file'?await this.pick(send):davUrl(dest);
      signal.throwIfAborted();
      if(!path)return null;
      const target=identity(req,path),revision=this.store.syncRevision;
      const receipt=dest.kind==='webdav'?this.store.lastSync(target):undefined;
      const file=dest.kind==='file'?await readFileTarget(path,send,signal):await this.dav.read(dest,signal);
      signal.throwIfAborted();
      const digest=file?checksum(file.raw):undefined;
      if(send && digest!==receipt)throw Error(remoteChanged);
      if(!send && !file)throw Error('未找到要恢复的快照。请核对文件地址。');
      if(send && file)requireTag(file);
      const remote=file?await decodeSnapshot(file.raw,req.password):undefined;
      signal.throwIfAborted();
      if(send && remote?.snippets.length && !req.includeSql)throw Error('已有快照包含收藏的 SQL。请勾选同步 SQL 或改用新文件名。');
      if(revision!==this.store.syncRevision)throw Error(stale);
      const data=send?this.store.syncSnapshot(req.includeSql):remote!;
      const plan=send?{...counts(data),conflicts:[],skipped:0}:this.store.previewSnapshot(data);
      const id=randomUUID();
      this.pending={id,path,options,revision,target,digest,expires:Date.now()+180000,session};
      return {id,location:path,createdAt:data.createdAt,counts:plan,
        items:data.connections.map(c=>({name:c.name,env:c.env,type:c.type,host:c.host,port:c.port})),
        titles:data.snippets.map(s=>s.title),
        destinationCounts:send&&remote?counts(remote):undefined,
        theme:data.settings.theme,sidebarWidth:data.settings.sidebarWidth!,
        unbound:data.connections.filter(c=>c.route==='unbound').length};
    });
  }

  apply(req:SyncRequest,id:string,session?:AbortSignal):Promise<void>{
    return this.run(session,async signal=>{
      const p=this.pending;
      this.pending=undefined;
      const options=inputs(req);
      if(!p || p.id!==id || p.expires<Date.now() || p.session!==session || p.options!==options)throw Error('预览已失效，请重新预览。');
      const dest=req.destination,send=req.direction==='send';
      const path=dest.kind==='file'?p.path:davUrl(dest);
      const check=()=>{
        signal.throwIfAborted();
        if(identity(req,path)!==p.target || p.revision!==this.store.syncRevision)throw Error(stale);
      };
      check();
      const file=dest.kind==='file'?await readFileTarget(path,send,signal):await this.dav.read(dest,signal);
      check();
      if((file?checksum(file.raw):undefined)!==p.digest)throw Error(stale);
      if(send){
        if(file)await decodeSnapshot(file.raw,req.password);
        check();
        const raw=await encodeSnapshot(this.store.syncSnapshot(req.includeSql),req.password);
        check();
        if(dest.kind==='file')return writeFileTarget(path,raw,signal);
        if(this.store.lastSync(p.target)!==p.digest)throw Error(remoteChanged);
        await this.dav.write(dest,signal,raw,file?requireTag(file):undefined);
        try{
          signal.throwIfAborted();
          const saved=await this.dav.read(dest,signal);
          signal.throwIfAborted();
          if(saved?.raw!==raw)throw Error();
          this.store.recordSync({target:p.target,digest:checksum(raw)});
        }catch{throw Error('上传后未能确认版本。请重新下载核对，勿直接重复上传。');}
      }else{
        if(!file || !p.digest)throw Error(stale);
        const remote=await decodeSnapshot(file.raw,req.password);
        check();
        this.store.mergeSnapshot(remote,req.applySettings,dest.kind==='webdav'?{target:p.target,digest:p.digest}:undefined);
      }
    });
  }
}
