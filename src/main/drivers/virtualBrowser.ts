import {VirtualTransfer,type TransferHost} from './virtualTransfer';
import type {FilesystemCapability,FilesystemDeclaration,VirtualEntry,VirtualMutation} from '../../../sdk';
import type {FilesystemProvider} from '../../../sdk/driver';
import {childUri,visibleText,virtualFileLimit,validEntryName,type FileViewCommand,type FileViewResponse} from '../../shared/utils/virtualFiles';
import {checkBytes,checkContent,checkMutation,checkPage,pageSize,requireFile,shape} from './virtualResults';

const methods={read:'read',download:'download',upload:'upload',write:'write',mkdir:'createDirectory',rename:'rename',delete:'delete'} as const;
export function verifyProviders(declarations?:FilesystemDeclaration[],providers?:Record<string,FilesystemProvider>){
  if(!declarations && providers===undefined)return;
  const mismatch='文件服务的实际功能与签名清单不一致。';
  requireFile(declarations && providers && typeof providers==='object' && !Array.isArray(providers) &&
    Object.keys(providers).length===declarations.length,mismatch);
  for(const {id,capabilities} of declarations){
    const provider=providers[id];
    requireFile(Object.hasOwn(providers,id) && provider && typeof provider.list==='function',mismatch);
    for(const key of Object.keys(methods) as FilesystemCapability[]){
      const method=provider[methods[key]];
      requireFile(capabilities.includes(key)?typeof method==='function':method===undefined,mismatch);
    }
  }
}

const ended='文件访问已结束，请重新授权。';
const invalid='文件操作无效或目标已变化，请刷新目录。';
const changes={
  write:'op name create dataBase64',mkdir:'op name',rename:'op name target overwrite',delete:'op name recursive'
} as const;

// One instance per approved workbench tab. Only the host knows cursors, versions and target URIs.
export class VirtualBrowser {
  private directory:string;
  private readonly seen=new Set<string>();
  private readonly entries=new Map<string,VirtualEntry>();
  private next?:string;
  private loaded=false;
  private editable?:{name:string;etag?:string};
  private busy=false;
  private transfer?:VirtualTransfer;
  private readonly lifetime=new AbortController();

  constructor(private connectionId:string|undefined,private definition:FilesystemDeclaration,
    private provider:FilesystemProvider,private readOnly:boolean,private check:()=>void,
    private confirm:(detail:string,signal?:AbortSignal)=>Promise<boolean>,private transferHost?:TransferHost){
    requireFile(definition.scope===(connectionId===undefined?'standalone':'connection'),'文件服务的授权范围无效。');
    this.directory=definition.rootUri;
  }

  cancel(requestId:string){this.transfer?.cancel(requestId);}
  close(){
    this.lifetime.abort();
    this.reset();
  }
  private reset(){
    this.loaded=false;
    this.seen.clear();
    this.entries.clear();
    this.next=undefined;
    this.editable=undefined;
  }
  private current(){
    requireFile(!this.lifetime.signal.aborted,ended);
    this.transfer?.signal.throwIfAborted();
    this.check();
  }
  private get identity(){return {providerId:this.definition.id,...(this.connectionId!==undefined && {connectionId:this.connectionId})};}

  private async invoke<T>(operation:(signal:AbortSignal)=>Promise<T>):Promise<T>{
    this.current();
    const lifetime=this.transfer?.signal??this.lifetime.signal;
    const controller=new AbortController();
    let expire!:()=>void;
    const interrupt=new Promise<never>((_,reject)=>{
      expire=()=>{controller.abort();reject(Error('ended'));};
    });
    const timer=setTimeout(expire,30_000);
    lifetime.addEventListener('abort',expire,{once:true});
    try{
      const value=await Promise.race([operation(controller.signal),interrupt]);
      this.current();
      return structuredClone(value);
    }catch{
      if(lifetime.aborted)throw Error(ended);
      if(controller.signal.aborted)throw Error('文件操作超时，请先刷新目录核对结果。');
      throw Error('文件服务调用失败，请检查连接并刷新目录。');
    }finally{
      clearTimeout(timer);
      lifetime.removeEventListener('abort',expire);
    }
  }

  async command(command:FileViewCommand):Promise<FileViewResponse>{
    this.current();
    requireFile(!this.busy,'正在处理另一个文件操作。');
    requireFile(command && typeof command==='object',invalid);
    this.busy=true;
    try{
      switch(command.op){
        case 'download':case 'upload':{
          requireFile(this.transferHost && this.loaded && this.definition.capabilities.includes(command.op) &&
            (command.op!=='upload'||!this.readOnly&&this.definition.capabilities.includes('write')) &&
            shape(command,command.op==='download'?'op name requestId':'op requestId') &&
            visibleText(command.requestId,80)&&/^[a-zA-Z0-9_-]+$/.test(command.requestId),invalid);
          const task=this.transfer=new VirtualTransfer(command,{
            host:this.transferHost,provider:this.provider,identity:this.identity,directory:this.directory,entries:this.entries,
            check:()=>this.current(),invoke:operation=>this.invoke(operation),confirm:this.confirm,reset:()=>this.reset(),
          },this.lifetime.signal);
          try{return await task.run();}finally{this.transfer=undefined;}
        }
        case 'list':case 'root':case 'up':case 'enter':case 'next':
          return await this.list(command);
        case 'read':{
          requireFile(shape(command,'op name') && validEntryName(command.name),invalid);
          const file=this.entries.get(command.name);
          requireFile(file?.kind==='file',invalid);
          this.editable=undefined;
          const result=await this.invoke(signal=>this.provider.read({...this.identity,uri:file.uri,maxBytes:virtualFileLimit},signal));
          const content=checkContent(result);
          if(!result.truncated)this.editable={name:file.name,etag:result.etag};
          return {type:'preview',name:file.name,content};
        }
        case 'write':case 'mkdir':case 'rename':case 'delete':
          return await this.change(command);
        default:throw Error(invalid);
      }
    }finally{this.busy=false;}
  }

  private async list(command:Extract<FileViewCommand,{op:'list'|'root'|'up'|'enter'|'next'}>):Promise<FileViewResponse>{
    requireFile(shape(command,command.op==='enter'?'op name':'op'),invalid);
    let uri=this.directory;
    const more=command.op==='next';
    if(command.op==='root')uri=this.definition.rootUri;
    if(command.op==='enter'){
      const folder=this.entries.get(command.name);
      requireFile(folder?.kind==='directory',invalid);
      uri=folder.uri;
    }
    if(command.op==='up'){
      requireFile(uri!==this.definition.rootUri,invalid);
      uri=uri.slice(0,uri.lastIndexOf('/',uri.length-2)+1);
    }
    const cursor=more?this.next:undefined;
    if(more){
      requireFile(cursor && !this.seen.has(cursor),invalid);
      this.seen.add(cursor);
      this.next=undefined;
    }
    const page=await this.invoke(signal=>this.provider.list({...this.identity,uri,limit:pageSize,...(cursor?{cursor}:{})},signal));
    checkPage(uri,page);
    requireFile(!more || !page.nextCursor || !this.seen.has(page.nextCursor));
    const names=new Set<string>();
    for(const entry of page.entries){
      requireFile(!names.has(entry.name) && !(more && this.entries.has(entry.name)));
      names.add(entry.name);
    }
    requireFile(!more || (this.entries.size+names.size<=10_000 && this.seen.size<=500),'目录过大，请缩小范围后重试。');
    if(!more)this.reset();
    this.loaded=true;
    this.directory=uri;
    this.next=page.nextCursor;
    for(const entry of page.entries)this.entries.set(entry.name,entry);
    return {type:'directory',uri,entries:page.entries,more:!!page.nextCursor};
  }

  private async change(command:Extract<FileViewCommand,{op:keyof typeof changes}>):Promise<FileViewResponse>{
    const {op,name}=command;
    requireFile(!this.readOnly && this.definition.capabilities.includes(op),'当前连接或文件服务不允许此操作。');
    requireFile(this.loaded && validEntryName(name) && shape(command,changes[op]),invalid);
    const entry=this.entries.get(name);
    const parent=this.directory,id=this.identity;
    const provider=this.provider;
    let target:string,detail:string,run:(signal:AbortSignal)=>Promise<VirtualMutation>;
    switch(command.op){
      case 'write':{
        const {create,dataBase64}=command;
        requireFile(typeof create==='boolean' && (create?!entry:entry?.kind==='file' && this.editable?.name===name),invalid);
        const length=checkBytes(dataBase64);
        target=childUri(parent,name,false);
        const etag=create?undefined:this.editable?.etag;
        detail=(create?'新建文件':'覆盖文件')+' · '+length+' 字节\n'+target+
          (!create && !etag?'\n服务未提供版本标记，无法检测其他人的更改。':'');
        run=signal=>provider.write!({...id,uri:target,dataBase64,create,overwrite:!create,...(etag?{etag}:{})},signal);
        break;
      }
      case 'mkdir':
        requireFile(!entry,invalid);
        target=childUri(parent,name,true);
        detail='创建目录\n'+target;
        run=signal=>provider.createDirectory!({...id,uri:target},signal);
        break;
      case 'rename':{
        const {overwrite}=command;
        requireFile(entry && (entry.kind==='file' || entry.kind==='directory') && typeof overwrite==='boolean' &&
          name!==command.target && validEntryName(command.target),invalid);
        const existing=this.entries.get(command.target);
        requireFile(overwrite?existing?.kind==='file' && entry.kind==='file' && this.definition.capabilities.includes('delete'):!existing,invalid);
        target=childUri(parent,command.target,entry.kind==='directory');
        detail=(overwrite?'重命名并覆盖已有文件':'重命名')+'\n'+entry.uri+'\n→ '+target;
        run=signal=>provider.rename!({...id,sourceUri:entry.uri,targetUri:target,overwrite},signal);
        break;
      }
      case 'delete':{
        const {recursive}=command;
        requireFile(entry && (entry.kind==='file' || entry.kind==='directory') && typeof recursive==='boolean' &&
          (!recursive || entry.kind==='directory'),invalid);
        target=entry.uri;
        detail=(recursive?'递归删除目录及全部内容':'删除')+'\n'+target;
        run=signal=>provider.delete!({...id,uri:target,recursive},signal);
        break;
      }
    }
    if(!await this.confirm(detail))return {type:'cancelled'};
    this.current();
    // A write may have reached the provider even on timeout. Re-list before another edit.
    this.reset();
    const result=await this.invoke(run);
    checkMutation(parent,target,result);
    return {type:'changed'};
  }
}
