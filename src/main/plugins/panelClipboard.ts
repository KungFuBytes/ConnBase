import {clipboard,dialog,nativeImage,type BrowserWindow} from 'electron';
import {isClipboardCommand,validClipboardText} from '../../shared/utils/panelClipboard';
import type {LocalTool} from '../../shared/types/localTools';
import type {ExtensionGrants} from './extensionGrants';

const invalid='剪贴板请求无效或超出大小限制';
const revoked='面板已隐藏、关闭或授权已更改，请重新操作';
const failed='系统剪贴板操作失败，请重试';
const signature=Buffer.from([137,80,78,71,13,10,26,10]);

function inspectPng(bytes:Uint8Array){
  const png=Buffer.from(bytes);
  if(png.length<45 || !png.subarray(0,8).equals(signature) || png.readUInt32BE(8)!==13 ||
    png.toString('latin1',12,16)!=='IHDR')return;
  const width=png.readUInt32BE(16),height=png.readUInt32BE(20);
  if(!width || !height || width>4096 || height>4096 || width*height>4194304)return;
  return {png,width,height};
}

/** Only the main process can access the OS clipboard. A grant never skips the user's decision. */
export class PanelClipboard {
  private busy=false;
  constructor(private grants:Pick<ExtensionGrants,'pin'>){}

  async request(owner:BrowserWindow,tool:LocalTool,data:unknown,active:()=>boolean) {
    if(!isClipboardCommand(data))return {error:invalid};
    if(this.busy)return {error:'请先处理当前剪贴板请求'};
    this.busy=true;
    try{
      if(!active())return {error:revoked};
      const read=data.op==='readText';
      const allowed=this.grants.pin(tool,read?'clipboard:read':'clipboard:write');
      if(!allowed())return {error:'请在「调用权限」中授权'+(read?'读取剪贴板':'写入剪贴板')};
      const image=data.op==='writePng'?inspectPng(data.png):undefined;
      if(data.op==='writePng' && !image)return {error:'请选择有效的 PNG，最长边 4096 像素，最多 4194304 像素'};
      const detail=read?'当前剪贴板可能包含密码或令牌。确认后，面板将收到当时的全部纯文本。':
        '将替换剪贴板当前内容，写入'+(image?image.width+' × '+image.height+' 像素的 PNG 图片':
          data.op==='writeText'?Buffer.byteLength(data.text)+' 字节的纯文本':'')+'。';
      const answer=await dialog.showMessageBox(owner,{
        type:'warning',title:'ConnBase · 系统剪贴板',
        message:read?'允许插件读取这一次剪贴板文本？':'允许插件覆盖剪贴板？',
        detail:tool.name+' · '+tool.id+' v'+tool.version+'\n'+detail,
        buttons:['取消',read?'读取一次':'写入一次'],defaultId:0,cancelId:0,noLink:true
      });
      if(answer.response!==1)return {error:'已取消剪贴板操作'};
      if(!active() || !allowed())return {error:revoked};
      if(data.op==='readText'){
        const value=clipboard.readText();
        return validClipboardText(value)?{value}:{error:'剪贴板没有有效的纯文本，或内容超过 256 KiB'};
      }
      if(data.op==='writeText')clipboard.writeText(data.text);
      else if(image){
        const decoded=nativeImage.createFromBuffer(image.png);
        if(decoded.isEmpty())return {error:'无法解码 PNG 图片'};
        const size=decoded.getSize();
        if(size.width!==image.width || size.height!==image.height)return {error:'PNG 尺寸不符'};
        clipboard.writeImage(decoded);
      }else return {error:invalid};
      return {value:null};
    }catch{
      return {error:failed};
    }finally{
      this.busy=false;
    }
  }
}
