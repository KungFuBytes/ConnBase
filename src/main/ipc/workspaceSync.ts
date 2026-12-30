import {app,dialog,powerMonitor} from 'electron';
import type {SyncRequest,WebDavDestination,SnippetRef,S3Destination} from '../../shared/types/sync';
import type {WorkspaceAccess} from '../security/access';
import type {AppStore} from '../storage/appStore';
import {SyncService} from '../sync/service';

export function registerWorkspaceSync(store:AppStore,access:WorkspaceAccess,onSettings:()=>void){
  const {handle}=access;
  const sync=new SyncService(store,async send=>{
    const owner=access.window();
    if(!owner || owner.isDestroyed())throw Error('当前窗口不可用。');
    const filters=[{name:'ConnBase 加密快照',extensions:['cbsync']}];
    if(send){
      const defaultPath='ConnBase-'+new Date().toISOString().slice(0,19).replaceAll(':','-')+'.cbsync';
      const result=await dialog.showSaveDialog(owner,{title:'另存加密快照',filters,defaultPath});
      return result.canceled?null:result.filePath??null;
    }
    const result=await dialog.showOpenDialog(owner,{title:'读取加密快照',properties:['openFile'],filters});
    return result.canceled?null:result.filePaths[0]??null;
  },undefined,undefined,undefined,async review=>{
    const owner=access.window();
    if(!owner||owner.isDestroyed()||!access.ready)return false;
    const send=review.direction==='send';
    const count=review.logins.length;
    const pins=send?0:review.pins.length;
    const items=[count&&count+' 项登录凭据',review.panelCount&&review.panelCount+' 项面板设置'].filter(Boolean).join('和');
    const message=send?'将 '+items+'写入加密快照？':
      [items&&'恢复 '+items,pins&&'信任已核对的 '+pins+' 项 SSH 主机指纹'].filter(Boolean).join('，')+'？';
    const detail=[
      (send?'保存到 ':'读取自 ')+review.location,
      send?'知道同步口令并持有快照的人可以读取这些内容。':'只恢复自己信任的快照。已有连接及其凭据将保留。',
      review.panelCount&&(send?'面板设置值可能含敏感信息。':'已选设置会写入相应插件，替换预览中列出的同名设置。'),
      review.tunnelCount>0&&('含 '+review.tunnelCount+' 项 HTTP 隧道令牌。请核对预览中的隧道服务地址。'),
      review.serviceCount>0&&(send?'含 '+review.serviceCount+' 项同步服务凭据。持有者可能读写其他文件或片段。':'含 '+review.serviceCount+' 项同步服务凭据。请确认信任预览中列出的服务。不会自动联网。'),
      review.recurring&&'按此次范围定时上传，包含已选设置的新值。登录凭据变更后暂停。',
      pins&&'请先通过可信渠道逐项核对预览中的 SSH 指纹。',
    ].filter(Boolean).join('\n');
    const choice=await dialog.showMessageBox(owner,{type:'warning',title:'确认工作台同步',message,detail,
      buttons:['取消',send?'确认加密保存':'已核对，确认恢复'],defaultId:0,cancelId:0,noLink:true});
    return choice.response===1;
  });

  const changed=()=>{
    const owner=access.window();
    if(access.ready && owner && !owner.isDestroyed() && !owner.webContents.isDestroyed())
      owner.webContents.send('workspace:syncChanged');
  };
  let sleeping=false,screenLocked=false;
  const check=async(id?:string)=>{
    if(sleeping || screenLocked)return 'deferred';
    const result=sync.scheduled(access.session,id);
    if(sync.status()?.running)changed();
    try{return await result;}
    finally{changed();}
  };
  // Reuse the active workspace session on each tick. The lock aborts it, and
  // unlock may load a different plan. No endpoint or credential lives in this timer.
  const timer=setInterval(()=>{
    if(!access.ready || sleeping || screenLocked || !access.window() || access.window()?.isDestroyed())return;
    const job=sync.status();
    if(job && !job.paused && !job.running && job.nextCheck<=Date.now())void check().catch(()=>{});
  },5000);
  timer.unref();
  powerMonitor.on('suspend',()=>{sleeping=true;sync.shutdown();});
  powerMonitor.on('resume',()=>{sleeping=false;});
  powerMonitor.on('lock-screen',()=>{screenLocked=true;sync.shutdown();});
  powerMonitor.on('unlock-screen',()=>{screenLocked=false;});
  app.on('before-quit',()=>{clearInterval(timer);sync.shutdown();});

  handle('workspace:syncStatus',()=>sync.status());
  handle('workspace:syncDavProfiles',()=>store.davProfiles());
  handle('workspace:syncSaveDav',(_e,d:WebDavDestination)=>sync.saveDav(d));
  handle('workspace:syncForgetDav',(_e,id:string)=>{sync.forgetDav(id);changed();});
  handle('workspace:syncS3Profiles',()=>store.s3Profiles());
  handle('workspace:syncTestS3',(_e,d:S3Destination,save:boolean)=>sync.testS3(d,save,access.session));
  handle('workspace:syncForgetS3',(_e,id:string)=>{sync.forgetS3(id);changed();});
  handle('workspace:syncProfiles',()=>store.snippetProfiles());
  handle('workspace:syncForget',(_event,ref:SnippetRef)=>sync.forgetSnippet(ref));
  handle('workspace:syncCheck',(_event,id:string)=>{
    if(typeof id!=='string'||!id)throw Error('请选择定时任务。');
    return check(id);
  });
  handle('workspace:syncRemove',(_event,id:string)=>{
    sync.removeSchedule(id);
    changed();
  });
  handle('workspace:syncCatalog',()=>store.syncCatalog());
  handle('workspace:syncPreview',(_e,req:SyncRequest,reviewId?:string)=>sync.preview(req,access.session,reviewId));
  handle('workspace:syncCancel',()=>sync.cancel());
  handle('workspace:syncApply',async (_e,req:SyncRequest,id:string)=>{
    const result=await sync.apply(req,id,access.session);
    changed();
    if(req.direction==='receive' && req.scope.settings.length)onSettings();
    return result;
  });
}
