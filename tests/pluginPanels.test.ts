import {EventEmitter} from 'node:events';
import {setImmediate as tick} from 'node:timers/promises';
import type {BrowserWindow} from 'electron';
import {expect,it,vi} from 'vitest';
import {PluginPanels} from '../src/main/plugins/panels';
import type {ScriptHost} from '../src/main/plugins/scriptHost';
import type {LocalTool} from '../src/shared/types/localTools';
import {extensionBase,runtimes} from './fixtures/toolPackage';

vi.mock('../src/main/windowIcon',()=>({windowIcon:vi.fn()}));
vi.mock('../src/main/diagnostics/capture',()=>({reportPluginFailure:vi.fn()}));
vi.mock('electron',async()=>{
  const {EventEmitter}=await import('node:events');
  class FakeView {
    visible=false;
    setVisible(value:boolean){this.visible=value;}
    getVisible(){return this.visible;}
    setBounds=vi.fn();
    webContents=Object.assign(new EventEmitter(),{
      mainFrame:{},ipc:Object.assign(new EventEmitter(),{handle:vi.fn()}),
      isFocused:()=>false,focus:vi.fn(),send:vi.fn(),loadURL:vi.fn(),setWindowOpenHandler:vi.fn(),
      isDestroyed:()=>this.closed,close:()=>{this.closed=true;this.webContents.emit('destroyed');},
    });
    closed=false;
  }
  return {BrowserWindow:class {},WebContentsView:FakeView,
    session:{fromPartition:()=>({setPermissionCheckHandler:vi.fn(),setPermissionRequestHandler:vi.fn(),
      on:vi.fn(),webRequest:{onBeforeRequest:vi.fn()}})}};
});

function deferred<T>(){
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}
const bounds={x:100,y:100,width:600,height:400};
async function fixture(native=false,observe=false,workspace=false){
  const tool:LocalTool={...extensionBase,author:'Example',enabled:true,filter:{},scriptHash:'a'.repeat(64),
    extension:{runtime:native?runtimes.stdio:workspace?
      {...runtimes.quickjs,services:['workspace:tabs','workspace:files'],views:[
        {id:'review',label:'复核',slot:'workbench'},{id:'rows',label:'数据',slot:'result'}]}:observe?{...runtimes.quickjs,services:['events:queries','events:plugins','clipboard:read','files:read','network:https://api.example.org','browser:https://api.example.org']}:runtimes.quickjs,ui:true,ai:false}};
  const done=deferred<{result:string}>(),answer=deferred<boolean>();
  const scripts={run:vi.fn((_request:{requestId:string},_check?:unknown,_view?:unknown,_progress?:(value:number)=>void)=>done.promise),cancel:vi.fn()};
  const lookup=vi.fn(()=>tool);
  const confirm=vi.fn(()=>answer.promise);
  const pin=vi.fn(():()=>boolean=>()=>true);
  const panels=new PluginPanels(scripts as unknown as ScriptHost,lookup,'light',confirm,{request:vi.fn()},{pin});
  const parent=Object.assign(new EventEmitter(),{mainFrame:{},isDestroyed:()=>false,getZoomFactor:()=>1,send:vi.fn(),focus:vi.fn()});
  const window=Object.assign(new EventEmitter(),{webContents:parent,isDestroyed:()=>false,
    getContentBounds:()=>({width:1000,height:800}),
    contentView:{addChildView:vi.fn(),removeChildView:vi.fn()}});
  const owner=window as unknown as BrowserWindow;
  const mount=()=>panels.mount(owner,tool,'<main>demo</main>');
  const token=await mount();
  const view=window.contentView.addChildView.mock.calls[0][0];
  const sender=view.webContents;
  const handlers=new Map<string,(event:object,...args:unknown[])=>Promise<unknown>>(sender.ipc.handle.mock.calls);
  const run=(frame=sender.mainFrame)=>handlers.get('panels:run')!({sender,senderFrame:frame},'input','host-run');
  const show=()=>panels.place(owner,token,bounds);
  const hide=()=>panels.place(owner,token,null);
  return {panels,tool,lookup,scripts,confirm,answer,done,window,parent,owner,token,mount,view,sender,run,show,hide,handlers,pin};
}

it('limits workspace requests to this foreground instance, declared workbenches and current grants',async()=>{
  expect((await fixture()).handlers.has('panels:workspace')).toBe(false);
  const f=await fixture(false,false,true);
  Object.assign(f.window,{isFocused:()=>true,isVisible:()=>true,isMinimized:()=>false,focus:vi.fn(),show:vi.fn()});
  const issue=f.handlers.get('panels:workspace')!;
  const event={sender:f.sender,senderFrame:f.sender.mainFrame};
  const open={op:'openPanel',viewId:'review',context:'only this'};
  expect(()=>issue(event,open)).toThrow();
  f.show();
  expect(()=>issue(event,open)).toThrow();
  f.sender.isFocused=()=>true;
  expect(()=>issue({...event,senderFrame:{}},open)).toThrow();
  expect(()=>issue(event,{...open,toolId:'other'})).toThrow();
  expect(()=>issue(event,{op:'beginDrag'})).toThrow();
  expect(()=>issue(event,{op:'openFiles',path:'/private'})).toThrow();
  f.pin.mockReturnValueOnce(()=>false);
  expect(await issue(event,open)).toHaveProperty('error');
  for(const viewId of ['rows','missing'])expect(await issue(event,{...open,viewId})).toHaveProperty('error');
  expect(f.parent.send).not.toHaveBeenCalled();
  expect(await issue(event,open)).toEqual({value:null});
  expect(f.parent.send).toHaveBeenCalledWith('extensions:panelRoute',expect.objectContaining({...open,toolId:f.tool.id}));
  await issue(event,{op:'openFiles'});
  expect(f.parent.send).toHaveBeenCalledWith('extensions:panelRoute',expect.objectContaining({op:'openFiles',toolId:f.tool.id}));
  const base=await issue(event,{op:'getTitle'});
  await issue(event,{op:'setTitle',title:'修订'});
  expect(await issue(event,{op:'getTitle'})).toEqual({value:f.tool.name+' · 修订'});
  expect(f.parent.send).toHaveBeenCalledWith('extensions:panelAction',f.token,{title:f.tool.name+' · 修订'});
  f.panels.revokeWorkspace(f.tool.id,'workspace:tabs');
  expect(await issue(event,{op:'getTitle'})).toEqual(base);
  f.hide();
  expect(()=>issue(event,{op:'close'})).toThrow();
  f.show();
  await issue(event,{op:'close'});
  expect(f.parent.send).toHaveBeenCalledWith('extensions:panelAction',f.token,'dismiss');
  expect(f.view.closed).toBe(true);
});

it('activates the browser handler only for the visible owner and notifies only matching origins',async()=>{
  expect((await fixture()).handlers.has('panels:openUrl')).toBe(false);
  const f=await fixture(false,true);
  Object.assign(f.window,{isFocused:()=>true,isVisible:()=>true});
  const call=f.handlers.get('panels:openUrl')!;
  const event={sender:f.sender,senderFrame:f.sender.mainFrame};
  const url='https://api.example.org/docs';
  expect(()=>call(event,url)).toThrow();
  f.show();
  expect(()=>call(event,url)).toThrow();
  f.sender.isFocused=()=>true;
  expect(()=>call({...event,senderFrame:{}},url)).toThrow();
  expect(()=>call(event,'file:///docs')).toThrow();
  expect(()=>call(event,'https://other.example.org/docs')).toThrow();
  f.pin.mockReturnValueOnce(()=>false);
  expect(await call(event,url)).toMatchObject({error:expect.stringContaining('授权浏览器打开')});
  f.panels.revokeBrowser('other','browser:https://api.example.org');
  f.panels.revokeBrowser(f.tool.id,'browser:https://other.example.org');
  expect(f.sender.send).not.toHaveBeenCalledWith('panels:browserRevoked',expect.anything());
  f.panels.revokeBrowser(f.tool.id,'browser:https://api.example.org');
  expect(f.sender.send).toHaveBeenCalledWith('panels:browserRevoked','browser:https://api.example.org');
  f.panels.closeAll();
  expect(()=>call(event,url)).toThrow();
});

it('restricts network IPC to the active trusted wrapper and revokes one declared origin',async()=>{
  expect((await fixture()).handlers.has('panels:network')).toBe(false);
  const f=await fixture(false,true);
  Object.assign(f.window,{isFocused:()=>true,isVisible:()=>true});
  const call=f.handlers.get('panels:network')!;
  const event={sender:f.sender,senderFrame:f.sender.mainFrame};
  const get={method:'GET',url:'https://api.example.org/'};
  expect(()=>call(event,'a',get)).toThrow();
  f.show();
  expect(()=>call(event,'a',get)).toThrow();
  f.sender.isFocused=()=>true;
  expect(()=>call({...event,senderFrame:{}},'a',get)).toThrow();
  expect(()=>call(event,'a',{...get,headers:{}})).toThrow();
  expect(()=>call(event,'a',{...get,url:'https://other.example.org/'})).toThrow();
  f.pin.mockReturnValueOnce(()=>false);
  expect(await call(event,'a',get)).toHaveProperty('error');
  f.panels.revokeNetwork('other','network:https://api.example.org');
  f.panels.revokeNetwork(f.tool.id,'network:https://other.example.org');
  expect(f.sender.send).not.toHaveBeenCalledWith('panels:networkRevoked',expect.anything());
  f.panels.revokeNetwork(f.tool.id,'network:https://api.example.org');
  expect(f.sender.send).toHaveBeenCalledWith('panels:networkRevoked','network:https://api.example.org');
  f.hide();
  expect(()=>call(event,'a',get)).toThrow();
  f.panels.closeAll();
  expect(()=>call(event,'a',get)).toThrow();
});

it('blocks hidden and untrusted file requests and only notifies the affected panel of revocation',async()=>{
  const plain=await fixture();
  expect(plain.handlers.has('panels:files')).toBe(false);
  expect(plain.handlers.has('panels:drop')).toBe(false);
  const f=await fixture(false,true);
  Object.assign(f.window,{isFocused:()=>true,isVisible:()=>true});
  const call=f.handlers.get('panels:files')!;
  const drop=f.handlers.get('panels:drop')!;
  const event={sender:f.sender,senderFrame:f.sender.mainFrame};
  const pick={op:'pick',multiple:false};
  expect(()=>call(event,pick)).toThrow();
  expect(()=>drop(event,['hidden'],false)).toThrow();
  f.show();
  expect(()=>call(event,pick)).toThrow();
  f.sender.isFocused=()=>true;
  expect(()=>call({...event,senderFrame:{}},pick)).toThrow();
  expect(()=>drop({...event,senderFrame:{}},['example'],false)).toThrow();
  expect(()=>call(event,{...pick,path:'x'})).toThrow();
  f.pin.mockReturnValueOnce(()=>false);
  expect(await call(event,pick)).toMatchObject({error:expect.stringContaining('授权读取文件')});
  expect(await call(event,{op:'beginSave',name:'x.csv'})).toHaveProperty('error');
  await f.panels.revokeFiles('another.plugin','files:read');
  expect(f.sender.send).not.toHaveBeenCalledWith('panels:filesRevoked',expect.anything());
  await f.panels.revokeFiles(f.tool.id,'files:read');
  expect(f.sender.send).toHaveBeenCalledWith('panels:filesRevoked','files:read');
  f.panels.closeAll();
  expect(()=>call(event,pick)).toThrow();
});

it('limits clipboard operations to the granted service, trusted wrapper and visible focused panel',async()=>{
  expect((await fixture()).handlers.has('panels:clipboard')).toBe(false);
  const f=await fixture(false,true);
  const host=f.handlers.get('panels:clipboard')!;
  const event={sender:f.sender,senderFrame:f.sender.mainFrame};
  const read=()=>host(event,{op:'readText'});
  Object.assign(f.window,{isFocused:()=>true,isVisible:()=>true});
  expect(read).toThrow();
  f.show();
  expect(read).toThrow();
  f.sender.isFocused=()=>true;
  expect(()=>host({...event,senderFrame:{}},{op:'readText'})).toThrow();
  expect(()=>host(event,{op:'writeText',text:'not granted'})).toThrow();
  f.pin.mockReturnValueOnce(()=>false);
  expect(await read()).toEqual({error:expect.stringContaining('授权读取剪贴板')});
  f.hide();
  expect(read).toThrow();
  f.panels.closeAll();
});

it('requires declared service, visible panel, current grant and the owning frame for a subscription',async()=>{
  const f=await fixture(false,true);
  const observe=f.handlers.get('panels:observe')!;
  const event={sender:f.sender,senderFrame:f.sender.mainFrame};
  const start=()=>observe(event,'events:plugins',true);
  expect(start).toThrow();
  f.show();
  expect(()=>observe(event,'events:connections',true)).toThrow();
  expect(()=>observe({...event,senderFrame:{}},'events:plugins',true)).toThrow();
  f.pin.mockReturnValueOnce(()=>false);
  expect(start()).toHaveProperty('error');
  const initial=start();
  expect(start()).toEqual(initial);
  observe(event,'events:queries',true);
  f.panels.events.plugin('installed');
  f.panels.revokeEvent(f.tool.id,'events:plugins');
  await f.panels.events.query('editor',undefined,async()=>({hasError:false,totalDurationMs:0,results:[]}));
  await tick();
  const sent=()=>f.sender.send.mock.calls.filter(([channel]:string[])=>channel==='panels:events').map((args:unknown[])=>args[1]);
  expect(sent()).toMatchObject([{type:'connbase.revoked',service:'events:plugins'},
    {type:'connbase.events',service:'events:queries'}]);
  expect(start()).not.toEqual(initial);
  f.panels.events.plugin('enabled');
  f.panels.closeAll();
  await tick();
  expect(sent()).toHaveLength(2);
  expect(start).toThrow();
});

it('restricts guest calls to the selected view, sender frame and owning window',async()=>{
  const f=await fixture();
  const other={} as BrowserWindow;
  expect(()=>f.panels.place(other,f.token,bounds)).toThrow();
  expect(()=>f.panels.focus(f.owner,f.token)).toThrow();
  await expect(f.run()).rejects.toThrow(/切换/);
  f.show();
  f.panels.release(other,f.token);
  f.panels.focus(f.owner,f.token);
  expect(f.sender.focus).toHaveBeenCalledOnce();
  await expect(f.run({})).rejects.toThrow(/关闭/);
  const token=await f.mount();
  f.panels.place(f.owner,token,bounds);
  await expect(f.run()).rejects.toThrow(/切换/);
  expect(f.scripts.run).not.toHaveBeenCalled();
  f.panels.closeAll();
  expect(f.window.contentView.removeChildView).toHaveBeenCalledTimes(2);
});

it('cancels an active request exactly once and drops a late successful result',async()=>{
  const f=await fixture();
  f.show();
  const pending=f.run();
  const {requestId}=f.scripts.run.mock.calls[0][0];
  await expect(f.run()).rejects.toThrow(/任务忙/);
  f.panels.release(f.owner,f.token);
  f.panels.release(f.owner,f.token);
  expect(f.scripts.cancel).toHaveBeenCalledExactlyOnceWith(requestId);
  expect(f.sender.isDestroyed()).toBe(true);
  f.done.resolve({result:'late'});
  await expect(pending).rejects.toThrow(/关闭/);
});

it('correlates native progress and cancellation with one panel invocation and drops a late reply',async()=>{
  const f=await fixture(true);
  f.show();
  f.answer.resolve(true);
  const pending=f.run();
  await Promise.resolve();
  const [{requestId},,,progress]=f.scripts.run.mock.calls[0];
  const cancel=f.handlers.get('panels:cancelRun')!;
  const event={sender:f.sender,senderFrame:f.sender.mainFrame};
  expect(()=>cancel({...event,senderFrame:{}},'host-run')).toThrow();
  cancel(event,'other');
  expect(f.scripts.cancel).not.toHaveBeenCalled();
  progress!(33);
  expect(f.sender.send).toHaveBeenCalledWith('panels:progress','host-run',33);
  cancel(event,'host-run');
  cancel(event,'host-run');
  expect(f.scripts.cancel).toHaveBeenCalledExactlyOnceWith(requestId);
  progress!(88);
  expect(f.sender.send).not.toHaveBeenCalledWith('panels:progress','host-run',88);
  f.done.resolve({result:'discard'});
  await expect(pending).rejects.toThrow(/取消/);
  f.panels.closeAll();
});

it('allows cancellation while native confirmation is open without launching the program',async()=>{
  const f=await fixture(true);
  f.show();
  const pending=f.run();
  f.handlers.get('panels:cancelRun')!({sender:f.sender,senderFrame:f.sender.mainFrame},'host-run');
  f.answer.resolve(true);
  await expect(pending).rejects.toThrow(/取消/);
  expect(f.scripts.run).not.toHaveBeenCalled();
  f.panels.closeAll();
});

it.each(['hide','close'])('rechecks native permission after a pending user prompt and %s',async action=>{
  const f=await fixture(true);
  f.show();
  const pending=f.run();
  expect(f.confirm).toHaveBeenCalledExactlyOnceWith(f.owner,f.tool);
  if(action==='hide')f.hide();else f.panels.closeAll();
  f.answer.resolve(true);
  await expect(pending).rejects.toThrow(/关闭/);
  expect(f.scripts.run).not.toHaveBeenCalled();
  f.panels.closeAll();
});

it.each(['replace','disable','lock','navigate','crash','close'])('detaches child and listeners on %s',async action=>{
  const f=await fixture();
  f.show();
  f.parent.emit('did-start-navigation',{isMainFrame:true,isSameDocument:true});
  f.parent.emit('did-start-navigation',{isMainFrame:false,isSameDocument:false});
  f.panels.invalidate();
  expect(f.sender.isDestroyed()).toBe(false);
  switch(action){
    case 'replace': f.lookup.mockReturnValue({...f.tool,scriptHash:'b'.repeat(64)}); f.panels.invalidate(); break;
    case 'disable': f.lookup.mockImplementation(()=>{throw Error('disabled');}); f.panels.invalidate(); break;
    case 'lock': f.panels.closeAll(); break;
    case 'navigate': f.parent.emit('did-start-navigation',{isMainFrame:true,isSameDocument:false}); break;
    case 'crash': f.parent.emit('render-process-gone'); break;
    case 'close': f.window.emit('closed'); break;
  }
  expect(f.sender.isDestroyed()).toBe(true);
  expect(f.window.contentView.removeChildView).toHaveBeenCalledExactlyOnceWith(f.view);
  expect(f.window.listenerCount('closed')).toBe(0);
  expect(f.parent.eventNames()).toEqual([]);
  expect(f.show).toThrow();
});
