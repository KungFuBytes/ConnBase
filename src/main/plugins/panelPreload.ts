import { ipcRenderer } from 'electron';
import { scriptLimits } from '../../shared/types/pluginScript';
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
    frame.setAttribute('sandbox','allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.style.cssText = 'border:none;width:100vw;height:100vh;display:block';
    const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'";
    let current: Theme | undefined;
    const syncTheme = () => frame.contentWindow?.postMessage({type:'connbase.theme', theme:current}, '*');
    // Capture changes during both the IPC request and the first iframe navigation.
    ipcRenderer.on('panels:theme', (_event, value: unknown) => {
      if (value !== 'light' && value !== 'dark') return;
      current = value;
      syncTheme();
    });
    const {html, theme}: {html:string; theme:Theme} = await ipcRenderer.invoke('panels:load');
    current ??= theme === 'dark' ? 'dark' : 'light';
    frame.addEventListener('load', syncTheme);
    frame.srcdoc = '<!DOCTYPE html><html data-cb-theme="'+current+'">'+
      '<meta http-equiv="Content-Security-Policy" content="'+policy+'">'+
      '<style>'+styles+'</style>'+panelBridge+html;
    let busy=false;
    window.addEventListener('message',async event=>{
      if (event.source!==frame.contentWindow || event.origin!=='null') return;
      if (event.data?.type==='connbase.panelFailed') return reportFailure();
      if (event.data?.type!=='connbase.run') return;
      const {id,text}=event.data;
      if (typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return;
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
