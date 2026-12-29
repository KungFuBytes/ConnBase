import {EventEmitter} from 'node:events';
import {expect,it,vi} from 'vitest';
import {registerVirtualFiles} from '../src/main/ipc/virtualFiles';
import type {FileViewScope} from '../src/shared/utils/virtualFiles';

const ask=vi.hoisted(()=>vi.fn());
vi.mock('electron',()=>({dialog:{showMessageBox:ask}}));
function setup(){
  ask.mockReset().mockResolvedValue({response:1});
  const rootUri='notes://home/';
  const def={scope:'connection',id:'notes',rootUri,label:'笔记',capabilities:['read','mkdir']};
  const scope:FileViewScope={connectionId:'a',connectedAt:'now',requestId:'test-a',providerId:def.id};
  const config={id:'a',name:'工作区',readOnly:false,env:'prod',updatedAt:'a1'};
  const list=vi.fn(async()=>({entries:[]}));
  const mkdir=vi.fn(async()=>({success:true}));
  const session={config,adapter:{filesystems:{notes:{list,createDirectory:mkdir}}},state:{connectedAt:'now'},
    driver:{id:'driver.demo',version:'2.1.0',name:'Demo',profile:{filesystems:[def]}}};
  let live=session,revision='v1',epoch=1,close!:(id:string)=>void;
  const registry={getSession:(id:string)=>{if(id!=='a')throw Error();return live;},
    subscribeSessionClosed:(fn:typeof close)=>{close=fn;}};
  const handlers=new Map<string,(event:unknown,...args:unknown[])=>Promise<any>>();
  const sender=new EventEmitter(),event={sender};
  const workspace=new AbortController();
  const access={session:workspace.signal,window:()=>({}),handle:handlers.set.bind(handlers),requireOwner:vi.fn(),epoch,
    requireOpen:(e:number)=>{if(epoch!==e)throw Error();}};
  registerVirtualFiles(access as never,registry as never,
    {connectionRevision:()=>revision,getConnectionById:()=>config} as never);
  const open=(data=scope)=>handlers.get('virtual:open')!(event,data);
  const op=handlers.get('virtual:command')!;
  const ls=(token:string,source=event)=>op(source,token,{op:'list'});
  const revoke=()=>handlers.get('virtual:close')!(event,scope.requestId);
  return {config,scope,open,ls,revoke,sender,mkdir,list,stale:{
    navigation:()=>sender.emit('did-start-navigation'),destroy:()=>sender.emit('destroyed'),
    disconnect:()=>close('a'),change:()=>{revision='v2';},reconnect:()=>{live={...session};},
    lock:()=>{epoch++;workspace.abort();},revoke
  },add:(token:string)=>op(event,token,{op:'mkdir',name:'new'})};
}

it('keeps approval within the invoking window and never lists before a positive response',async()=>{
  const f=setup();
  await expect(f.open({...f.scope,providerId:'other'})).rejects.toThrow();
  await expect(f.open({...f.scope,connectedAt:'old'})).rejects.toThrow();
  expect(ask).not.toHaveBeenCalled();
  ask.mockResolvedValueOnce({response:0});
  expect(await f.open()).toBeNull();
  expect(f.list).not.toHaveBeenCalled();
  const {token}=await f.open();
  expect(ask.mock.lastCall![1]).toMatchObject({defaultId:0,cancelId:0,detail:expect.stringContaining('生产环境')});
  await expect(f.ls(token,{sender:new EventEmitter()})).rejects.toThrow();
  await expect(f.open()).rejects.toThrow();
  expect(await f.ls(token)).toMatchObject({type:'directory'});
  ask.mockResolvedValueOnce({response:0});
  expect(await f.add(token)).toEqual({type:'cancelled'});
  expect(f.mkdir).not.toHaveBeenCalled();
  await f.add(token);
  expect(f.mkdir).toHaveBeenCalledTimes(1);
  await f.revoke();
  await expect(f.ls(token)).rejects.toThrow();
  expect(f.sender.listenerCount('destroyed')).toBe(0);
});
it.each(['navigation','destroy','disconnect','change','reconnect','lock','revoke'] as const)(
  'drops deferred confirmation when the grant expires through %s',async cause=>{
    const f=setup();
    const {token}=await f.open();
    await f.ls(token);
    ask.mockImplementationOnce(async()=>{await f.stale[cause]();return {response:1};});
    await expect(f.add(token)).rejects.toThrow();
    expect(f.mkdir).not.toHaveBeenCalled();
    await expect(f.ls(token)).rejects.toThrow();
    expect(f.sender.listenerCount('destroyed')).toBe(0);
  });
it('revokes one provider without affecting another tab of the same connection',async()=>{
  const f=setup();
  const a=await f.open(),b=await f.open({...f.scope,requestId:'b'});
  await f.revoke();
  await expect(f.ls(a.token)).rejects.toThrow();
  await f.ls(b.token);
  expect(f.list).toHaveBeenCalledTimes(1);
  f.stale.disconnect();
  await expect(f.ls(b.token)).rejects.toThrow();
});
