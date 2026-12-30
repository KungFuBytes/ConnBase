import {encode,decode} from './wire.mjs';
// Windows backend for the desktop host. The shell supplies the window id. Page messages cannot choose it.
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const shell = process.env.CONNBASE_NATIVE_SHELL;
const profile = process.env.CONNBASE_NATIVE_HOME;
if (!shell || !profile) throw Error('Missing native launch context');
const windows = new Map();
const pending = new Map();
let nextWindow = 0, closing = false;
const send = data => process.stdout.write(JSON.stringify(data)+'\n');
function request(command, value, owner=1) {
  const token = randomUUID();
  return new Promise((resolve,reject)=>{
    pending.set(token,{resolve,reject});
    send({command,value,owner,token});
  });
}
function native(name, input='') {
  return execFileSync(shell,['--'+name],{input,encoding:'utf8',windowsHide:true,timeout:20000,maxBuffer:12*1024*1024});
}
export const safeStorage = {
  isEncryptionAvailable:()=>true,
  encryptString:text=>Buffer.from(native('seal',text),'base64'),
  decryptString:bytes=>native('open',bytes.toString('base64'))
};
class Channel extends EventEmitter {
  handlers = new Map();
  handle(id, fn) {
    if(this.handlers.has(id))throw Error('重复注册命令 '+id);
    this.handlers.set(id,fn);
  }
  removeHandler(id){this.handlers.delete(id)}
}
export const ipcMain = new Channel();
export const powerMonitor = new EventEmitter();
export const app = Object.assign(new EventEmitter(),{
  isPackaged:true, commandLine:{hasSwitch:arg=>arg==='user-data-dir'},
  getPath:key=>key==='userData'?profile:key==='temp'?process.env.TEMP:process.env.APPDATA,
  getAppPath:()=>__dirname,getVersion:()=>__VERSION__,requestSingleInstanceLock:()=>true,
  whenReady:()=>Promise.resolve(), disableHardwareAcceleration(){},
  quit(){if(!closing)send({command:'quit'})},exit(n){process.exit(n)}
});
process.resourcesPath=__dirname;
export const protocol={registerSchemesAsPrivileged(){}};
export const session={fromPartition(){
  const routes=new Map();
  return Object.assign(new EventEmitter(),{
    stageAssets(files){this.assets=files},
    routes,protocol:{handle:(name,fn)=>routes.set(name,fn),unhandle:name=>routes.delete(name)},
    webRequest:{onBeforeRequest(fn){this.filter=fn}},setPermissionRequestHandler(){},setPermissionCheckHandler(){},
    async clearStorageData(){},async clearCache(){}
  });
}};
const choose=command=>(...args)=>{
  const options=args.at(-1);
  return request(command,options,args.length>1?args[0]?.id:1);
};
export const dialog={
  manageWorkbench:()=>request('manage'),
  showOpenDialog:choose('open'), showSaveDialog:choose('save'),showMessageBox:choose('confirm'),
  showErrorBox(title,message){send({command:'error',value:{title,message}})}
};
export const shellApi={
  async openExternal(url){if(new URL(url).protocol!=='https:')throw Error('只能打开 HTTPS 地址');await request('external',url)},
  async openPath(file){return request('openFile',file)},showItemInFolder(file){void request('folder',file)}
};
export {shellApi as shell};
export const clipboard={
  writeText:text=>native('write-text',text),readText:()=>native('read-text'),
  writeImage:image=>native('write-image',image.bytes.toString('base64'))
};
export const nativeImage={createFromBuffer(bytes){return {
  bytes,isEmpty:()=>bytes.length<24,
  getSize:()=>({width:bytes.readUInt32BE(16),height:bytes.readUInt32BE(20)}),
  toPNG:()=>bytes
}}};
const area=()=>windows.get(1)?.area??{x:0,y:0,width:1200,height:800};
export const screen={getDisplayMatching:()=>({workArea:area()}),getPrimaryDisplay:()=>({workArea:area()}),
  getCursorScreenPoint:()=>JSON.parse(native('cursor'))};

class Contents extends EventEmitter {
  mainFrame={}; destroyed=false; ipc=new Channel();
  constructor(owner,prefs){
    super(); this.owner=owner; this.id=owner.id;this.session=prefs?.session;
    this.kind=this.id===1?'app':prefs?.preload?.endsWith('link-consent.cjs')?'consent':'panel';
  }
  isDestroyed(){return this.destroyed}
  isFocused(){return this.owner.isFocused()}
  focus(){this.owner.focus()}
  getZoomFactor(){return this.owner.zoom||1}
  setWindowOpenHandler(){}
  getURL(){return this.url}
  send(channel,...args){if(!this.destroyed)send({command:'event',owner:this.id,value:encode({channel,args})})}
  reloadIgnoringCache(){this.mainFrame={};this.emit('did-start-navigation',{},'',false,true);this.owner.action('reload')}
  async loadURL(url){
    this.url=url;
    await request('create',{kind:this.kind,embedded:this.owner.embedded,options:this.owner.options,assets:this.session?.assets},this.id);
    this.emit('did-finish-load');this.owner.emit('ready-to-show');
  }
  close(){this.owner.destroy()}
}
class Window extends EventEmitter {
  constructor(options={},embedded=false){
    super();this.id=++nextWindow;this.embedded=embedded;
    const {title,width,height,x,y,alwaysOnTop,frame}=options;
    this.options={title,width,height,x,y,alwaysOnTop,frame};this.visible=this.id===1;
    this.bounds={x:x??0,y:y??0,width:width??1280,height:height??800};
    this.webContents=new Contents(this,options.webPreferences);
    this.contentView={addChildView(){},removeChildView(){}};
    windows.set(this.id,this);app.emit('browser-window-created',{},this);
  }
  action(command,value){if(!this.isDestroyed())send({command,owner:this.id,value})}
  isDestroyed(){return this.webContents.destroyed}
  isVisible(){return this.visible}
  getVisible(){return this.visible}
  isFocused(){return this.embedded?windows.get(1)?.isFocused():this.focused}
  isMinimized(){return this.minimized}
  isMaximized(){return this.maximized}
  maximize(){this.maximized=true;this.action('maximize')}
  unmaximize(){this.maximized=false;this.action('restore')}
  minimize(){this.action('minimize')}
  restore(){this.action('restore')}
  setTitle(title){this.action('title',title)}
  setMenu(){}
  setAlwaysOnTop(value){this.action('top',value)}
  setFullScreen(value){this.action('fullscreen',value)}
  isFullScreen(){return !!this.fullscreen}
  getContentBounds(){return this.client??this.bounds}
  getBounds(){return this.bounds}
  getPosition(){return [this.bounds.x,this.bounds.y]}
  setPosition(x,y){this.setBounds({...this.bounds,x,y})}
  setBounds(rect){this.bounds={...this.bounds,...rect};this.action('bounds',this.bounds)}
  focus(){this.action('focus')}
  show(){this.setVisible(true)}
  hide(){this.setVisible(false)}
  setVisible(v){this.visible=v;this.action('visible',v)}
  loadFile(){return this.webContents.loadURL('app')}
  loadURL(url){return this.webContents.loadURL(url)}
  close(){
    let blocked=false;this.emit('close',{preventDefault:()=>{blocked=true}});
    if(!blocked)this.destroy();
  }
  destroy(){
    if(this.isDestroyed())return;
    this.action('destroy');
    this.webContents.destroyed=true;windows.delete(this.id);
    this.webContents.emit('destroyed');this.emit('closed');
    if(this.id===1){
      closing=true;app.emit('before-quit');app.emit('window-all-closed');
      const cleanup=app.listeners('will-quit').map(fn=>fn());
      setTimeout(()=>process.exit(1),4000).unref();
      Promise.allSettled(cleanup).then(()=>process.exit(0));
    }
  }
}
export class BrowserWindow extends Window {
  static getAllWindows(){return [...windows.values()].filter(w=>!w.embedded)}
  static fromWebContents(web){return web.owner}
}
export class WebContentsView extends Window {
  constructor(opts){super(opts,true)}
}
async function receive(message) {
  const {owner,type,value}=message;
  if(type==='answer'){
    const item=pending.get(message.token);
    if(item){pending.delete(message.token);if(message.failed)item.reject(Error('系统操作未完成'));else item.resolve(value)}
    return;
  }
  if(type==='system'){
    if(['lock-screen','suspend','resume'].includes(value))powerMonitor.emit(value);
    return;
  }
  const target=windows.get(owner);
  if(!target)return;
  if(type==='close'){target.close();return}
  if(type==='state'){
    const old=target.bounds;
    Object.assign(target,{focused:value.focused,maximized:value.maximized,minimized:value.minimized,
      bounds:value.bounds,client:value.client,zoom:value.zoom,area:value.area});
    if(old.width!==value.bounds.width||old.height!==value.bounds.height)target.emit('resize');
    if(target.minimized)target.emit('minimize');
    return;
  }
  const web=target.webContents;
  if(type!=='ipc'||!value||typeof value.channel!=='string'||!Array.isArray(value.args))return;
  const {channel,args,id}=decode(value);
  if(Array.isArray(value.omitted))for(const i of value.omitted){
    if(Number.isInteger(i)&&i>=0&&i<args.length)args[i]=undefined;
  }
  const routes=owner===1?ipcMain:web.ipc;
  const event={sender:web,senderFrame:web.mainFrame};
  if(id===undefined){
    if(channel==='security:activity'||channel.startsWith('panels:')||channel.startsWith('link:'))routes.emit(channel,event,...args);
    return;
  }
  if(!Number.isSafeInteger(id))return;
  const reply=result=>{if(!web.isDestroyed()&&web.mainFrame===event.senderFrame)send({command:'event',owner,value:encode({id,...result})})};
  try{
    const fn=routes.handlers.get(channel);
    if(!fn)throw Error('此功能需要对应的工作台扩展。');
    reply({result:await fn(event,...args)});
  }catch(e){reply({error:e instanceof Error?e.message:'操作失败'})}
}
const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
lines.on('line',line=>{try{void receive(JSON.parse(line)).catch(()=>send({command:'failure'}))}catch{process.exit(1)}});
lines.on('close',()=>process.exit(0));
