import {dialog,type BrowserWindow} from 'electron';
import type {NetworkService,PanelNetworkResult} from '../../../sdk';
import {networkTarget,validNetworkId} from '../../shared/utils/panelNetwork';
import {panelServices,type LocalTool} from '../../shared/types/localTools';
import type {ExtensionGrants} from './extensionGrants';
import {networkFailure,sendPanelRequest} from './panelHttps';

const revoked='网络请求已取消、面板不可见或授权已变更';

export class PanelNetwork {
  private pending?:{id:string;service:NetworkService;controller:AbortController};
  private closed=false;

  constructor(private owner:BrowserWindow,private tool:LocalTool,private grants:Pick<ExtensionGrants,'pin'>,
    private active:()=>boolean){}

  async request(id:unknown,input:unknown):Promise<PanelNetworkResult>{
    const target=networkTarget(input);
    if(!validNetworkId(id) || !target || !panelServices(this.tool.extension).includes(target.service))
      return {error:'网络请求无效或未声明该 HTTPS 来源'};
    if(this.pending)return {error:'请先完成或取消当前网络请求'};
    const {command,service}=target;
    const controller=new AbortController();
    const {signal}=controller;
    this.pending={id,service,controller};
    let timer:NodeJS.Timeout|undefined;
    let timedOut=false;
    try{
      if(this.closed || !this.active())return {error:revoked};
      const allowed=this.grants.pin(this.tool,service);
      if(!allowed())return {error:'请在「调用权限」中授权访问 '+service.slice(8)};
      const valid=()=>!signal.aborted && !this.closed && this.active() && allowed();
      const payload=command.method==='POST'?'\n发送文本（'+Buffer.byteLength(command.body)+' 字节）\n'+JSON.stringify(command.body):'';
      const decision=await dialog.showMessageBox(this.owner,{
        type:'question',title:'ConnBase · 网络访问',message:'允许本次请求访问 '+service.slice(8)+'？',
        detail:this.tool.name+' · '+this.tool.id+' v'+this.tool.version+'\n'+command.method+' '+command.url+payload+
          '\n网址和发送内容会交给该站点。请核对是否包含敏感信息。',
        buttons:['取消','允许本次请求'],defaultId:0,cancelId:0,noLink:true
      });
      if(!valid())return {error:revoked};
      if(decision.response!==1)return {value:null};
      timer=setTimeout(()=>{timedOut=true;controller.abort();},15_000);
      const value=await sendPanelRequest(command,signal);
      if(!valid())return {error:timedOut?'请求超时':revoked};
      return {value};
    }catch(error){
      return {error:timedOut?'请求超时':signal.aborted?revoked:networkFailure(error)};
    }finally{
      clearTimeout(timer);
      this.pending=undefined;
    }
  }

  cancel(id?:string){
    if(id===undefined || this.pending?.id===id)this.pending?.controller.abort();
  }

  revoke(service:NetworkService){
    if(this.pending?.service===service)this.cancel();
  }

  close(){
    this.closed=true;
    this.cancel();
  }
}
