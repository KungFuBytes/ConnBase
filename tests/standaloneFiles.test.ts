import {EventEmitter} from 'node:events';
import {expect,it,vi} from 'vitest';
import {registerVirtualFiles} from '../src/main/ipc/virtualFiles';
import {PluginHost} from '../src/main/plugins/pluginHost';
import {toolRevision} from '../src/shared/utils/binlogAnalysis';
import {connectorFor,enabledConnectors,pluginCatalog,supportsRequirements} from '../src/shared/plugins/catalog';
import type {LocalTool} from '../src/shared/types/localTools';

const ask=vi.hoisted(()=>vi.fn());
vi.mock('electron',()=>({dialog:{showMessageBox:ask}}));
const manual={id:'manual',label:'指南',rootUri:'manual://docs/',scope:'standalone',capabilities:['read']};
const bound={...manual,id:'remote',scope:'connection'};
function setup(mixed=false){
  ask.mockReset().mockResolvedValue({response:1});
  const item={id:'example.guide',name:'看文档',description:'示例',enabled:true,author:'test',version:'1.0.0',
    minAppVersion:'2.0.0-beta.4',filter:{},connector:{driver:'manual',defaultPort:mixed?80:0,
    profile:{kind:'filesystem',transport:mixed?'tcp':'standalone',accentColor:'#333333',
      filesystems:mixed?[manual,bound]:[manual],capabilities:[]}}} as LocalTool;
  const plugins=new PluginHost(),seen:unknown[]=[];
  const create=vi.fn((identity:unknown,signal:AbortSignal)=>{
    seen.push(identity,signal);
    return {list:vi.fn(async(input:unknown)=>{seen.push(input);return {entries:[]};}),
      read:async()=>({dataBase64:'',truncated:false})};
  });
  const verify=vi.fn(()=>Buffer.from((mixed?'exports.createAdapter=()=>{throw Error("not a session")};':'')+
    'exports.createFilesystem=(input,signal)=>globalThis.__testFiles(input,signal);'));
  plugins.attach({list:()=>[item],driverSource:verify});
  const handlers=new Map<string,(event:unknown,...args:unknown[])=>Promise<any>>();
  const sender=new EventEmitter(),event={sender},lock=new AbortController();
  const access={window:()=>({}),session:lock.signal,epoch:1,handle:handlers.set.bind(handlers),requireOwner:vi.fn(),requireOpen:vi.fn()};
  const registry={plugins,subscribeSessionClosed:vi.fn(),getSession:vi.fn(()=>{throw Error('unexpected connection')})};
  registerVirtualFiles(access as never,registry as never,{} as never);
  const scope={pluginId:item.id,revision:toolRevision(item),providerId:manual.id,requestId:'view-a'};
  const open=(extra={})=>handlers.get('virtual:open')!(event,{...scope,...extra});
  const run=(token:string,op='list')=>handlers.get('virtual:command')!(event,token,{op});
  const stop=()=>handlers.get('virtual:close')!(event,scope.requestId);
  return {plugins,registry,item,create,seen,scope,verify,lock,sender,open,run,stop};
}

it('keeps standalone services out of new connection, provider matching and connection lookup',()=>{
  const {item}=setup(),plugins=pluginCatalog([item]);
  expect(plugins[0].available).toBe(true);
  expect(enabledConnectors(plugins)).toEqual([]);
  expect(supportsRequirements(item.connector!,{targets:['manual'],capabilities:[]})).toBe(false);
  expect(connectorFor(plugins,{connectorId:item.id,type:'manual',connectorSource:'local'} as never)).toBeUndefined();
  expect(enabledConnectors(pluginCatalog([setup(true).item]))).toHaveLength(1);
});

it('does not execute a driver on denial and never maps a bound provider or an injected connection into independent access',async()=>{
  const f=setup(true);
  for(const extra of [{connectionId:'a'},{connectedAt:'now'},{providerId:'remote'},{revision:'old'},{pluginId:'other'},{path:'private'}])
    await expect(f.open(extra)).rejects.toThrow();
  expect(ask).not.toHaveBeenCalled();
  f.verify.mockReturnValueOnce(Buffer.from('throw Error("before approval")'));
  ask.mockResolvedValueOnce({response:0});
  expect(await f.open()).toBeNull();
  expect(f.registry.getSession).not.toHaveBeenCalled();
  expect(f.sender.listenerCount('destroyed')).toBe(0);
  expect(ask.mock.calls[0][1]).toMatchObject({defaultId:0,detail:expect.stringContaining('独立')});
});

it('creates one provider per grant, omits connection identity and closes exactly one lifetime on revocation',async()=>{
  const f=setup(true);
  vi.stubGlobal('__testFiles',f.create);
  try{
    const a=await f.open(),b=await f.open({requestId:'view-b'});
    expect(f.seen[0]).toEqual({providerId:'manual'});
    expect(f.create).toHaveBeenCalledTimes(2);
    await f.run(a.token);
    expect(f.seen[4]).toEqual({providerId:'manual',uri:manual.rootUri,limit:100});
    expect(f.registry.getSession).not.toHaveBeenCalled();
    await f.stop();
    expect((f.seen[1] as AbortSignal).aborted).toBe(true);
    expect((f.seen[3] as AbortSignal).aborted).toBe(false);
    await expect(f.run(a.token)).rejects.toThrow();
    f.plugins.invalidateFiles('unrelated');
    await f.run(b.token);
    f.plugins.invalidateFiles(f.item.id);
    expect((f.seen[3] as AbortSignal).aborted).toBe(true);
    await expect(f.run(b.token)).rejects.toThrow();
  }finally{vi.unstubAllGlobals();}
});

it('rejects an asynchronous factory immediately and ignores its private failure',async()=>{
  const f=setup();
  f.verify.mockReturnValue(Buffer.from('exports.createFilesystem=async()=>{throw Error("fake-private-value")}'));
  await expect(f.open()).rejects.toThrow(/文件服务/);
  f.verify.mockReturnValue(Buffer.from('exports.createFilesystem=()=>({get list(){throw Error("fake-private-value")}})'));
  await expect(f.open()).rejects.toThrow(/签名清单/);
  expect(f.sender.listenerCount('destroyed')).toBe(0);
});

it('withdraws a running independent operation and its lifetime on disable',async()=>{
  const f=setup();
  let active:AbortSignal|undefined;
  f.create.mockImplementationOnce((identity,lifetime)=>{
    f.seen.push(identity,lifetime);
    const list=vi.fn(async(_input:unknown,signal?:AbortSignal)=>{
      active=signal;
      return new Promise<{entries:never[]}>(()=>{});
    });
    return {list,read:async()=>({dataBase64:'',truncated:false})};
  });
  vi.stubGlobal('__testFiles',f.create);
  try{
    const {token}=await f.open();
    const pending=f.run(token);
    expect(active?.aborted).toBe(false);
    f.plugins.invalidateFiles(f.item.id);
    expect(active?.aborted).toBe(true);
    expect((f.seen[1] as AbortSignal).aborted).toBe(true);
    await expect(pending).rejects.toThrow(/已结束/);
  }finally{vi.unstubAllGlobals();}
});

it.each(['replaced','disabled','removed','lock','navigation','expired'] as const)(
  'rechecks consent before driver execution after %s',async reason=>{
    const f=setup();
    vi.stubGlobal('__testFiles',f.create);
    ask.mockImplementationOnce(async()=>{
      if(reason==='replaced')f.item.version='1.0.1';
      if(reason==='disabled')f.item.enabled=false;
      if(reason==='removed')f.plugins.invalidateFiles(f.item.id);
      if(reason==='lock')f.lock.abort();
      if(reason==='navigation')f.sender.emit('did-start-navigation');
      if(reason==='expired')f.verify.mockImplementation(()=>{throw Error('expired signature');});
      return {response:1};
    });
    try{
      await expect(f.open()).rejects.toThrow();
      expect(f.create).not.toHaveBeenCalled();
      expect(f.sender.listenerCount('destroyed')).toBe(0);
    }finally{vi.unstubAllGlobals();}
  });

it('rejects changed capabilities or driver failures without exposing data',async()=>{
  const f=setup();
  const open=f.open;
  f.verify.mockReturnValue(Buffer.from('exports.createFilesystem=()=>({list(){},read(){},write(){}})'));
  await expect(open()).rejects.toThrow(/清单|能力/);
  f.verify.mockReturnValue(Buffer.from('exports.createFilesystem=()=>{throw Error("fake-private-value")}'));
  await expect(open()).rejects.toThrow(/文件服务/);
  expect(f.sender.listenerCount('destroyed')).toBe(0);
});
