import {trackSurface} from '../agent/PanelChat';
import {useLayoutEffect,useRef,useState} from 'react';
import {AppWindow,RefreshCw} from 'lucide-react';
import type {ToolWorkspaceTab} from '../../../shared/types/workspace';
import type {PanelBounds} from '../../../shared/types/pluginScript';
import {Alert,Button} from '../../design-system';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';
import {pluginError} from './ExtensionActions';

// Native child views paint above the DOM. Yield to the host whenever its overlays open.
function placement(node:HTMLElement):PanelBounds|null{
  const {x,y,width,height}=node.getBoundingClientRect();
  if(!width || !height || document.hidden || y<48 || x<0)return null;
  for(const el of document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[role="menu"],.ct-menu')){
    if(el.getClientRects().length)return null;
  }
  return {x,y,width,height};
}

export function EmbeddedPanel({tab}:{tab:ToolWorkspaceTab}){
  const entry=tab.viewId===null?tab.entry:undefined;
  const active=useAppStore(s=>s.page==='workbench' && !s.agentPanelOpen && s.activeTabId===tab.id);
  const tool=useAppStore(s=>s.localTools.find(t=>t.id===tab.toolId));
  const slot=useRef<HTMLDivElement>(null);
  const enter=useRef<HTMLButtonElement>(null);
  const [token,setToken]=useState('');
  useLayoutEffect(()=>token?trackSurface(tab.id,token):undefined,[tab.id,token]);
  const [error,setError]=useState('');
  const [attempt,retry]=useState(0);

  useLayoutEffect(()=>{
    const api=getApi().plugins;
    let disposed=false,instance='';
    const release=(id:string)=>void api.releasePanel(id).catch(()=>{});
    const stop=api.onPanelAction((id,action)=>{
      if(disposed || id!==instance)return;
      if(typeof action==='object')return useAppStore.getState().setPanelTitle(tab.id,action.title);
      if(action==='dismiss'){
        instance='';
        useAppStore.getState().closeTab(tab.id);
        return;
      }
      if(action==='closed'){
        instance='';setToken('');setError('面板已关闭，请重新打开。');
      }else if(action==='palette')useAppStore.getState().setCommandPaletteOpen(true);
      else if(action==='agent')useAppStore.getState().toggleAgentPanel(true);
      else if(action==='return')enter.current?.focus();
    });
    // Do not start a guest for a discarded React mount.
    queueMicrotask(()=>{
      if(disposed)return;
      void api.mountPanel(tab.toolId,tab.revision,entry).then(id=>{
        if(disposed)return release(id);
        instance=id;
        setToken(id);
      }).catch(err=>{if(!disposed)setError(pluginError(err));});
    });
    return ()=>{
      disposed=true;
      stop();
      if(instance)release(instance);
    };
  },[tab.id,tab.toolId,tab.revision,entry,attempt]);

  useLayoutEffect(()=>{
    const node=slot.current;
    if(!active || !node || !token || error)return;
    const api=getApi().plugins;
    let disposed=false,previous='',frame=0;
    function update(){
      frame=0;
      if(disposed || !node)return;
      const rect=placement(node);
      const key=JSON.stringify([rect,window.devicePixelRatio]);
      if(key===previous)return;
      previous=key;
      void api.placePanel(token,rect).catch(err=>{
        if(!disposed)setError(pluginError(err));
      });
    }
    function schedule(){
      if(!frame)frame=requestAnimationFrame(update);
    }
    const resize=new ResizeObserver(update);
    resize.observe(node);
    const overlays=new MutationObserver(schedule);
    overlays.observe(document.body,{childList:true,subtree:true,attributes:true,
      attributeFilter:['open','hidden','class','style','aria-modal']});
    window.addEventListener('resize',schedule);
    document.addEventListener('visibilitychange',update);
    update();
    return ()=>{
      disposed=true;
      resize.disconnect();
      overlays.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener('resize',schedule);
      document.removeEventListener('visibilitychange',update);
      void api.placePanel(token,null).catch(()=>{});
    };
  },[token,active,error]);

  return <section className="h-full flex flex-col min-w-0" aria-label={tab.title}>
    <header className="flex gap-2 items-center px-3 py-1 text-xs border-b border-[var(--cb-border)]">
      <AppWindow size={15} className="shrink-0"/>
      <strong className="truncate" title={tab.toolId}>{tool?.name}</strong>
      <span className="truncate text-[var(--cb-secondary)]" title={tool?.author}>{tool?.author} · v{tool?.version}</span>
      <Button size="sm" variant="ghost" className="ml-auto shrink-0" ref={enter} disabled={!token || !!error}
        title="进入面板，按 Esc 返回工作台"
        onClick={()=>void getApi().plugins.focusPanel(token).catch(e=>setError(pluginError(e)))}>进入面板</Button>
    </header>
    <div ref={slot} className="min-h-0 flex-1" data-panel-slot={tab.toolId}>
      {error?<div className="p-3 grid gap-2 justify-items-start">
        <Alert tone="danger">{error}</Alert>
        <Button size="sm" onClick={()=>{setError('');setToken('');retry(n=>n+1);}}><RefreshCw/>重新打开</Button>
      </div>:!token && <p className="p-3 text-sm" role="status">正在加载面板…</p>}
    </div>
  </section>;
}
