import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {BrowserWindow,WebContentsView,session,type IpcMainInvokeEvent,type WebContents,type WebPreferences} from 'electron';
import {windowIcon} from '../windowIcon';
import {identity,type ExtensionGrants} from './extensionGrants';
import {PanelEvents,type EventSubscription} from './panelEvents';
import {PanelClipboard} from './panelClipboard';
import {PanelFiles} from './panelFiles';
import {PanelNetwork} from './panelNetwork';
import {networkTarget,validNetworkId} from '../../shared/utils/panelNetwork';
import {isBrowserService,isNetworkService} from '../../shared/types/localTools';
import {PanelBrowser} from './panelBrowser';
import {browserTarget} from '../../shared/utils/panelBrowser';
import {isFileCommand} from '../../shared/utils/panelFiles';
import type {FileService,NetworkService,BrowserService} from '../../../sdk';
import {isClipboardCommand} from '../../shared/utils/panelClipboard';
import {reportPluginFailure} from '../diagnostics/capture';
import type {ScriptHost} from './scriptHost';
import {storageFailure,type PanelStorage} from './panelStorage';
import {isClipboardService,isEventService,isFileService,panelServices,type EventService} from '../../shared/types/localTools';
import type {LocalTool} from '../../shared/types/localTools';
import type {AppSettings} from '../../shared/types/workspace';
import type {PanelAction,PanelRoute,PanelEntry} from '../../shared/types/pluginScript';
import type {PanelSurface,WorkspaceCommand,WorkspaceResult,WorkspaceService} from '../../../sdk';
import {toolRevision} from '../../shared/utils/binlogAnalysis';
import {workspaceService} from '../../shared/utils/panelWorkspace';
import {isWorkspaceService,serviceInfo,toolViews} from '../../shared/types/localTools';
import {FloatingWindow,floatingLayout} from './floatingWindow';
import {requireValid} from '../tools/localToolPackage';
import {panelBounds} from './panelGeometry';
import {PanelEdits} from './panelEdits';
import {PanelAi,pinComputation} from './panelAi';
import {PanelAssets} from './panelAssets';
import {PanelFullscreen} from './panelFullscreen';
import {localizedTool,defaultPluginLocale} from '../../shared/plugins/localization';

const shell='data:text/html;charset=utf-8,'+encodeURIComponent('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"></body></html>');
const expired='面板已关闭或插件已变更，请重新打开';

function preferences(assets:PanelAssets):WebPreferences {
  const isolated=session.fromPartition('panel-'+randomUUID(),{cache:false});
  assets.install(isolated);
  // The per-instance permission handlers are installed before the first navigation.
  isolated.on('will-download',event=>event.preventDefault());
  isolated.webRequest.onBeforeRequest((request,done)=>{
    const resource=['script','stylesheet','image','font'].includes(request.resourceType) &&
      assets.accepts(request.url,request.method);
    done({cancel:!resource && request.url!==shell && request.url!=='about:srcdoc' && request.url!=='about:blank'});
  });
  return {preload:join(__dirname,'panel-preload.cjs'),session:isolated,
    sandbox:true,contextIsolation:true,nodeIntegration:false,nodeIntegrationInSubFrames:false,
    webSecurity:true,webviewTag:false,devTools:false,disableDialogs:true};
}

interface Panel {
  owner:BrowserWindow;
  tool:LocalTool;
  contents:WebContents;
  view?:WebContentsView;
  subscriptions:Map<EventService,EventSubscription>;
  files?:PanelFiles;
  network?:PanelNetwork;
  browser?:PanelBrowser;
  floating?:FloatingWindow;
  entry?:PanelEntry;
  fullscreen:PanelFullscreen;
  refresh():void;
  revokeWorkspace(service:WorkspaceService):void;
  cancelExternal():void;
  close():void;
}

export class PluginPanels {
  readonly events=new PanelEvents();
  readonly ai=new PanelAi();
  private readonly clipboard:PanelClipboard;
  private panels=new Map<string,Panel>();
  private locale=defaultPluginLocale;
  private fontSize=13;
  constructor(private scripts:ScriptHost,private lookup:(id:string)=>LocalTool,
    private theme:AppSettings['theme'],
    private confirmNative:(owner:BrowserWindow,tool:LocalTool)=>Promise<boolean>,
    private storage:Pick<PanelStorage,'request'>,private grants:Pick<ExtensionGrants,'pin'>,
    private windows?:{directory:string;recheck:(tool:LocalTool)=>Promise<{panel?:string;assets:Map<string,Buffer>}>},
    readonly edits=new PanelEdits(()=>undefined)) {
    this.clipboard=new PanelClipboard(grants);
  }

  setEnvironment({theme,pluginLocale=defaultPluginLocale,fontSize}:AppSettings) {
    if(theme===this.theme && pluginLocale===this.locale && fontSize===this.fontSize)return;
    this.locale=pluginLocale;
    this.fontSize=fontSize;
    this.theme=theme;
    for(const panel of this.panels.values())panel.refresh();
  }

  updateFullscreen(id:string){
    for(const panel of this.panels.values()){
      if(panel.tool.id===id)panel.refresh();
    }
  }

  async open(owner:BrowserWindow,tool:LocalTool,html:string,assets:Map<string,Buffer>=new Map()) {
    this.invalidate();
    const key='window/'+tool.id;
    const previous=this.panels.get(key);
    if(previous)return BrowserWindow.fromWebContents(previous.contents)?.focus();
    await this.create(owner,tool,html,key,false,assets);
  }

  private async float(owner:BrowserWindow,tool:LocalTool,command:Extract<WorkspaceCommand,{op:'openFloating'}>,
    current:()=>boolean):Promise<WorkspaceResult>{
    if(!this.windows)return {error:'当前环境不支持浮窗'};
    const {viewId,width,height,context}=command;
    const key='floating/'+identity(tool)+'/'+viewId;
    try{
      const {panel:html,assets}=await this.windows.recheck(tool);
      requireValid(html && current(),expired);
      const previous=this.panels.get(key);
      if(previous?.floating){
        previous.floating.focus();
        return {value:{reused:true}};
      }
      const layout=floatingLayout(this.windows.directory,identity(tool),viewId,width,height);
      const entry={viewId,...(context!==undefined && {context})};
      await this.create(owner,tool,html,key,false,assets,entry,layout);
      return {value:{reused:false}};
    }catch{return {error:'无法打开浮窗，请检查插件状态、调用权限或浮窗位置文件'};}
  }

  async mount(owner:BrowserWindow,tool:LocalTool,html:string,input?:unknown,assets:Map<string,Buffer>=new Map()) {
    let entry:PanelEntry|undefined;
    if(input!==undefined){
      const item=input as PanelEntry;
      requireValid(item && typeof item==='object' && !Array.isArray(item) && !Object.hasOwn(item,'op') &&
        workspaceService({op:'openPanel',...item})==='workspace:tabs' &&
        toolViews(tool.extension,'workbench').some(view=>view.id===item.viewId) &&
        panelServices(tool.extension).includes('workspace:tabs') && this.grants.pin(tool,'workspace:tabs')(),
        '工作台入口无效或授权已撤销');
      entry=item;
    }
    this.invalidate();
    const token=randomUUID();
    await this.create(owner,tool,html,token,true,assets,entry);
    return token;
  }

  private embedded(owner:BrowserWindow,token:string){
    const entry=this.panels.get(token);
    requireValid(entry?.view && entry.owner===owner && !entry.contents.isDestroyed(),expired);
    return entry.view;
  }

  place(owner:BrowserWindow,token:string,bounds:unknown){
    const view=this.embedded(owner,token);
    const rect=panelBounds(bounds,owner.getContentBounds(),owner.webContents.getZoomFactor());
    if(!rect){
      this.panels.get(token)?.cancelExternal();
      if(view.webContents.isFocused())owner.webContents.focus();
      view.setVisible(false);
      return;
    }
    // Only one workbench tab is visible in a desktop window.
    for(const panel of this.panels.values()){
      if(panel.owner===owner && panel.view && panel.view!==view){
        panel.cancelExternal();
        panel.view.setVisible(false);
      }
    }
    this.panels.get(token)!.fullscreen.place(rect);
    if(!view.getVisible()){
      view.setVisible(true);
      view.webContents.send('panels:visible');
    }
  }

  focus(owner:BrowserWindow,token:string){
    const view=this.embedded(owner,token);
    requireValid(view.getVisible(),expired);
    view.webContents.focus();
  }

  release(owner:BrowserWindow,token:string){
    const entry=this.panels.get(token);
    if(entry?.view && entry.owner===owner)entry.close();
  }

  private async create(owner:BrowserWindow,tool:LocalTool,html:string,key:string,embedded:boolean,assets:Map<string,Buffer>,
    entry?:PanelEntry,layout?:ReturnType<typeof floatingLayout>){
    const {id,version,scriptHash}=tool;
    requireValid(tool.extension?.ui && scriptHash && html,'插件不包含自定义面板');
    requireValid(identity(this.lookup(id))===identity(tool),expired);
    const parent=owner.webContents;
    const frame=parent.mainFrame;
    requireValid((tool.assets?.length??0)===assets.size && (tool.assets??[]).every(path=>assets.has(path)),
      '面板资源声明与安装包不匹配');
    const resources=new PanelAssets(assets);
    const webPreferences=preferences(resources);
    const target=embedded?new WebContentsView({webPreferences}):new BrowserWindow({
      icon:windowIcon(),title:'ConnBase · '+tool.name,show:false,webPreferences,
      ...(layout?.options??{parent:owner,width:780,height:600}),
    });
    const view=target instanceof WebContentsView?target:undefined;
    const win=target instanceof BrowserWindow?target:undefined;
    if(view){
      view.setVisible(false);
      owner.contentView.addChildView(view);
    }
    win?.setMenu(null);
    const floating=win && layout?new FloatingWindow(win,layout):undefined;
    const contents=target.webContents;
    const subscriptions=new Map<EventService,EventSubscription>();
    let requestId:string|undefined;
    let requestToken:string|undefined;
    let cancelled=false;
    let closed=false,reported=false;
    const current=()=>!owner.isDestroyed() && !parent.isDestroyed() && parent.mainFrame===frame;
    const services=panelServices(tool.extension);
    const host=win??owner;
    const active=()=>!closed && current() && !contents.isDestroyed() && !host.isDestroyed() &&
      host.isVisible() && (!view || view.getVisible()) && identity(this.lookup(id))===identity(tool);
    const canExpand=()=>!floating && services.includes('panel:fullscreen') && this.grants.pin(tool,'panel:fullscreen')();
    const fullscreen=new PanelFullscreen(host,contents,view,webPreferences.session!,canExpand,active);
    const environment=()=>({locale:this.locale,theme:this.theme,fontSize:this.fontSize,fullscreen:canExpand(),
      ...(assets.size && {assetBase:resources.base,assets:[...assets.keys()]})});
    const files=services.some(isFileService)?new PanelFiles(host,tool,this.grants,active):undefined;
    const network=services.some(isNetworkService)?new PanelNetwork(host,tool,this.grants,active):undefined;
    const browser=services.some(isBrowserService)?new PanelBrowser(host,tool,this.grants,active,()=>this.theme):undefined;
    const cancelExternal=()=>{
      fullscreen.exit();
      network?.cancel();
      browser?.cancel();
    };
    if(network || browser || services.includes('panel:fullscreen')){
      host.on('hide',cancelExternal);
      host.on('minimize',cancelExternal);
    }
    const send=(action:PanelAction)=>{
      if(view && current())parent.send('extensions:panelAction',key,action);
    };
    let display=localizedTool(tool,this.locale);
    const defaultTitle=()=>display.name+' · '+(entry?toolViews(display.extension,'workbench').find(v=>v.id===entry.viewId)!.label:'面板');
    let title=defaultTitle(),customTitle:string|null=null,choosing=false;
    const setTitle=(label:string|null)=>{
      customTitle=label;
      title=label===null?defaultTitle():display.name+' · '+label;
      if(win && !win.isDestroyed()){
        win.setTitle('ConnBase · '+title);
        if(floating && !contents.isDestroyed())contents.send('panels:title',title);
      }else send({title});
    };
    const refresh=()=>{
      if(closed || contents.isDestroyed())return;
      const env=environment();
      if(!env.fullscreen)fullscreen.exit();
      const before=title;
      display=localizedTool(tool,this.locale);
      if(before!==(customTitle===null?defaultTitle():display.name+' · '+customTitle))setTitle(customTitle);
      contents.send('panels:environment',env);
    };
    const surface:PanelSurface={kind:floating?'floating':view?'tab':'window',viewId:null,...entry};
    const focusOwner=()=>{
      if(owner.isMinimized())owner.restore();
      if(!owner.isVisible())owner.show();
      owner.focus();
      parent.focus();
    };
    const route=(message:PanelRoute)=>{
      if(message.op!=='cancelFiles')focusOwner();
      parent.send('extensions:panelRoute',message);
    };
    const live=()=>!closed && current() && !contents.isDestroyed() && identity(this.lookup(id))===identity(tool);
    const workbench=toolViews(tool.extension,'workbench').find(v=>v.id===surface.viewId);
    const conversation=services.includes('ai:conversation') && this.ai.bind(key,{
      toolId:id,name:display.name,viewId:surface.viewId,live,pin:()=>this.grants.pin(tool,'ai:conversation'),
      defaults:workbench?.slot==='workbench'?workbench.recommendations:undefined,
      compute:()=>pinComputation(tool,this.grants),
    },message=>{
      if(!current())return;
      if('draft' in message){fullscreen.exit();focusOwner();}
      parent.send('extensions:panelAi',message);
    });
    const source={toolId:id,revision:toolRevision(tool)};
    const cancelChooser=()=>{
      if(choosing && current())route({...source,op:'cancelFiles',source:key});
      choosing=false;
    };
    const dismiss=()=>{
      send('dismiss');
      close();
    };
    const revokeWorkspace=(service:WorkspaceService)=>{
      if(!services.includes(service))return;
      if(service==='workspace:floating' && floating)return close();
      if(service==='workspace:files')cancelChooser();
      if(service==='connections:edit')this.edits.cancel(key);
      if(service==='ai:conversation' && current())parent.send('extensions:panelAi',{refresh:key});
      if(service==='workspace:tabs'){
        if(view && entry)return dismiss();
        if(customTitle!==null)setTitle(null);
      }
      if(!contents.isDestroyed())contents.send('panels:workspaceRevoked',service);
    };
    const close=()=>{
      if(closed)return;
      closed=true;
      this.ai.detach(key);
      cancelChooser();
      this.edits.cancel(key);
      floating?.dispose();
      fullscreen.dispose();
      resources.dispose(webPreferences.session!);
      this.panels.delete(key);
      for(const sub of subscriptions.values())sub.close();
      subscriptions.clear();
      void files?.close().catch(()=>reportPluginFailure('panel_failed',tool));
      if(network || browser || services.includes('panel:fullscreen')){
        host.off('hide',cancelExternal);
        host.off('minimize',cancelExternal);
        network?.close();
        browser?.close();
      }
      this.events.plugin('stopped');
      owner.off('closed',close);
      parent.off('did-start-navigation',navigate);
      parent.off('render-process-gone',close);
      if(requestId && !cancelled)this.scripts.cancel(requestId);
      if(view && !owner.isDestroyed())owner.contentView.removeChildView(view);
      if(win && !win.isDestroyed())win.destroy();
      if(view && !contents.isDestroyed())contents.close({waitForBeforeUnload:false});
      send('closed');
    };
    const navigate=(event:Electron.WebContentsDidStartNavigationEventParams)=>{
      if(event.isMainFrame && !event.isSameDocument)close();
    };
    this.panels.set(key,{tool,owner,contents,view,entry,fullscreen,refresh,floating,revokeWorkspace,close,subscriptions,files,network,browser,cancelExternal});
    owner.once('closed',close);
    parent.on('did-start-navigation',navigate);
    parent.once('render-process-gone',close);
    contents.once('destroyed',close);
    contents.setWindowOpenHandler(()=>({action:'deny'}));
    contents.on('will-frame-navigate',event=>{
      if(event.isMainFrame || event.url!=='about:srcdoc')event.preventDefault();
    });
    contents.on('page-title-updated',event=>event.preventDefault());
    if(view)contents.on('before-input-event',(event,input)=>{
      if(fullscreen.visible || input.type!=='keyDown' || input.isComposing || !view.getVisible() || !current())return;
      const palette=(input.control || input.meta) && input.key.toLowerCase()==='k';
      const agent=(input.control || input.meta) && input.key.toLowerCase()==='l';
      if(!palette && !agent && input.key!=='Escape')return;
      event.preventDefault();
      parent.focus();
      send(palette?'palette':agent?'agent':'return');
    });
    const fault=(code:'panel_failed'|'panel_crashed')=>{
      if(reported || closed || owner.isDestroyed())return;
      reported=true;
      this.events.plugin('activate_failed');
      reportPluginFailure(code,tool);
    };
    contents.once('preload-error',()=>{fault('panel_failed');close();});
    contents.on('render-process-gone',(_event,details)=>{
      if(details.reason!=='clean-exit' && details.reason!=='killed')fault('panel_crashed');
      close();
    });
    contents.ipc.on('panels:failed',event=>{
      if(!closed && event.sender===contents && event.senderFrame===contents.mainFrame)fault('panel_failed');
    });
    const check=(event:IpcMainInvokeEvent)=>{
      requireValid(!closed && current() && event.sender===contents && event.senderFrame===contents.mainFrame &&
        identity(this.lookup(id))===identity(tool),expired);
    };
    const workspace=services.some(isWorkspaceService);
    contents.ipc.handle('panels:load',event=>{
      check(event);
      return {html,environment:environment(),services,...(workspace && {surface,title})};
    });
    if(assets.size)contents.ipc.handle('panels:asset',(event,path:unknown)=>{
      check(event);
      requireValid(active(),'请先切换到插件面板');
      return resources.read(path);
    });
    if(workspace){
      contents.ipc.handle('panels:workspace',(event,command:WorkspaceCommand):WorkspaceResult|Promise<WorkspaceResult>=>{
        check(event);
        const service=workspaceService(command);
        requireValid(service && services.includes(service),'工作台操作无效或未声明');
        requireValid(active() && (command.op==='getTitle' || command.op==='setTitle' || command.op==='endDrag' ||
          command.op==='setRecommendations' || command.op==='clearRecommendations' ||
          (host.isFocused() && contents.isFocused())),'请先切换到插件面板');
        const granted=this.grants.pin(tool,service);
        if(!granted())return {error:'请先在调用权限中授权'+serviceInfo(service).label};
        if('viewId' in command && command.viewId &&
          !toolViews(tool.extension,'workbench').some(v=>v.id===command.viewId))return {error:'未声明此工作台入口'};
        switch(command.op){
          case 'openConversation':case 'setRecommendations':case 'clearRecommendations':
            if(!conversation)return {error:'未声明 AI 会话'};
            if(command.op==='openConversation' && command.mode==='agent' && !pinComputation(tool,this.grants))
              return {error:'请单独授权本插件的 AI 计算工具'};
            return conversation(command);
          case 'getTitle':return {value:title};
          case 'setTitle':setTitle(command.title);break;
          case 'close':dismiss();break;
          case 'openPanel':case 'openWorkbench':
            route({...source,...command});
            break;
          case 'getEditFields':case 'openEdit':
            return this.edits.request({
              key,
              live:()=>{
                try{return live() && granted();}
                catch{return false;}
              },
              send:message=>{
                if(!current())throw Error(expired);
                if(message.op!=='cancelEdit'){fullscreen.exit();focusOwner();}
                parent.send('extensions:panelEdit',{...source,...message});
              },
            },command);
          case 'openFiles':
            choosing=true;
            route({...source,op:'openFiles',source:key});
            break;
          case 'openFloating':
            return this.float(owner,tool,command,()=>granted() && active() && host.isFocused() && contents.isFocused());
          case 'closeFloating':{
            // An untargeted request from inside a widget can close only that widget.
            const target=command.viewId??(floating?entry?.viewId:undefined);
            for(const panel of this.panels.values()){
              if(panel.owner===owner && panel.floating && identity(panel.tool)===identity(tool) &&
                (!target || panel.entry?.viewId===target))panel.close();
            }
            break;
          }
          default:
            if(!floating)return {error:'只能在当前浮窗中调整位置和大小'};
            if(command.op==='beginDrag')floating.begin();
            if(command.op==='endDrag')floating.end(command.snap??true);
            if(command.op==='setSize')floating.resize(command.width,command.height);
        }
        return {value:null};
      });
    }
    if(services.some(isEventService)){
      contents.ipc.handle('panels:observe',(event,service:unknown,enabled:unknown)=>{
        check(event);
        requireValid(isEventService(service) && services.includes(service) && typeof enabled==='boolean','无效的事件订阅');
        const prior=subscriptions.get(service);
        if(!enabled){
          prior?.close();
          subscriptions.delete(service);
          return {subscription:null};
        }
        requireValid(view?view.getVisible():win?.isVisible(),'请先切换到插件面板');
        const granted=this.grants.pin(tool,service);
        if(!granted())return {error:'请先在调用权限中授权此类事件'};
        if(prior)return {subscription:prior.token};
        const subscription=this.events.subscribe(service,
          ()=>!closed && current() && !contents.isDestroyed() && granted() && identity(this.lookup(id))===identity(tool),
          batch=>contents.send('panels:events',batch));
        subscriptions.set(service,subscription);
        return {subscription:subscription.token};
      });
      contents.ipc.on('panels:ack',(event,token:unknown,batch:unknown)=>{
        if(closed || event.sender!==contents || event.senderFrame!==contents.mainFrame || typeof batch!=='string')return;
        for(const sub of subscriptions.values())if(sub.token===token)sub.ack(batch);
      });
    }
    if(browser){
      contents.ipc.handle('panels:openUrl',(event,url:unknown)=>{
        check(event);
        const target=browserTarget(url);
        requireValid(target && services.includes(target.service),'网址无效或未声明此浏览器来源');
        requireValid(active() && host.isFocused() && contents.isFocused(),'请先切换到插件面板');
        return browser.open(target.url);
      });
    }
    if(network){
      contents.ipc.handle('panels:network',(event,id:unknown,input:unknown)=>{
        check(event);
        const target=networkTarget(input);
        requireValid(validNetworkId(id) && target && services.includes(target.service),'网络请求无效或未声明该 HTTPS 来源');
        requireValid(active() && host.isFocused() && contents.isFocused(),'请先切换到插件面板');
        return network.request(id,target.command);
      });
      contents.ipc.on('panels:networkCancel',(event,id:unknown)=>{
        if(!closed && event.sender===contents && event.senderFrame===contents.mainFrame && validNetworkId(id))
          network.cancel(id);
      });
    }
    if(files){
      contents.ipc.handle('panels:files',(event,command:unknown)=>{
        check(event);
        requireValid(isFileCommand(command),'文件操作参数无效');
        if(command.op==='pick' || command.op==='beginSave')
          requireValid(active() && host.isFocused() && contents.isFocused(),'请先切换到插件面板');
        return files.request(command);
      });
      if(services.includes('files:read'))contents.ipc.handle('panels:drop',(event,paths:unknown,truncated:unknown)=>{
        check(event);
        requireValid(active() && Array.isArray(paths) && paths.length<=2000 &&
          paths.every(p=>typeof p==='string' && p.length>0 && p.length<=32768) &&
          typeof truncated==='boolean','无效的拖入文件');
        return files.drop(paths,truncated);
      });
    }
    if(services.some(isClipboardService)){
      contents.ipc.handle('panels:clipboard',(event,data:unknown)=>{
        check(event);
        requireValid(isClipboardCommand(data) &&
          services.includes(data.op==='readText'?'clipboard:read':'clipboard:write'),'未声明该剪贴板操作或参数无效');
        requireValid(active() && host.isFocused() && contents.isFocused(),'请先切换到插件面板');
        return this.clipboard.request(host,tool,data,active);
      });
    }
    if(services.includes('storage:local')){
      contents.ipc.handle('panels:storage',(event,data:unknown)=>{
        check(event);
        requireValid(view?view.getVisible():win?.isVisible(),'请先切换到插件面板');
        try{return {value:this.storage.request(tool,data)};}
        catch(error){return {error:storageFailure(error)};}
      });
    }
    contents.ipc.handle('panels:cancelRun',(event,token:unknown)=>{
      check(event);
      if(!requestId || token!==requestToken || cancelled)return;
      cancelled=true;
      this.scripts.cancel(requestId);
    });
    contents.ipc.handle('panels:run',async(event,text:unknown,token:unknown)=>{
      check(event);
      requireValid(!view || view.getVisible(),'请先切换到插件面板');
      requireValid(!requestId && typeof text==='string' && typeof token==='string' &&
        /^[a-zA-Z0-9_-]{1,80}$/.test(token),'任务忙或输入无效');
      requestToken=token;
      cancelled=false;
      requestId=randomUUID();
      try{
        if(tool.extension!.runtime.type==='stdio'){
          requireValid(await this.confirmNative(win??owner,tool),'已取消本机调用');
          check(event);
          requireValid(!view || view.getVisible(),expired);
        }
        requireValid(!cancelled,'运行已取消');
        const {result}=await this.scripts.run({id,version,scriptHash,text,requestId},undefined,undefined,percent=>{
          if(!cancelled && !closed && requestToken===token && !contents.isDestroyed())
            contents.send('panels:progress',token,percent);
        });
        check(event);
        requireValid(!cancelled,'运行已取消');
        return result;
      }finally{requestId=undefined;requestToken=undefined;}
    });
    try{
      await contents.loadURL(shell);
      requireValid(!closed && current(),expired);
      if(win){win.setTitle('ConnBase · '+title);win.show();contents.send('panels:visible');}
      this.events.plugin('activated');
    }catch(error){fault('panel_failed');close();throw error;}
  }

  revokeWorkspace(id:string,service:WorkspaceService){
    for(const panel of this.panels.values())if(panel.tool.id===id)panel.revokeWorkspace(service);
  }

  revokeBrowser(id:string,service:BrowserService){
    for(const {tool,browser,contents} of this.panels.values()){
      if(!browser || tool.id!==id || !panelServices(tool.extension).includes(service))continue;
      browser.revoke(service);
      if(!contents.isDestroyed())contents.send('panels:browserRevoked',service);
    }
  }

  revokeNetwork(id:string,service:NetworkService){
    for(const {tool,network,contents} of this.panels.values()){
      if(!network || tool.id!==id || !panelServices(tool.extension).includes(service))continue;
      network.revoke(service);
      if(!contents.isDestroyed())contents.send('panels:networkRevoked',service);
    }
  }

  async revokeFiles(id:string,service:FileService){
    await Promise.all([...this.panels.values()].map(async({tool,files,contents})=>{
      if(!files || tool.id!==id || !panelServices(tool.extension).includes(service))return;
      const cleanup=files.revoke(service);
      if(!contents.isDestroyed())contents.send('panels:filesRevoked',service);
      await cleanup;
    }));
  }

  revokeEvent(id:string,service:EventService){
    for(const {tool,contents,subscriptions} of this.panels.values()){
      if(tool.id!==id)continue;
      const sub=subscriptions.get(service);
      if(!sub)continue;
      sub.close();
      subscriptions.delete(service);
      if(!contents.isDestroyed())contents.send('panels:events',{type:'connbase.revoked',service,subscription:sub.token});
    }
  }

  closeTool(id:string){
    for(const panel of this.panels.values())if(panel.tool.id===id)panel.close();
  }

  closeAll(){
    for(const panel of this.panels.values())panel.close();
  }

  invalidate(){
    for(const {tool,close} of this.panels.values()){
      try{if(identity(this.lookup(tool.id))===identity(tool))continue;}catch{ /* revoked */ }
      close();
    }
  }
}
