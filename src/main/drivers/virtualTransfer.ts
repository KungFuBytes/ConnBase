import {randomUUID} from 'node:crypto';
import type {VirtualEntry} from '../../../sdk';
import type {FilesystemIdentity,FilesystemProvider,FileUpload,FileUploadReply} from '../../../sdk/driver';
import {fileChunkBytes,safeFileName} from '../../shared/utils/panelFiles';
import {childUri,validEntryName,visibleText,type FileTransferCommand,type FileTransferProgress,type FileViewResponse} from '../../shared/utils/virtualFiles';
import {beginFileOutput} from '../io/fileOutput';
import {collectSources,readChunk} from '../plugins/panelFileSources';
import {checkContent,checkMutation,requireFile,shape} from './virtualResults';

export interface TransferHost {
  open():Promise<string|undefined>;
  save(suggested:string):Promise<string|undefined>;
  progress(event:FileTransferProgress):void;
}
interface Context {
  host:TransferHost;
  provider:FilesystemProvider;
  identity:FilesystemIdentity;
  directory:string;
  entries:ReadonlyMap<string,VirtualEntry>;
  invoke<T>(operation:(signal:AbortSignal)=>Promise<T>):Promise<T>;
  confirm(detail:string,signal:AbortSignal):Promise<boolean>;
  check():void;
  reset():void;
}

const invalid='文件数据不完整或版本已变化，请刷新目录后重试。';
const localError='本机文件不可用或已变化。请检查文件、权限和剩余空间。';
async function local<T>(run:()=>Promise<T>){
  try{return await run();}catch{throw Error(localError);}
}

export class VirtualTransfer {
  private controller=new AbortController();
  readonly signal:AbortSignal;
  private committing=false;
  private lastProgress=0;
  constructor(private command:FileTransferCommand,private ctx:Context,lifetime:AbortSignal){
    this.signal=AbortSignal.any([lifetime,this.controller.signal]);
  }
  cancel(id:string){
    if(!this.committing && id===this.command.requestId)this.controller.abort();
  }
  private progress(name:string,done:number,size:number,committing=false){
    this.ctx.check();
    this.committing=committing;
    if(!committing && done<size && Date.now()-this.lastProgress<100)return;
    this.lastProgress=Date.now();
    this.ctx.host.progress({requestId:this.command.requestId,direction:this.command.op,name,done,size,committing});
  }
  async run():Promise<FileViewResponse>{
    try{
      return this.command.op==='download'?await this.download(this.command.name):await this.upload();
    }catch(error){
      if(this.controller.signal.aborted)return {type:'cancelled'};
      if(this.signal.aborted)throw Error('文件访问已结束，请重新授权。');
      throw error;
    }
  }
  private async download(name:string):Promise<FileViewResponse>{
    const {entries,host,identity,provider,check,invoke}=this.ctx;
    const entry=entries.get(name);
    requireFile(validEntryName(name)&&entry?.kind==='file'&&provider.download,'请选择当前目录中的普通文件。');
    const chosen=await local(()=>host.save(safeFileName(name)?name:'download.bin'));
    if(!chosen)return {type:'cancelled'};
    check();
    const output=await local(()=>beginFileOutput(chosen));
    try{
      let etag:string|undefined,size=entry.size,offset=0;
      do{
        const part=await invoke(signal=>provider.download!({...identity,uri:entry.uri,offset,maxBytes:fileChunkBytes,
          ...(etag?{etag}:{})},signal));
        requireFile(shape(part,'bytes offset size etag') && part.offset===offset && Number.isSafeInteger(part.size) &&
          part.size>=offset && (size===undefined || size===part.size) && visibleText(part.etag,1024) &&
          (!etag || etag===part.etag) && part.bytes instanceof Uint8Array &&
          part.bytes.byteLength===Math.min(fileChunkBytes,part.size-offset),invalid);
        etag=part.etag;size=part.size;
        await local(()=>output.file.writeFile(part.bytes));
        offset+=part.bytes.byteLength;
        this.progress(name,offset,size);
      }while(offset<size);
      this.progress(name,offset,size,true);
      await local(()=>output.finish(check));
      return {type:'downloaded',name,size};
    }finally{await local(()=>output.discard());}
  }
  private async upload():Promise<FileViewResponse>{
    const {directory,entries,identity,provider,check,host,confirm,invoke,reset}=this.ctx;
    requireFile(provider.upload);
    const path=await local(()=>host.open());
    if(!path)return {type:'cancelled'};
    check();
    const {files}=await local(()=>collectSources([path],false,check));
    check();
    const source=files[0];
    requireFile(files.length===1 && validEntryName(source.info.name),'请选择名称有效的普通文件。');
    const {name,size}=source.info;
    const existing=entries.get(name);
    requireFile(!existing||existing.kind==='file','同名目标不是普通文件，请先更改本机文件名。');
    const uri=childUri(directory,name,false);
    const target={...identity,uri,transferId:randomUUID()};
    let begin:FileUpload={...target,phase:'begin',size,create:true,overwrite:false};
    if(existing){
      const version=await invoke(signal=>provider.read({...identity,uri,maxBytes:1},signal));
      checkContent(version);
      requireFile(version.etag && Buffer.byteLength(version.dataBase64,'base64')<=1,
        '文件服务未提供可核对的版本，请更换本机文件名后上传。');
      begin={...target,phase:'begin',size,create:false,overwrite:true,etag:version.etag};
    }
    if(!await confirm((existing?'上传并覆盖文件':'上传新文件')+' · '+size+' 字节\n'+uri,this.signal))return {type:'cancelled'};
    check();
    const send=(input:FileUpload)=>invoke(signal=>provider.upload!(input,signal));
    const acknowledged=(reply:FileUploadReply,offset:number)=>{
      requireFile(shape(reply,'nextOffset')&&'nextOffset' in reply&&reply.nextOffset===offset,invalid);
    };
    let finished=false;
    try{
      acknowledged(await send(begin),0);
      let offset=0;
      while(offset<size){
        const {bytes}=await local(()=>readChunk(source,offset,fileChunkBytes,check));
        requireFile(bytes.length===Math.min(fileChunkBytes,size-offset),localError);
        const end=offset+bytes.byteLength;
        acknowledged(await send({...target,phase:'chunk',offset,bytes}),end);
        offset=end;
        this.progress(name,offset,size);
      }
      // Check again after the last remote acknowledgement, including for empty files.
      await local(()=>readChunk(source,size,0,check));
      this.progress(name,size,size,true);
      reset();
      const result=await send({...target,phase:'commit'});
      requireFile(result && typeof result==='object' && 'success' in result,invalid);
      checkMutation(directory,uri,result);
      finished=true;
      return {type:'changed'};
    }catch(error){
      if(this.committing)throw Error('未能确认上传结果，请刷新目录核对文件。');
      throw error;
    }finally{
      if(!finished){
        // Abort is idempotent and can only discard this transfer's unpublished data.
        const bounded=new AbortController();
        const timer=setTimeout(()=>bounded.abort(),3000);
        try{
          await Promise.race([Promise.resolve().then(()=>provider.upload!({...target,phase:'abort'},bounded.signal)),
            new Promise<void>(done=>bounded.signal.addEventListener('abort',()=>done(),{once:true}))]);
        }catch{ /* A disconnected provider must expire partial uploads itself. */ }
        finally{clearTimeout(timer);}
      }
    }
  }
}
