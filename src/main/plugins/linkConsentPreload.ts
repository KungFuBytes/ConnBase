import {ipcRenderer} from 'electron';
import styles from '../../../design-system/connbase.css';

// This preload only runs in the app-owned consent window. It exposes no API to web content.
if(process.isMainFrame)window.addEventListener('DOMContentLoaded',async()=>{
  try{
    const {theme,name,id,version,url}=await ipcRenderer.invoke('link:load');
    const target=new URL(url);
    document.documentElement.dataset.cbTheme=theme==='dark'?'dark':'light';
    const style=document.createElement('style');
    style.textContent=styles+`
      body { height:100vh; display:flex; flex-direction:column; gap:var(--cb-space-4) }
      main { min-height:0; overflow:auto; overflow-wrap:anywhere; flex:1; padding:4px; margin:-4px }
      p { margin:0 }
      #site { font:600 var(--cb-font-heading)/1.5 var(--cb-mono); user-select:text }
      #plugin { color:var(--cb-secondary); unicode-bidi:isolate }
      #address { min-height:76px; flex:1; margin-top:calc(-1 * var(--cb-space-2)); font:var(--cb-font-body)/1.6 var(--cb-mono);
        resize:none; word-break:break-all; padding:var(--cb-space-2); background:var(--cb-surface); color:var(--cb-text) }
      #warning { color:var(--cb-warning) }
      footer { justify-content:flex-end; border-top:1px solid var(--cb-border); padding-top:var(--cb-space-4) }
    `;
    document.head.appendChild(style);
    document.body.className='cbui-panel';
    document.body.innerHTML=`
      <h1 class="cbui-title">在系统浏览器中打开网页？</h1>
      <main class="cbui-stack">
        <p id="plugin"></p>
        <p id="site"></p>
        <label class="cbui-label" for="address">完整网址</label>
        <textarea readonly id="address" class="cbui-input" spellcheck="false" dir="ltr"></textarea>
        <p id="warning"></p>
      </main>
      <footer class="cbui-row">
        <button class="cbui-button" id="cancel">取消</button>
        <button class="cbui-button" data-variant="primary" id="allow">打开网页</button>
      </footer>`;
    const el=(key:string)=>document.getElementById(key)!;
    el('plugin').textContent='请求插件　'+name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'�')+' · '+id+' v'+version;
    el('site').textContent=target.origin;
    (el('address') as HTMLTextAreaElement).value=target.href;
    el('warning').textContent=(target.protocol==='http:'?'此网址使用未加密的 HTTP。':'')+
      '网页可能使用浏览器中已有的登录状态。请检查站点和完整网址。';
    let answered=false;
    const answer=(allowed:boolean)=>{
      if(answered)return;
      answered=true;
      ipcRenderer.send('link:answer',allowed);
    };
    el('cancel').addEventListener('click',()=>answer(false));
    el('allow').addEventListener('click',event=>{
      if(event.isTrusted && document.hasFocus())answer(true);
    });
    document.addEventListener('keydown',event=>{
      if(event.key==='Escape'){event.preventDefault();answer(false);}
    });
    el('cancel').focus();
    ipcRenderer.send('link:ready');
  }catch{ipcRenderer.send('link:failed');}
});
