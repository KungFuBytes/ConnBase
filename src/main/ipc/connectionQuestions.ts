import {randomUUID} from 'node:crypto';
import type {IpcMainInvokeEvent} from 'electron';
import type {DesktopInput} from '../drivers/driverInput';
import type {WorkspaceAccess} from '../security/access';

interface Pending {
  id:string;
  sender:IpcMainInvokeEvent['sender'];
  frame:IpcMainInvokeEvent['senderFrame'];
  finish(value:string|null):boolean;
}

/** Only the document that began the connection can answer its current question. */
export function registerConnectionQuestions(access:WorkspaceAccess) {
  let pending:Pending|undefined;
  access.handle('conn:answer',(event,id:string,value:string|null)=>{
    if(!pending || pending.id!==id || pending.sender!==event.sender || pending.frame!==event.senderFrame)return false;
    return pending.finish(value);
  });
  return (event:IpcMainInvokeEvent):DesktopInput=>{
    const {sender,senderFrame:frame}=event;
    const epoch=access.epoch;
    const check=()=>{
      access.requireOpen(epoch);
      access.requireOwner(event);
      if(sender.isDestroyed() || event.senderFrame!==frame)throw Error('验证窗口已关闭。');
    };
    return async(question,signal)=>{
      check();
      signal.throwIfAborted();
      if(pending)throw Error('当前已有连接正在等待验证。');
      return new Promise<string|null>((resolve,reject)=>{
        const id=randomUUID();
        const stop=()=>finish(null);
        const finish=(value:string|null)=>{
          if(pending?.id!==id)return false;
          pending=undefined;
          signal.removeEventListener('abort',stop);
          sender.removeListener('destroyed',stop);
          sender.removeListener('did-start-navigation',stop);
          try{
            check();
            sender.send('conn:questionClosed',id);
            if(signal.aborted || (value!==null && typeof value!=='string')){resolve(null);return false;}
            resolve(value);
            return true;
          }catch {resolve(null);return false;}
        };
        pending={id,sender,frame,finish};
        signal.addEventListener('abort',stop,{once:true});
        sender.once('destroyed',stop);
        sender.once('did-start-navigation',stop);
        try {sender.send('conn:question',{...question,id});}
        catch {reject(Error('无法显示连接验证。'));stop();}
      });
    };
  };
}
