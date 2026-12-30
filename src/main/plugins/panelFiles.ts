import {randomUUID} from 'node:crypto';
import {basename} from 'node:path';
import {dialog,type BrowserWindow} from 'electron';
import type {FileService,PanelFileCommand,PanelFileDrop,PanelFileResult,PanelFileValue} from '../../../sdk';
import {fileChunkBytes,isFileCommand} from '../../shared/utils/panelFiles';
import {panelServices,type LocalTool} from '../../shared/types/localTools';
import {beginFileOutput} from '../io/fileOutput';
import type {ExtensionGrants} from './extensionGrants';
import {collectSources,FileRequestError,readChunk,type PanelSource} from './panelFileSources';

type Grant=()=>boolean;
type Reader={service:'files:read';allowed:Grant;source:PanelSource};
type Writer={service:'files:write';allowed:Grant;output:Awaited<ReturnType<typeof beginFileOutput>>;
  offset:number;size?:number;target:string;timer?:NodeJS.Timeout;pending?:Promise<void>};
const revoked='面板已隐藏、关闭或文件权限已变更，请重新选择';
const expired='文件标识无效或已失效，请重新选择';
const invalid='文件操作参数无效';
const failed='文件不可用或读写失败，请检查文件和权限后重试';
const unknownSizeLimit=64*1024*1024;
function failure(error:unknown){
  return {error:error instanceof FileRequestError?error.message:failed};
}

/** One instance per sandbox. No renderer-controlled path is ever used to open or save a file. */
export class PanelFiles {
  private handles=new Map<string,Reader|Writer>();
  private closed=false;
  private choosing=false;
  private inFlight=0;

  constructor(private owner:BrowserWindow,private tool:LocalTool,private grants:Pick<ExtensionGrants,'pin'>,
    private active:()=>boolean){}

  private granted(service:FileService){
    const allowed=this.grants.pin(this.tool,service);
    if(!panelServices(this.tool.extension).includes(service) || !allowed())
      throw new FileRequestError('请在「调用权限」中授权'+(service==='files:read'?'读取文件':'保存文件'));
    return allowed;
  }

  private check(allowed:Grant){
    if(this.closed || !this.active() || !allowed())throw new FileRequestError(revoked);
  }

  private async select(paths:string[],drop:boolean,allowed:Grant){
    this.check(allowed);
    const selection=await collectSources(paths,drop,()=>this.check(allowed));
    this.check(allowed);
    if((!drop && selection.truncated) || selection.files.length+this.handles.size>4096)
      throw new FileRequestError('打开的文件过多，请释放已选文件后重试');
    for(const source of selection.files){
      this.handles.set(source.info.handle,{service:'files:read',allowed,source});
    }
    return {files:selection.files.map(item=>item.info),truncated:selection.truncated};
  }

  // Only the wrapper can resolve native File objects. Always confirm before traversing a dropped folder.
  async drop(paths:string[],truncated=false):Promise<PanelFileResult<PanelFileDrop|null>>{
    if(this.choosing || !paths.length || paths.length>2000)return {error:'请稍后重新拖入文件'};
    this.choosing=true;
    try{
      const allowed=this.granted('files:read');
      this.check(allowed);
      const names=paths.slice(0,3).map(p=>basename(p).replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,'�')).join('、');
      const answer=await dialog.showMessageBox(this.owner,{
        type:'question',title:'ConnBase · 文件访问',message:'允许插件读取拖入的文件和文件夹？',
        detail:this.tool.name+' · '+this.tool.id+' v'+this.tool.version+'\n'+names+(paths.length>3?'…':'')+'\n将读取 '+paths.length+
          ' 个拖入项目，包含文件夹内的普通文件。最多展开 8 层、2000 个文件，跳过点开头的项目和符号链接。',
        buttons:['取消','允许读取'],defaultId:0,cancelId:0,noLink:true
      });
      if(answer.response!==1)return {value:null};
      const result=await this.select(paths,true,allowed);
      return {value:{dropId:randomUUID(),files:result.files,truncated:truncated || result.truncated}};
    }catch(error){return failure(error);}
    finally{this.choosing=false;}
  }

  private async choose(cmd:Extract<PanelFileCommand,{op:'pick'|'beginSave'}>):Promise<PanelFileValue>{
    if(this.choosing)throw new FileRequestError('请先完成当前文件选择');
    this.choosing=true;
    try{
      const caption=this.tool.name+' · '+this.tool.id;
      if(cmd.op==='pick'){
        const allowed=this.granted('files:read');
        this.check(allowed);
        const choice=await dialog.showOpenDialog(this.owner,{title:'允许 '+caption+' 读取所选文件',
          properties:cmd.multiple?['openFile','multiSelections']:['openFile']});
        if(choice.canceled)return null;
        if(!choice.filePaths.length || (!cmd.multiple && choice.filePaths.length!==1))throw new FileRequestError(invalid);
        const {files}=await this.select(choice.filePaths,false,allowed);
        return {files};
      }
      const allowed=this.granted('files:write');
      this.check(allowed);
      const outputs=[...this.handles.values()].filter((v):v is Writer=>v.service==='files:write');
      if(outputs.length>=4 || this.handles.size>=4096)throw new FileRequestError('请先完成已有文件传输');
      const amount=cmd.size===undefined?'最多 64 MiB':cmd.size+' 字节';
      const choice=await dialog.showSaveDialog(this.owner,{title:'保存 '+caption+' 写入的文件 · '+amount+
        (cmd.contentType?' · '+cmd.contentType:''), defaultPath:cmd.name,properties:['showOverwriteConfirmation']});
      if(choice.canceled || !choice.filePath)return null;
      this.check(allowed);
      if(outputs.some(item=>item.target===choice.filePath))throw new FileRequestError('该目标正在写入中');
      const output=await beginFileOutput(choice.filePath);
      try{this.check(allowed);}catch(error){await output.discard();throw error;}
      const writer:Writer={service:'files:write',allowed,output,offset:0,size:cmd.size,target:choice.filePath};
      const handle=randomUUID();
      this.handles.set(handle,writer);
      this.touch(handle,writer);
      return {handle,chunkBytes:fileChunkBytes};
    }finally{this.choosing=false;}
  }

  private touch(handle:string,writer:Writer){
    if(writer.timer)clearTimeout(writer.timer);
    writer.timer=setTimeout(()=>void this.release(handle).catch(()=>{}),5*60_000);
    writer.timer.unref();
  }

  private async release(handle:string){
    const entry=this.handles.get(handle);
    this.handles.delete(handle);
    if(entry?.service==='files:write'){
      clearTimeout(entry.timer);
      await entry.pending?.catch(()=>{});
      await entry.output.discard();
    }
  }

  private async transfer(cmd:Exclude<PanelFileCommand,{op:'pick'|'beginSave'}>):Promise<PanelFileValue>{
    const handle=cmd.handle,entry=this.handles.get(handle);
    if(!entry)throw new FileRequestError(expired);
    if(cmd.op==='cancel'){await this.release(handle);return null;}
    const check=()=>{
      this.check(entry.allowed);
      if(this.handles.get(handle)!==entry)throw new FileRequestError(expired);
    };
    check();
    if(cmd.op==='read' && entry.service==='files:read'){
      const value=await readChunk(entry.source,cmd.offset,cmd.length??fileChunkBytes,check);
      check();
      return value;
    }
    if(entry.service!=='files:write' || cmd.op==='read')throw new FileRequestError(invalid);
    if(entry.pending)throw new FileRequestError('请先等待上个分块完成');
    if(cmd.op==='write' && (cmd.offset!==entry.offset ||
        cmd.offset+cmd.bytes.byteLength>(entry.size??unknownSizeLimit)))throw new FileRequestError('写入位置或长度不符');
    if(cmd.op==='finish' && entry.size!==undefined && entry.size!==entry.offset)
      throw new FileRequestError('写入尚未完成，原文件未替换');
    this.touch(handle,entry);
    let keep=false;
    try{
      entry.pending=cmd.op==='write'?entry.output.file.writeFile(cmd.bytes):entry.output.finish(check);
      await entry.pending;
      if(cmd.op!=='write')return null;
      check();
      entry.offset+=cmd.bytes.byteLength;
      keep=true;
      return {written:cmd.bytes.byteLength,nextOffset:entry.offset};
    }finally{
      entry.pending=undefined;
      if(!keep)await this.release(handle);
    }
  }

  async request(data:unknown):Promise<PanelFileResult>{
    if(!isFileCommand(data))return {error:invalid};
    if(this.inFlight>=4 && data.op!=='cancel')return {error:'请等待已有文件操作完成'};
    this.inFlight++;
    try{
      const value=data.op==='pick' || data.op==='beginSave'?await this.choose(data):await this.transfer(data);
      return {value};
    }catch(error){return failure(error);}
    finally{this.inFlight--;}
  }

  async revoke(service:FileService){
    await Promise.all([...this.handles].filter(([,h])=>h.service===service).map(([handle])=>this.release(handle)));
  }

  async close(){
    this.closed=true;
    await Promise.all([...this.handles.keys()].map(handle=>this.release(handle)));
  }
}
