import {randomUUID} from 'node:crypto';
import {dialog,type IpcMainInvokeEvent} from 'electron';
import type {FileViewCommand,FileViewScope,FileViewAccess} from '../../shared/utils/virtualFiles';
import {visibleText} from '../../shared/utils/virtualFiles';
import {isProduction} from '../../shared/utils/production';
import {VirtualBrowser,verifyProviders} from '../drivers/virtualBrowser';
import {requireFile,shape} from '../drivers/virtualResults';
import type {ConnectionRegistry} from '../drivers/registry';
import type {WorkspaceAccess} from '../security/access';
import type {AppStore} from '../storage/appStore';

const expired='文件访问已结束，请重新授权。';
interface OpenView {
  requestId:string;
  sender:Electron.WebContents;
  connectionId?:string;
  browser?:VirtualBrowser;
  stop():void;
}

function connectedFiles(registry:ConnectionRegistry,store:AppStore,scope:Extract<FileViewScope,{connectionId:string}>){
  const {connectionId,connectedAt,providerId}=scope;
  const live=registry.getSession(connectionId);
  const {driver,config,adapter}=live;
  const definition=driver?.profile.filesystems?.find(f=>f.id===providerId && f.scope==='connection');
  const provider=adapter.filesystems?.[providerId];
  requireFile(driver && definition && provider && live.state.connectedAt===connectedAt,expired);
  const revision=store.connectionRevision(connectionId);
  return {
    driver,definition,config,
    check(){
      requireFile(registry.getSession(connectionId)===live &&
        store.getConnectionById(connectionId)?.updatedAt===config.updatedAt &&
        store.connectionRevision(connectionId)===revision && adapter.filesystems?.[providerId]===provider);
    },
    activate:async()=>({provider}),
  };
}

export function registerVirtualFiles(access:WorkspaceAccess,registry:ConnectionRegistry,store:AppStore){
  const views=new Map<string,OpenView>();
  registry.subscribeSessionClosed(id=>{
    for(const view of views.values())if(view.connectionId===id)view.stop();
  });

  access.handle('virtual:close',({sender},requestId:string)=>{
    for(const view of views.values())if(view.requestId===requestId && sender===view.sender)view.stop();
  });

  access.handle('virtual:cancel',({sender},token:string,requestId:string)=>{
    const view=views.get(token);
    requireFile(view?.browser && view.sender===sender,expired);
    view.browser.cancel(requestId);
  });

  access.handle('virtual:command',async(event,token:string,command:FileViewCommand)=>{
    const view=views.get(token);
    requireFile(view?.browser && view.sender===event.sender,expired);
    return view.browser.command(command);
  });

  access.handle('virtual:open',async(event:IpcMainInvokeEvent,scope:FileViewScope):Promise<FileViewAccess|null>=>{
    const invalid='文件访问参数无效。';
    requireFile(scope && typeof scope==='object' && visibleText(scope.providerId,64) &&
      visibleText(scope.requestId,80) && /^[a-zA-Z0-9_-]+$/.test(scope.requestId),invalid);
    const {providerId,requestId}=scope;
    const {sender}=event,epoch=access.epoch,owner=access.window();
    requireFile(owner && views.size<32 && ![...views.values()].some(v=>v.requestId===requestId),'请先关闭其他文件请求。');
    const independent='pluginId' in scope;
    requireFile(independent?
      shape(scope,'pluginId revision providerId requestId') && visibleText(scope.pluginId,100) && visibleText(scope.revision,4096):
      shape(scope,'connectionId connectedAt providerId requestId') && visibleText(scope.connectionId,128) && visibleText(scope.connectedAt,64),invalid);
    const source=independent
      ?registry.plugins.independentFiles(scope.pluginId,scope.revision,providerId)
      :connectedFiles(registry,store,scope);
    const connectionId=independent?undefined:scope.connectionId;
    const {driver,definition}=source;
    const config='config' in source?source.config:undefined;
    const token=randomUUID(),controller=new AbortController();
    const readOnly=!!config?.readOnly || definition.capabilities.every(cap=>cap==='read'||cap==='download');
    const workspace=access.session;
    let unsubscribe:(()=>void)|undefined;
    const stop=()=>{
      if(!views.delete(token))return;
      workspace.removeEventListener('abort',stop);
      sender.removeListener('destroyed',stop);
      sender.removeListener('did-start-navigation',stop);
      controller.abort();
      unsubscribe?.();
      view.browser?.close();
    };
    const check=()=>{
      try{
        access.requireOwner(event);
        access.requireOpen(epoch);
        requireFile(!workspace.aborted && !controller.signal.aborted);
        source.check();
      }catch{stop();throw Error(expired);}
    };
    const production=config && isProduction(config);
    const prompt=async(change?:string,signal?:AbortSignal)=>{
      check();
      const action=change?'确认操作':'允许浏览';
      const context=(production?'生产环境 · ':'')+(config?.name??'独立文件服务')+' · '+definition.label+'\n'+driver.name+' · '+driver.id+' v'+driver.version;
      const {response}=await dialog.showMessageBox(owner,{
        title:'ConnBase · 文件服务',message:change?'确认修改远端文件？':'允许此标签页浏览文件？',
        detail:context+'\n\n'+(change??(definition.rootUri+'\n'+(independent?'仅在当前标签页内有效，不使用已保存的连接。':'仅在本次连接和当前标签页内有效。')+
          (readOnly?'此处为只读。':'每次修改都需要另外确认。'))),
        type:change||production?'warning':'question',buttons:['取消',action],defaultId:0,cancelId:0,noLink:true,
        signal:signal??controller.signal,
      });
      check();
      return response===1;
    };
    const view:OpenView={sender,connectionId,requestId,stop};
    views.set(token,view);
    if(independent)unsubscribe=registry.plugins.subscribeFileRevocation(id=>{if(id===scope.pluginId)stop();});
    workspace.addEventListener('abort',stop,{once:true});
    sender.once('destroyed',stop);
    sender.once('did-start-navigation',stop);
    try{
      if(!await prompt())return null;
      check();
      const {provider}=await source.activate(controller.signal);
      check();
      if(independent){
        try{verifyProviders([definition],{[providerId]:provider});}
        catch{throw Error('文件服务的实际功能与签名清单不一致。');}
      }
      view.browser=new VirtualBrowser(connectionId,definition,provider,readOnly,check,prompt,{
        async open(){
          check();
          const selection=await dialog.showOpenDialog(owner,{title:'选择上传文件',properties:['openFile','dontAddToRecent']});
          return !selection.canceled&&selection.filePaths.length===1?selection.filePaths[0]:undefined;
        },
        async save(defaultPath){
          check();
          const selection=await dialog.showSaveDialog(owner,{title:'下载文件',defaultPath,
            properties:['showOverwriteConfirmation','dontAddToRecent']});
          return selection.canceled?undefined:selection.filePath;
        },
        progress(data){
          check();
          sender.send('virtual:progress',token,data);
        },
      });
      return {token,definition,readOnly};
    }finally{if(!view.browser)stop();}
  });
}
