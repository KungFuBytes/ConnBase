import {ipcRenderer} from 'electron';
import type {NetworkService,PanelService} from '../../../sdk';
import {isNetworkService} from '../../shared/types/localTools';
import {networkTarget,validNetworkId} from '../../shared/utils/panelNetwork';

export function installPanelNetwork(frame:HTMLIFrameElement,services:PanelService[]){
  if(!services.some(isNetworkService))return;
  let pending:string|undefined;
  const send=(message:object)=>frame.contentWindow?.postMessage(message,'*');
  ipcRenderer.on('panels:networkRevoked',(_event,service:NetworkService)=>send({type:'connbase.networkRevoked',service}));
  window.addEventListener('message',async event=>{
    if(event.source!==frame.contentWindow || event.origin!=='null')return;
    const msg=event.data;
    if(!validNetworkId(msg?.id))return;
    const id=msg.id;
    if(msg.type==='connbase.networkCancel'){
      if(pending===id && Object.keys(msg).length===2)ipcRenderer.send('panels:networkCancel',id);
      return;
    }
    if(msg.type!=='connbase.network')return;
    const respond=(result:object)=>send({type:'connbase.networkResult',id,...result});
    if(pending){
      if(pending!==id)respond({error:'请先完成或取消当前网络请求'});
      return;
    }
    const {id:_id,type:_type,...input}=msg;
    const target=networkTarget(input);
    if(!target || !services.includes(target.service))return respond({error:'网络请求无效或未声明该 HTTPS 来源'});
    if(document.activeElement!==frame || !document.hasFocus() || !navigator.userActivation.isActive)
      return respond({error:'请在面板内点击发起请求'});
    pending=id;
    try{respond(await ipcRenderer.invoke('panels:network',id,target.command));}
    catch{respond({error:'网络请求未完成，请检查面板状态'});}
    finally{pending=undefined;}
  });
}
