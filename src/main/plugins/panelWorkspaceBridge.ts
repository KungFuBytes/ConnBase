import {ipcRenderer} from 'electron';
import type {PanelService,PanelSurface,WorkspaceCommand,WorkspaceService} from '../../../sdk';
import {workspaceService} from '../../shared/utils/panelWorkspace';

// Host-owned title strip. A guest can neither cover it nor prevent the user from closing the widget.
function floatingControls(frame:HTMLIFrameElement,title:string,styles:string){
  const style=document.createElement('style');
  style.textContent=styles;
  document.head.appendChild(style);
  const header=document.createElement('header');
  header.style.cssText='height:32px;display:flex;align-items:center;background:var(--cb-surface);color:var(--cb-text);border-bottom:1px solid var(--cb-border);box-sizing:border-box;font:600 12px var(--cb-font);user-select:none';
  const handle=document.createElement('span');
  handle.style.cssText='flex:1;min-width:0;padding:6px 10px;white-space:nowrap;text-overflow:ellipsis;overflow:hidden;cursor:move;touch-action:none';
  const setTitle=(text:string)=>{handle.textContent='⠿  '+text;handle.title='拖动浮窗 · '+text;};
  setTitle(title);
  ipcRenderer.on('panels:title',(_event,text:string)=>setTitle(text));
  ipcRenderer.on('panels:positionFailed',()=>setTitle('未能保存位置，原文件已保留'));
  const close=document.createElement('button');
  close.className='cbui-button';
  close.dataset.variant='ghost';
  close.dataset.size='sm';
  close.textContent='×';
  close.title='关闭浮窗';
  close.setAttribute('aria-label',close.title);
  close.onclick=()=>window.close();
  handle.onpointerdown=e=>{
    if(e.button!==0 || !e.isPrimary)return;
    handle.setPointerCapture(e.pointerId);
    void ipcRenderer.invoke('panels:workspace',{op:'beginDrag'}).catch(()=>{});
  };
  handle.onlostpointercapture=()=>void ipcRenderer.invoke('panels:workspace',{op:'endDrag'}).catch(()=>{});
  header.append(handle,close);
  document.body.appendChild(header);
  frame.style.height='calc(100vh - 32px)';
}

export function installPanelWorkspace(frame:HTMLIFrameElement,services:PanelService[],surface:PanelSurface,
  title:string,styles:string){
  if(surface.kind==='floating')floatingControls(frame,title,styles);
  const send=(data:object)=>frame.contentWindow?.postMessage(data,'*');
  ipcRenderer.on('panels:workspaceRevoked',(_event,service:WorkspaceService)=>{
    send({type:'connbase.workspaceRevoked',service});
  });
  let start=0,count=0,lastOpen=-Infinity;
  const pending=new Set<string>();
  window.addEventListener('message',async event=>{
    if(event.source!==frame.contentWindow || event.origin!=='null' || event.data?.type!=='connbase.workspace')return;
    const {type:_type,id,...data}=event.data;
    if(typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id) || pending.has(id))return;
    const reply=(result:object)=>send({type:'connbase.workspaceResult',id,...result});
    const service=workspaceService(data);
    if(!service || !services.includes(service))return reply({error:'工作台请求无效或未声明该权限'});
    const {op}=data as WorkspaceCommand;
    const now=performance.now();
    if(now-start>=1000){count=0;start=now;}
    if(op!=='endDrag' && (++count>16 || pending.size>=4))return reply({error:'工作台操作过于频繁'});
    if(op!=='setRecommendations' && op!=='clearRecommendations' && op!=='getTitle' && op!=='setTitle' && op!=='endDrag'){
      if(document.activeElement!==frame || !document.hasFocus() || !navigator.userActivation.isActive)
        return reply({error:'请在面板内点击或按键操作'});
      if(op.startsWith('open')){
        if(now-lastOpen<300)return reply({error:'请稍后再打开'});
        lastOpen=now;
      }
    }
    pending.add(id);
    try{reply(await ipcRenderer.invoke('panels:workspace',data));}
    catch{reply({error:'请检查当前面板和工作台授权'});}
    finally{pending.delete(id);}
  });
}
