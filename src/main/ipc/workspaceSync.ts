import {app,dialog,powerMonitor} from 'electron';
import type {SyncRequest,SnippetRef,S3Destination} from '../../shared/types/sync';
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
