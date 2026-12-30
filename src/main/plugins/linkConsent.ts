import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {BrowserWindow} from 'electron';
import type {LocalTool} from '../../shared/types/localTools';
import type {AppSettings} from '../../shared/types/workspace';
import type {BrowserTarget} from '../../shared/utils/panelBrowser';
import {windowIcon} from '../windowIcon';

// A trusted, app-owned document, independent of the sandbox. The URL and plugin text never enter markup.
const consentPage='data:text/html;charset=utf-8,'+encodeURIComponent(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>ConnBase · 打开外部网页</title></head><body></body></html>`);

export function confirmBrowserLink(owner:BrowserWindow,tool:LocalTool,target:BrowserTarget,
  theme:AppSettings['theme'],signal:AbortSignal):Promise<boolean>{
  if(signal.aborted || owner.isDestroyed())return Promise.resolve(false);
  const win=new BrowserWindow({
    parent:owner,modal:true,show:false,width:590,height:430,minWidth:390,minHeight:350,icon:windowIcon(),
    title:'ConnBase · 打开外部网页',autoHideMenuBar:true,minimizable:false,maximizable:false,fullscreenable:false,
    webPreferences:{preload:join(__dirname,'link-consent.cjs'),partition:'link-'+randomUUID(),sandbox:true,
      contextIsolation:true,nodeIntegration:false,webSecurity:true,webviewTag:false,devTools:false,disableDialogs:true}
  });
  win.setMenu(null);
  const contents=win.webContents;
  contents.setWindowOpenHandler(()=>({action:'deny'}));
  contents.on('will-navigate',event=>event.preventDefault());
  return new Promise<boolean>((resolve,reject)=>{
    let finished=false,ready=false;
    const finish=(answer:boolean,error?:Error)=>{
      if(finished)return;
      finished=true;
      clearTimeout(startup);
      signal.removeEventListener('abort',cancel);
      owner.off('closed',cancel);
      if(!win.isDestroyed())win.destroy();
      if(error)reject(error);
      else resolve(answer);
    };
    const cancel=()=>finish(false);
    const failed=()=>finish(false,Error('无法显示网页确认窗口'));
    // A missing or stalled preload must not leave an invisible modal blocking the parent.
    const startup=setTimeout(failed,15_000);
    startup.unref();
    signal.addEventListener('abort',cancel,{once:true});
    owner.once('closed',cancel);
    win.once('closed',cancel);
    contents.once('render-process-gone',failed);
    contents.once('preload-error',failed);
    const trusted=(event:Electron.IpcMainEvent|Electron.IpcMainInvokeEvent)=>
      !finished && !contents.isDestroyed() && event.sender===contents && event.senderFrame===contents.mainFrame &&
      contents.getURL()===consentPage;
    contents.ipc.handle('link:load',event=>{
      if(!trusted(event))throw Error('无效的确认窗口');
      return {theme,name:tool.name,id:tool.id,version:tool.version,url:target.url};
    });
    contents.ipc.on('link:ready',event=>{
      if(!trusted(event) || ready)return;
      ready=true;
      clearTimeout(startup);
      win.show();
    });
    contents.ipc.on('link:answer',(event,answer:unknown)=>{
      if(!trusted(event))return;
      finish(answer===true && ready && win.isVisible() && win.isFocused() && !signal.aborted);
    });
    contents.ipc.on('link:failed',event=>{if(trusted(event))failed();});
    void contents.loadURL(consentPage).catch(failed);
  });
}
