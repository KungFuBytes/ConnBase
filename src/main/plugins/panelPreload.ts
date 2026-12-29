import { ipcRenderer } from 'electron';
import { scriptLimits } from '../../shared/types/pluginScript';
import {isClipboardCommand} from '../../shared/utils/panelClipboard';
import {dropBridge,installPanelFiles} from './panelFileBridge';
import {installPanelNetwork} from './panelNetworkBridge';
import {installPanelWorkspace} from './panelWorkspaceBridge';
import type {PanelSurface} from '../../../sdk';
import {browserTarget} from '../../shared/utils/panelBrowser';
import type {PanelEventBatch,PanelUnsubscribed,PanelService} from '../../../sdk';
import type { AppSettings } from '../../shared/types/workspace';
import styles from '../../../design-system/connbase.css';

type Theme = AppSettings['theme'];

// Runs inside the opaque-origin iframe. Only the trusted parent can change the theme.
const panelBridge = `<script>
  for (const eventType of ['error','unhandledrejection']) {
    window.addEventListener(eventType, () => window.parent.postMessage({type:'connbase.panelFailed'}, '*'), {once:true});
  }
  window.addEventListener('message', function (event) {
    if (event.source !== this.parent || event.data?.type !== 'connbase.theme') return;
    event.stopImmediatePropagation();
    const theme = event.data.theme;
    if (theme === 'dark' || theme === 'light') this.document.documentElement.dataset.cbTheme = theme;
  });
</script>`;

// Runs only in the trusted wrapper. The guest gets no preload, Node or IPC bridge.
if (process.isMainFrame) window.addEventListener('DOMContentLoaded', async () => {
  let failed=false;
  const reportFailure=()=>{
    if (failed) return;
    failed=true;
    ipcRenderer.send('panels:failed');
  };
  try {
    const frame = document.createElement('iframe');
    frame.title = '插件面板';
    // Let local forms handle submit. The CSP still forbids form submission and navigation.
    frame.setAttribute('sandbox','allow-scripts allow-forms');
    frame.referrerPolicy = 'no-referrer';
    frame.style.cssText = 'border:none;width:100vw;height:100vh;display:block';
    const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'";
    let current: Theme | undefined;
    const syncTheme = () => frame.contentWindow?.postMessage({type:'connbase.theme', theme:current}, '*');
    // Capture changes during both the IPC request and the first iframe navigation.
    ipcRenderer.on('panels:theme', (_event, value: unknown) => {
      if (value !== 'light' && value !== 'dark') return;
      current = value;
      document.documentElement.dataset.cbTheme=value;
      syncTheme();
    });
    let visible=false,loaded=false;
    const ready=()=>{
      if(loaded && visible && services.length)frame.contentWindow?.postMessage({type:'connbase.ready',services,...(surface && {surface})},'*');
    };
    ipcRenderer.on('panels:visible',()=>{visible=true;ready();});
    const {html,theme,services,surface,title}:{html:string;theme:Theme;services:PanelService[];surface?:PanelSurface;
      title?:string}=await ipcRenderer.invoke('panels:load');
    if(surface && title)installPanelWorkspace(frame,services,surface,title,styles);
    const storage=services.includes('storage:local');
    installPanelFiles(frame,services);
    installPanelNetwork(frame,services);
    let linkId:string|undefined;
    ipcRenderer.on('panels:browserRevoked',(_event,service:PanelService)=>{
      frame.contentWindow?.postMessage({type:'connbase.browserRevoked',service},'*');
    });
    const outstanding=new Map<string,{subscription:string;batch:string}>();
    ipcRenderer.on('panels:events',(_event,data:PanelEventBatch|PanelUnsubscribed)=>{
      if(data.type==='connbase.events')outstanding.set(data.service,{subscription:data.subscription,batch:data.batch});
      else outstanding.delete(data.service);
      frame.contentWindow?.postMessage(data,'*');
    });
    current ??= theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.cbTheme=current;
    frame.addEventListener('load', syncTheme);
    frame.addEventListener('load',()=>{loaded=true;ready();});
    frame.srcdoc = '<!DOCTYPE html><html data-cb-theme="'+current+'">'+
      '<meta http-equiv="Content-Security-Policy" content="'+policy+'">'+
      '<style>'+styles+'</style>'+panelBridge+dropBridge+html;
    let busy=false,saving=false,started=0,count=0;
    let observeStart=0,observeCount=0;
    let copying=false;
    window.addEventListener('message',async event=>{
      if (event.source!==frame.contentWindow || event.origin!=='null') return;
      if (event.data?.type==='connbase.panelFailed') return reportFailure();
      if(event.data?.type==='connbase.ack'){
        const {subscription,batch}=event.data;
        for(const [service,pending] of outstanding){
          if(pending.subscription===subscription && pending.batch===batch){
            outstanding.delete(service);
            ipcRenderer.send('panels:ack',subscription,batch);
            break;
          }
        }
        return;
      }
      if(!['connbase.run','connbase.storage','connbase.observe','connbase.clipboard','connbase.openUrl'].includes(event.data?.type))return;
      const {id,text}=event.data;
      if (typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return;
      if(event.data.type==='connbase.openUrl'){
        const respond=(out:object)=>frame.contentWindow?.postMessage({type:'connbase.openUrlResult',id,...out},'*');
        if(linkId){
          if(linkId!==id)respond({error:'请先处理当前打开网页的请求'});
          return;
        }
        const target=browserTarget(event.data.url);
        if(Object.keys(event.data).length!==3 || !target || !services.includes(target.service))
          return respond({error:'网址无效或未声明此浏览器来源'});
        if(document.activeElement!==frame || !document.hasFocus() || !navigator.userActivation.isActive)
          return respond({error:'请在面板内点击打开网页'});
        linkId=id;
        try{respond(await ipcRenderer.invoke('panels:openUrl',target.url));}
        catch{respond({error:'无法打开网页，请检查面板状态'});}
        finally{linkId=undefined;}
        return;
      }
      if(event.data.type==='connbase.clipboard'){
        const respond=(out:object)=>frame.contentWindow?.postMessage({type:'connbase.clipboardResult',id,...out},'*');
        const {id:_id,type:_type,...data}=event.data;
        if(!isClipboardCommand(data))return respond({error:'剪贴板请求无效或超出大小限制'});
        if(!services.includes(data.op==='readText'?'clipboard:read':'clipboard:write'))
          return respond({error:'此面板未声明该剪贴板操作'});
        if(copying || document.activeElement!==frame || !document.hasFocus() || !navigator.userActivation.isActive)
          return respond({error:'请在面板中点击粘贴或复制按钮'});
        copying=true;
        try{
          const request=data.op==='writePng'?{op:data.op,png:new Uint8Array(data.png)}:data;
          respond(await ipcRenderer.invoke('panels:clipboard',request));
        }catch{respond({error:'无法访问剪贴板，请检查面板状态'});}
        finally{copying=false;}
        return;
      }
      if(event.data.type==='connbase.observe'){
        const respond=(out:object)=>frame.contentWindow?.postMessage({type:'connbase.observed',id,...out},'*');
        const {service,enabled}=event.data;
        if(!services.includes(service) || !service.startsWith('events:') || typeof enabled!=='boolean' ||
          Object.keys(event.data).length!==4)return respond({error:'此面板没有声明该事件或请求无效'});
        const now=performance.now();
        if(now-observeStart>=1000){observeStart=now;observeCount=0;}
        if(++observeCount>32)return respond({error:'订阅操作过于频繁'});
        try{
          const result=await ipcRenderer.invoke('panels:observe',service,enabled);
          if(!enabled)outstanding.delete(service);
          respond(result);
        }
        catch{respond({error:'无法更新事件订阅，请检查插件状态'});}
        return;
      }
      if(event.data.type==='connbase.storage'){
        const respond=(out:object)=>frame.contentWindow?.postMessage({type:'connbase.storageResult',id,...out},'*');
        if(!storage)return respond({error:'插件未声明面板存储'});
        const {op,key,value}=event.data;
        if(!['get','set','delete'].includes(op) || typeof key!=='string' || key.length>64 ||
          Object.keys(event.data).length!==(op==='set'?5:4) ||
          (op==='set' && (typeof value!=='string' || value.length>4096)))return respond({error:'面板存储请求无效'});
        const now=performance.now();
        if(now-started>=1000){started=now;count=0;}
        if(saving || ++count>16)return respond({error:'面板存储繁忙，请稍后重试'});
        saving=true;
        try{
          const data=op==='set'?{op,key,value}:{op,key};
          respond(await ipcRenderer.invoke('panels:storage',data));
        }catch{
          respond({error:'面板存储请求失败'});
        }finally{saving=false;}
        return;
      }
      const send=(out:object)=>frame.contentWindow?.postMessage({type:'connbase.result',id,...out},'*');
      if (busy) return send({error:'请等待当前任务完成'});
      if (typeof text!=='string' || new TextEncoder().encode(text).length>scriptLimits.maxTextBytes)
        return send({error:'请输入 64 KiB 内的文本'});
      busy=true;
      try { send({result:await ipcRenderer.invoke('panels:run',text)}); }
      catch { send({error:'执行失败，检查插件是否可用及输入是否合法'}); }
      finally { busy=false; }
    });
    document.body.appendChild(frame);
  } catch {
    document.body.textContent='面板加载失败，请检查插件状态后重新打开。';
    reportFailure();
  }
});
