import {shell,type BrowserWindow} from 'electron';
import type {BrowserService,PanelOpenUrlResult} from '../../../sdk';
import {browserTarget} from '../../shared/utils/panelBrowser';
import {panelServices,type LocalTool} from '../../shared/types/localTools';
import type {AppSettings} from '../../shared/types/workspace';
import type {ExtensionGrants} from './extensionGrants';
import {confirmBrowserLink} from './linkConsent';

export class PanelBrowser {
  private pending?:{service:BrowserService;controller:AbortController};
  private closed=false;

  constructor(private owner:BrowserWindow,private tool:LocalTool,private grants:Pick<ExtensionGrants,'pin'>,
    private active:()=>boolean,private theme:()=>AppSettings['theme']){}

  async open(value:unknown):Promise<PanelOpenUrlResult>{
    const target=browserTarget(value);
    if(!target || !panelServices(this.tool.extension).includes(target.service))
      return {error:'网址无效或未声明此浏览器来源'};
    if(!process.versions.electron && process.env.CONNBASE_NATIVE_SHELL && !target.url.startsWith('https:'))
      return {error:'Windows 轻量版仅支持在系统浏览器中打开 HTTPS 地址'};
    if(process.platform==='win32' && target.url.length>2081)
      return {error:'Windows 打开的网址长度不能超过 2081 个字符'};
    if(this.pending)return {error:'请先处理当前打开网页的请求'};
    const controller=new AbortController();
    this.pending={service:target.service,controller};
    try{
      if(this.closed || !this.active())return {opened:false};
      const allowed=this.grants.pin(this.tool,target.service);
      if(!allowed())return {error:'请在「调用权限」中授权浏览器打开 '+target.service.slice(8)};
      const approved=await confirmBrowserLink(this.owner,this.tool,target,this.theme(),controller.signal);
      if(!approved || controller.signal.aborted || this.closed || !this.active() || !allowed())return {opened:false};
      await shell.openExternal(target.url);
      return {opened:true};
    }catch{
      if(controller.signal.aborted)return {opened:false};
      return {error:'无法打开网页，请检查默认浏览器和面板状态'};
    }finally{this.pending=undefined;}
  }

  cancel(){
    this.pending?.controller.abort();
  }

  revoke(service:BrowserService){
    if(this.pending?.service===service)this.cancel();
  }

  close(){
    this.closed=true;
    this.cancel();
  }
}
