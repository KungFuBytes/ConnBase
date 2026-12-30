import {ipcRenderer,webUtils} from 'electron';
import type {FileService,PanelService} from '../../../sdk';
import {isFileCommand} from '../../shared/utils/panelFiles';

// Capture file drops before the guest's listeners. The wrapper accepts native File objects only.
export const dropBridge='<script>('+function captureFileDrops(){
  const emit=window.parent.postMessage.bind(window.parent);
  let dragging=false;
  const end=()=>{
    if(!dragging)return;
    dragging=false;
    emit({type:'connbase.nativeDrag',active:false},'*');
  };
  for(const type of ['dragenter','dragover','dragleave','drop']){
    window.addEventListener(type,raw=>{
      const event=raw as DragEvent;
      const data=event.dataTransfer;
      if(!event.isTrusted || !data || (!dragging && !data.types.includes('Files')))return;
      event.stopImmediatePropagation();
      event.preventDefault();
      if(type==='dragleave'){
        if(!event.relatedTarget)end();
        return;
      }
      const position={x:event.clientX,y:event.clientY};
      if(type==='drop'){
        end();
        const files=[];
        for(let i=0;i<Math.min(data.files.length,2000);i++)files.push(data.files[i]);
        emit({type:'connbase.nativeDrop',position,files,truncated:data.files.length>files.length},'*');
        return;
      }
      data.dropEffect='copy';
      dragging=true;
      emit({type:'connbase.nativeDrag',active:true,position},'*');
    },true);
  }
}.toString()+')()</script>';

export function installPanelFiles(frame:HTMLIFrameElement,services:PanelService[]){
  const readable=services.includes('files:read');
  if(!readable && !services.includes('files:write'))return;
  const send=(msg:object)=>frame.contentWindow?.postMessage(msg,'*');
  ipcRenderer.on('panels:filesRevoked',(_event,service:FileService)=>send({type:'connbase.filesRevoked',service}));
  let pending=0,dropping=false;
  window.addEventListener('message',async event=>{
    if(event.source!==frame.contentWindow || event.origin!=='null')return;
    const msg=event.data;
    if(readable && (msg?.type==='connbase.nativeDrag' || msg?.type==='connbase.nativeDrop')){
      if(msg.type==='connbase.nativeDrag' && msg.active===false)return send({type:'connbase.drag',active:false});
      const {x,y}=msg.position??{};
      if(!Number.isFinite(x) || !Number.isFinite(y) || x<0 || y<0 || x>innerWidth || y>innerHeight)return;
      const position={x,y};
      if(msg.type==='connbase.nativeDrag')return send({type:'connbase.drag',active:true,position});
      if(dropping)return;
      const respond=(out:object)=>send({type:'connbase.dropped',position,...out});
      dropping=true;
      try{
        if(!Array.isArray(msg.files) || !msg.files.length || msg.files.length>2000 ||
            msg.files.some((file:unknown)=>!(file instanceof File)))return respond({error:'请从系统拖入文件或文件夹'});
        const paths=msg.files.map((file:File)=>webUtils.getPathForFile(file));
        if(paths.some((path:string)=>!path))return respond({error:'请从系统拖入文件或文件夹'});
        respond(await ipcRenderer.invoke('panels:drop',paths,msg.truncated===true));
      }catch{respond({error:'无法接收拖入的文件，请检查面板状态'});}
      finally{dropping=false;}
      return;
    }
    if(msg?.type!=='connbase.files')return;
    const {id,type:_type,...cmd}=msg;
    if(typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id))return;
    const respond=(out:object)=>send({type:'connbase.filesResult',id,...out});
    if(!isFileCommand(cmd))return respond({error:'文件操作参数无效'});
    if((cmd.op==='pick' || cmd.op==='beginSave') &&
      (document.activeElement!==frame || !document.hasFocus() || !navigator.userActivation.isActive))
      return respond({error:'请在面板中点击选择或保存文件'});
    if(pending>=(cmd.op==='cancel'?8:4))return respond({error:'请等待已有文件操作完成'});
    pending++;
    try{
      // Copy just the selected view. Do not serialize an oversized backing buffer.
      if(cmd.op==='write')cmd.bytes=new Uint8Array(cmd.bytes);
      respond(await ipcRenderer.invoke('panels:files',cmd));
    }catch{respond({error:'文件请求失败，请检查面板状态'});}
    finally{pending--;}
  });
}
