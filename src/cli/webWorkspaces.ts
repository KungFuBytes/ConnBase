import {SyncService} from '../main/sync/service';
import {checksum,davUrl,makeDavTransport,type SyncTransport} from '../main/sync/transport';
import {ScopeError} from '../main/sync/scope';
import type {AppStore} from '../main/storage/appStore';
import {isRecord} from '../main/tools/localToolPackage';
import {initialScope,syncIntervals,type WebDavDestination,type SyncRequest} from '../shared/types/sync';
import type {Profile,WebSyncPolicy} from './profile';
import type {WebSessions} from './webSessions';
import {openVaults,webStorage,type WebStorage} from './webVault';

type Args=Record<string,unknown>;
interface Access {signal:AbortSignal;verify:()=>Promise<void>;policy:WebSyncPolicy;approved:boolean}
type Source=Pick<Profile,'syncSource'>;

export class WebSyncError extends Error{
  constructor(message:string,readonly status=400){super(message);}
}
function check(ok:unknown,message='同步选项无效，请重新选择。'):asserts ok{
  if(!ok)throw new WebSyncError(message);
}
function exact(args:Args,...keys:string[]){
  check(Object.keys(args).length===keys.length&&keys.every(k=>Object.hasOwn(args,k)));
}
function target(policy:WebSyncPolicy,d:unknown,saved:false):asserts d is WebDavDestination;
function target(policy:WebSyncPolicy,d:unknown,saved:true):void;
function target(policy:WebSyncPolicy,d:unknown,saved:boolean){
  check(isRecord(d)&&typeof d.url==='string'&&policy.targets.includes(d.url),'只能选择已授权的 WebDAV 文件。');
  if(saved&&d.kind==='savedDav'){
    exact(d,'kind','profileId','url');
    check(typeof d.profileId==='string'&&!!d.profileId);
  }else{
    exact(d,'kind','url','username','secret');
    check(d.kind==='webdav');
    davUrl(d as WebDavDestination);
  }
}
function fail(error:unknown):never{
  if(error instanceof WebSyncError)throw error;
  // Only application diagnostics cross HTTP, never file paths, raw exceptions or server replies.
  if(error instanceof ScopeError)throw new WebSyncError('选择已失效或为空，请重新选择。');
  if(error instanceof Error){
    if(/^未找到要恢复/.test(error.message))throw new WebSyncError('未找到要恢复的快照，请核对 WebDAV 文件地址。');
    if(/^已取消敏感内容/.test(error.message))throw new WebSyncError('传输凭据或主机指纹前需要单独确认。');
    if(/^无法读取快照/.test(error.message))throw new WebSyncError('无法读取快照。请核对同步口令、文件完整性和格式版本。');
    if(/^同步口令/.test(error.message))throw new WebSyncError('同步口令需为 10 至 128 个字符。');
    if(/^(本机或远端|另一台设备|远端快照|预览已|定时上传已)/.test(error.message))
      throw new WebSyncError('内容或选择已改变，请重新预览。更新已有文件前请先完整恢复。');
    if(/^(同步已取消|上传后|未能核实)/.test(error.message))throw new WebSyncError('传输未确认，请先核对远端文件。');
    if(/^(WebDAV|远端|仅支持当前 ConnBase)/.test(error.message))
      throw new WebSyncError('请核对 WebDAV 文件、应用密码、证书和访问权限。更新需要强 ETag。');
  }
  throw new WebSyncError('工作台操作失败，请核对授权、存储和所选范围。');
}

class Workspace{
  readonly users=new Set<AbortSignal>();
  private current?:Access;
  private owner?:AbortSignal;
  private service:SyncService;

  constructor(private store:AppStore,dav:SyncTransport){
    const guard=async(d:WebDavDestination,signal:AbortSignal)=>{
      const access=this.current!;
      target(access.policy,d,false);
      await access.verify();
      signal.throwIfAborted();
    };
    this.service=new SyncService(store,async()=>{throw Error();},{
      async read(d,s){await guard(d,s);return dav.read(d,s);},
      async write(d,s,raw,tag){await guard(d,s);return dav.write(d,s,raw,tag);},
    },undefined,undefined,async()=>this.current?.approved===true,()=>this.current!.verify());
  }

  release(signal:AbortSignal){
    if(this.owner===signal){this.service.cancel();this.owner=undefined;}
    this.users.delete(signal);
    if(!this.users.size)this.service.shutdown();
  }

  private state(policy:WebSyncPolicy){
    const {store,service}=this;
    const {theme,defaultPageSize}=store.getSettings();
    const schedule=service.status();
    return {
      targets:policy.targets,sources:policy.sources,catalog:store.syncCatalog(),settings:{theme,defaultPageSize},
      accounts:store.davProfiles().filter(p=>policy.targets.includes(p.url)),
      schedule,blocked:!!schedule&&!policy.targets.includes(schedule.location),
      intervals:syncIntervals,send:initialScope(true),receive:initialScope(false),
    };
  }

  private sql(args:Args){
    exact(args,'id','updatedAt','title','content');
    const {id,updatedAt,title,content}=args;
    check(typeof id==='string'&&typeof updatedAt==='string'&&typeof title==='string'&&!!title.trim()&&title.length<=256&&
      !/[\x00-\x1f\x7f]/.test(title)&&typeof content==='string'&&!!content.trim()&&Buffer.byteLength(content)<=512*1024,
      '请填写标题和 SQL，内容最多 512 KiB。');
    const rows=this.store.getSnippets();
    const old=rows.find(s=>s.id===id);
    check(id?old&&old.updatedAt===updatedAt:!updatedAt&&rows.length<2048,'SQL 已变化，请重新打开。');
    const row=old??{id:'',createdAt:'',tags:[],dbType:'sql'};
    const item=this.store.saveSnippet({...row,title:title.trim(),content,updatedAt});
    return {id:item.id,updatedAt:item.updatedAt};
  }

  async run(access:Access,name:string,args:Args,source:()=>ReturnType<Source['syncSource']>){
    const {signal,policy}=access;
    const {store,service}=this;
    if(name==='cancel'){
      exact(args);
      if(this.owner===signal){service.cancel();this.owner=undefined;}
      return {};
    }
    if(this.current)throw new WebSyncError('工作台正在同步，请稍后再试。',409);
    this.current=access;
    try{
      switch(name){
        case 'state':exact(args);return this.state(policy);
        case 'seed':{
          exact(args,'id');
          check(typeof args.id==='string'&&policy.sources.includes(args.id));
          check(!store.getConnections().some(c=>c.name===args.id),'同名连接已存在，请勿重复导入。');
          store.saveConnection({...source(),id:''});
          break;
        }
        case 'saveSql':return this.sql(args);
        case 'sql':{
          exact(args,'id');
          const row=store.getSnippets().find(s=>s.id===args.id);
          check(row,'SQL 已变化，请重新打开。');
          return {id:row.id,title:row.title,updatedAt:row.updatedAt,content:row.content};
        }
        case 'deleteSql':{
          exact(args,'id','updatedAt');
          const row=store.getSnippets().find(s=>s.id===args.id&&s.updatedAt===args.updatedAt);
          check(row,'SQL 已变化，请重新打开。');
          store.deleteSnippet(row.id);
          break;
        }
        case 'settings':{
          exact(args,'theme','defaultPageSize');
          const {theme,defaultPageSize}=args;
          check((theme==='dark'||theme==='light')&&typeof defaultPageSize==='number'&&Number.isInteger(defaultPageSize)&&defaultPageSize>=1&&defaultPageSize<=200);
          store.saveSettings({theme,defaultPageSize});
          break;
        }
        case 'saveDav':
          exact(args,'destination');
          target(policy,args.destination,false);
          return service.saveDav(args.destination);
        case 'forgetDav':
          exact(args,'id');
          check(typeof args.id==='string'&&store.davProfiles().some(p=>p.id===args.id&&policy.targets.includes(p.url)));
          service.forgetDav(args.id);
          break;
        case 'preview':case 'apply':{
          const preview=name==='preview';
          if(preview)exact(args,...(args.id===undefined?['request']:['request','id']));
          else exact(args,'request','id','approve');
          const r=args.request;
          check(isRecord(r));
          target(policy,r.destination,true);
          const request=r as unknown as SyncRequest;
          if(preview){
            check(args.id===undefined||typeof args.id==='string'&&this.owner===signal);
            this.owner=signal;
            return await service.preview(request,signal,args.id);
          }
          check(this.owner===signal&&typeof args.id==='string'&&typeof args.approve==='boolean','预览已失效，请重新预览。');
          access.approved=args.approve;
          try{await service.apply(request,args.id,signal);}
          finally{this.owner=undefined;}
          break;
        }
        case 'stop':
          exact(args,'id');
          check(typeof args.id==='string');
          service.removeSchedule(args.id);
          break;
        case 'check':case 'tick':{
          exact(args,...(name==='check'?['id']:[]));
          check(name==='tick'||typeof args.id==='string');
          const job=service.status();
          check(!job||job.kind==='webdav'&&policy.targets.includes(job.location),'原定时地址已撤权，请移除任务。');
          const result=await service.scheduled(signal,args.id as string|undefined);
          return {result,schedule:service.status()};
        }
        default:throw new WebSyncError('不支持该工作台操作。');
      }
      return {};
    }finally{this.current=undefined;}
  }
}

/** HTTP sessions share one writer per grant, never a review or the administrator's SQL registry. */
export class WebWorkspaces{
  private vaults?:ReturnType<typeof openVaults>;
  private entries=new Map<string,Workspace>();
  private watching?:NodeJS.Timeout;
  private checking=false;
  private running=0;
  constructor(private profile:Source,private sessions:WebSessions,storage:WebStorage|undefined=webStorage(process.env),
    private dav:SyncTransport=makeDavTransport(process.env.CONNBASE_WEBDAV_USER_AGENT)){
    if(storage)this.vaults=openVaults(storage);
  }

  get enabled(){return !!this.vaults;}

  private bind(workspace:Workspace,identity:string,signal:AbortSignal){
    if(workspace.users.has(signal))return;
    workspace.users.add(signal);
    signal.addEventListener('abort',()=>{
      workspace.release(signal);
      if(!workspace.users.size){
        this.entries.delete(identity);
        if(!this.entries.size){clearInterval(this.watching);this.watching=undefined;}
      }
    },{once:true});
    this.watching??=setInterval(async()=>{
      if(this.checking)return;
      this.checking=true;
      try{await this.sessions.ready();}finally{this.checking=false;}
    },500).unref();
  }

  async run(key:string,name:string,args:Args){
    const grant=await this.sessions.check(key,name!=='tick'&&name!=='state');
    const signal=this.sessions.signal(key);
    const expired=()=>new WebSyncError('会话已失效，请重新登录。',401);
    if(!grant||!signal)throw expired();
    if(!grant.sync||!this.vaults)throw new WebSyncError('未开通 Web 同步。',403);
    const identity=checksum(JSON.stringify([grant.id,grant.sync.workspace]));
    const verify=async()=>{
      if(signal.aborted||await this.sessions.check(key)!==grant)throw expired();
    };
    // Limit simultaneous memory-hard key derivations even across independent users.
    const transfer=['apply','preview','check','tick'].includes(name);
    if(transfer&&this.running>=2)throw new WebSyncError('同步服务繁忙，请稍后重试。',429);
    if(transfer)this.running++;
    try{
      let workspace=this.entries.get(identity);
      if(!workspace){
        workspace=new Workspace(this.vaults(identity),this.dav);
        this.entries.set(identity,workspace);
      }
      this.bind(workspace,identity,signal);
      const result=await workspace.run({signal,verify,policy:grant.sync,approved:false},name,args,
        ()=>this.profile.syncSource(grant,args.id as string));
      await verify();
      return result;
    }catch(error){
      if(signal.aborted)throw expired();
      fail(error);
    }finally{if(transfer)this.running--;}
  }
}
