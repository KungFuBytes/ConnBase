import {isDeepStrictEqual} from 'node:util';
import type {ConnectionConfig,DriverActionRequest,DriverActionResponse} from '../../shared/types/connection';
import {requireDriverValues} from '../../shared/utils/driverFields';
import {isProduction} from '../../shared/utils/production';
import type {ConnectionRegistry} from '../drivers/registry';
import {formActionFor} from '../drivers/formActions';
import type {WorkspaceAccess} from '../security/access';
import type {AppStore} from '../storage/appStore';
import {isConnection} from '../storage/exportConnection';

/** Keep the cancellation slot live while production consent is pending, before decryption. */
export function registerDriverActionHandlers(access:WorkspaceAccess,registry:ConnectionRegistry,store:AppStore) {
  const pending=new Map<number,{id:string;controller:AbortController}>();
  access.handle('conn:cancelFormAction',(event,id:string)=>{
    const job=pending.get(event.sender.id);
    if(job && job.id===id)job.controller.abort();
  });
  access.handle('conn:formAction',async(event,config:ConnectionConfig,request:DriverActionRequest):Promise<DriverActionResponse>=>{
    const {sender}=event;
    const owner=sender.id,epoch=access.epoch;
    const controller=new AbortController();
    const stop=()=>controller.abort();
    const invalid={success:false,message:'连接或操作已变化，请重新打开连接。'};
    if(pending.has(owner) && !pending.get(owner)!.controller.signal.aborted)
      return {success:false,message:'请等待当前连接器操作完成。'};
    try {
      if(!isConnection(config))return invalid;
      const plugin=registry.plugins.connector(config);
      const action=formActionFor(plugin,request);
      const prior=store.getConnectionById(config.id);
      if((prior?'edit':'create')!==request.mode || (prior && config.updatedAt!==prior.updatedAt))return invalid;
      const fields=registry.plugins.formFields(config);
      requireDriverValues(fields,config,action.requiresValidForm===false);
      const revision=prior?store.connectionRevision(config.id):undefined;
      const jump=config.ssh.sharedFrom;
      const jumpRevision=jump?store.connectionRevision(jump):undefined;
      const check=()=>{
        controller.signal.throwIfAborted();
        access.requireOwner(event);
        access.requireOpen(epoch);
        if(!isDeepStrictEqual(registry.plugins.connector(config),plugin) ||
          (prior?store.connectionRevision(config.id)!==revision:!!store.getConnectionById(config.id)) ||
          (jump && store.connectionRevision(jump)!==jumpRevision))throw Error('连接目标已变化。');
      };
      pending.set(owner,{id:request.requestId,controller});
      sender.once('destroyed',stop);
      sender.once('did-start-navigation',stop);
      await access.confirm(config,isProduction(config)||isProduction(prior),false,
        {label:action.label,driver:plugin.name,danger:action.variant==='danger'});
      check();
      const resolved=store.resolveConnection(config);
      const result=await registry.runFormAction(resolved,request,controller.signal,check);
      check();
      return result;
    }catch {
      return {success:false,message:'连接器操作已取消或参数已变化，请核对连接。'};
    }finally{
      sender.removeListener('destroyed',stop);
      sender.removeListener('did-start-navigation',stop);
      if(pending.get(owner)?.controller===controller)pending.delete(owner);
    }
  });
}
