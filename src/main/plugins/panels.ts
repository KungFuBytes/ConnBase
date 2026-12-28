import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { BrowserWindow, type IpcMainInvokeEvent, session } from 'electron';
import { windowIcon } from '../windowIcon';
import { identity } from './extensionGrants';
import { reportPluginFailure } from '../diagnostics/capture';
import type { ScriptHost } from './scriptHost';
import type { LocalTool } from '../../shared/types/localTools';
import type { AppSettings } from '../../shared/types/workspace';
import { requireValid } from '../tools/localToolPackage';

const shell='data:text/html;charset=utf-8,'+encodeURIComponent('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"></body></html>');

export class PluginPanels {
  private openWindows=new Map<string,{win:BrowserWindow;tool:LocalTool}>();
  constructor(private scripts:ScriptHost,private lookup:(id:string)=>LocalTool,
    private theme: AppSettings['theme'],
    private confirmNative:(owner:BrowserWindow,tool:LocalTool)=>Promise<boolean>) {}

  setTheme(theme: AppSettings['theme']) {
    if (theme === this.theme) return;
    this.theme = theme;
    for (const {win} of this.openWindows.values()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('panels:theme', theme);
    }
  }

  async open(owner:BrowserWindow,tool:LocalTool,html:string) {
    const {id,version,scriptHash}=tool;
    requireValid(tool.extension?.ui && scriptHash && html,'插件不包含自定义面板');
    this.invalidate();
    const previous=this.openWindows.get(id);
    if (previous) return previous.win.focus();
    const isolated=session.fromPartition('panel-'+randomUUID(),{cache:false});
    isolated.setPermissionCheckHandler(()=>false);
    isolated.setPermissionRequestHandler((_wc,_permission,done)=>done(false));
    isolated.on('will-download',event=>event.preventDefault());
    isolated.webRequest.onBeforeRequest((request,done)=>{
      done({cancel:request.url!==shell && request.url!=='about:srcdoc' && request.url!=='about:blank'});
    });
    const win=new BrowserWindow({
      icon:windowIcon(),
      parent:owner,title:'ConnBase · '+tool.name,width:780,height:600,show:false,
      webPreferences:{preload:join(__dirname,'panel-preload.cjs'),session:isolated,
        sandbox:true,contextIsolation:true,nodeIntegration:false,nodeIntegrationInSubFrames:false,
        webSecurity:true,webviewTag:false,devTools:false,disableDialogs:true},
    });
    win.setMenu(null);
    const contents=win.webContents;
    contents.setWindowOpenHandler(()=>({action:'deny'}));
    contents.on('will-frame-navigate',event=>{
      if(event.isMainFrame || event.url!=='about:srcdoc') event.preventDefault();
    });
    contents.on('page-title-updated',event=>event.preventDefault());
    // One report per broken panel, even if a renderer crash also rejects loadURL.
    let reported=false;
    const fault=(code:'panel_failed'|'panel_crashed')=>{
      if (reported || win.isDestroyed() || owner.isDestroyed()) return;
      reported=true;
      reportPluginFailure(code,tool);
    };
    contents.once('preload-error',()=>fault('panel_failed'));
    contents.on('render-process-gone',(_event,details)=>{
      if (details.reason!=='clean-exit' && details.reason!=='killed') fault('panel_crashed');
    });
    contents.ipc.on('panels:failed',event=>{
      if (!win.isDestroyed() && event.sender===contents && event.senderFrame===contents.mainFrame) fault('panel_failed');
    });
    let requestId:string|undefined;
    const check=(event:IpcMainInvokeEvent)=>{
      requireValid(!win.isDestroyed() && event.sender===contents && event.senderFrame===contents.mainFrame &&
        identity(this.lookup(id))===identity(tool),'插件已变更，请重新打开面板');
    };
    contents.ipc.handle('panels:load',event=>{check(event);return {html, theme:this.theme};});
    contents.ipc.handle('panels:run',async (event,text:unknown)=>{
      check(event);
      requireValid(!requestId && typeof text==='string','任务忙或输入无效');
      requestId=randomUUID();
      try {
        if (tool.extension!.runtime.type==='stdio') {
          requireValid(await this.confirmNative(win,tool),'已取消本机调用');
          check(event);
        }
        const {result}=await this.scripts.run({id,version,scriptHash,text,requestId});
        check(event);
        return result;
      } finally { requestId=undefined; }
    });
    this.openWindows.set(id,{win,tool});
    const close=()=>{if (!win.isDestroyed()) win.destroy();};
    owner.once('closed',close);
    win.once('closed',()=>{
      owner.off('closed',close);
      if (requestId) this.scripts.cancel(requestId);
      this.openWindows.delete(id);
    });
    try {
      await win.loadURL(shell);
      if (!win.isDestroyed()) win.show();
    } catch(error) { fault('panel_failed'); close(); throw error; }
  }

  closeAll() {
    for (const {win} of this.openWindows.values()) if (!win.isDestroyed()) win.destroy();
    this.openWindows.clear();
  }

  invalidate() {
    for (const [id,{win,tool}] of this.openWindows) {
      try { if (identity(this.lookup(id))===identity(tool)) continue; } catch { /* revoked */ }
      win.destroy();
    }
  }
}
