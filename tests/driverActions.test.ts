import {expect,it,vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {registerDriverActionHandlers} from '../src/main/ipc/driverActionHandlers';
import type {WorkspaceAccess} from '../src/main/security/access';
import type {AppStore} from '../src/main/storage/appStore';
import {ConnectionRegistry} from '../src/main/drivers/registry';
import {PluginHost} from '../src/main/plugins/pluginHost';
import type {LocalTool} from '../src/shared/types/localTools';
import type {ConnectionConfig,DriverActionRequest,DriverActionResponse} from '../src/shared/types/connection';

function fixture(){
  const item:LocalTool={id:'example.refresh',version:'1.0.0',minAppVersion:'2.0.0-beta.4',
    name:'测试',description:'测试',author:'测试',enabled:true,filter:{},
    connector:{driver:'demo',defaultPort:7330,profile:{kind:'sql',transport:'tcp',accentColor:'#333333',capabilities:[],
      fields:[
        {key:'region',label:'区域',type:'select',options:[{label:'东',value:'east'},{label:'西',value:'west'}],required:true},
        {key:'page',label:'分页',type:'number',min:1,max:200},
        {key:'tenant',label:'租户',type:'text'},
        {key:'onlyWest',label:'西区',type:'text',visibleWhen:{field:'region',oneOf:['west']}},
        {key:'token',label:'令牌',type:'password'},
      ], actions:[
        {id:'refresh',label:'刷新',when:'create',requiresValidForm:false,writes:['region','page','onlyWest']},
        {id:'status',label:'检查',writes:[],when:'edit'},
      ]}}},
    ssh:LocalTool={id:'example.jump',version:'1.0.0',minAppVersion:'2.0.0-beta.4',enabled:true,
      name:'隧道',description:'测试',author:'测试',filter:{},connector:{driver:'ssh',defaultPort:22,profile:{
        kind:'ssh',transport:'ssh',accentColor:'#333333',capabilities:['ssh.tunnel']}}};
  const config:ConnectionConfig={type:'demo',id:'a',name:'work',env:'dev',host:'demo.local',port:7330,
    connectorId:item.id,connectorSource:'local',createdAt:'',updatedAt:'',password:'secret-db',
    driverSecrets:{token:'secret-driver'},ssl:{enabled:false,rejectUnauthorized:true},
    ssh:{enabled:false,host:'jump',port:22,username:'test',authMethod:'password',password:'secret-jump'}};
  const request:DriverActionRequest={id:'refresh',mode:'create',requestId:'op-1',version:item.version};
  const plugins=new PluginHost();
  plugins.attach({list:()=>[item,ssh],driverSource:()=>Buffer.alloc(0)});
  const run=vi.fn(async (_req:unknown,_signal:AbortSignal):Promise<DriverActionResponse>=>
    ({success:true,message:'已获取',fieldValues:{region:'east',page:37}}));
  const create=vi.fn(()=>{throw Error('must never open a workbench session');});
  const close=vi.fn(async()=>{});
  const tunnel=vi.fn(async()=>({localHost:'127.0.0.1',localPort:41111,close}));
  vi.spyOn(plugins,'load').mockImplementation(p=>p.id===item.id?{createAdapter:create,runFormAction:run}
    :{createAdapter:create,createSshTunnel:tunnel});
  const registry=new ConnectionRegistry(plugins);
  const cancel=new AbortController();
  const check=vi.fn(()=>{});
  const invoke=()=>registry.runFormAction(config,request,cancel.signal,check);
  return {item,config,plugins,request,run,create,close,tunnel,registry,cancel,check,invoke};
}

function ipc(){
  const f=fixture();
  const handlers=new Map<string,(...args:unknown[])=>Promise<DriverActionResponse>>();
  const sender=Object.assign(new EventEmitter(),{id:32});
  const confirm=vi.fn(async()=>{});
  const access={epoch:0,requireOwner:vi.fn(),requireOpen:vi.fn(),confirm,
    handle:handlers.set.bind(handlers)} as unknown as WorkspaceAccess;
  const saved:{current?:ConnectionConfig}={};
  const resolveConnection=vi.fn(()=>f.config);
  const store={getConnectionById:()=>saved.current,connectionRevision:()=>saved.current?.updatedAt,
    resolveConnection} as unknown as AppStore;
  registerDriverActionHandlers(access,f.registry,store);
  const send=()=>handlers.get('conn:formAction')!({sender},f.config,f.request);
  const stop=()=>handlers.get('conn:cancelFormAction')!({sender},f.request.requestId);
  return {...f,send,stop,sender,saved,resolveConnection,confirm};
}

it('checks create/edit against the store and drops cancellations or changes during native confirmation',async()=>{
  for(const cause of ['cancel','edit','destroyed','forged']){
    const f=ipc();
    f.config.env='prod';
    if(cause==='forged')f.request.mode='edit';
    f.confirm.mockImplementationOnce(async()=>{
      if(cause==='cancel')await f.stop();
      if(cause==='edit')f.saved.current={...f.config,updatedAt:'changed'};
      if(cause==='destroyed')f.sender.emit('destroyed');
    });
    expect((await f.send()).success).toBe(false);
    expect(f.confirm).toHaveBeenCalledTimes(cause==='forged'?0:1);
    expect(f.resolveConnection).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
    expect(f.sender.listenerCount('destroyed')).toBe(0);
  }
});

it('routes production checks through workspace access and validates the revision again after the action',async()=>{
  const f=ipc();
  f.config.env='prod';
  expect((await f.send()).success).toBe(true);
  expect(f.confirm).toHaveBeenCalledWith(f.config,true,false,expect.objectContaining({label:'刷新'}));
  f.saved.current=f.config;
  f.config.driverOptions={region:'east'};
  Object.assign(f.request,{mode:'edit',id:'status'});
  f.run.mockImplementationOnce(async()=>{
    f.saved.current={...f.config,updatedAt:'next'};
    return {success:true};
  });
  expect((await f.send()).success).toBe(false);
  expect(f.run).toHaveBeenCalledTimes(2);
});

it('executes an action before connect through a disposable SSH route, without touching the draft or session',async()=>{
  const f=fixture();
  f.config.ssh.enabled=true;
  const before=structuredClone(f.config);
  expect(await f.invoke()).toEqual({success:true,message:'已获取',fieldValues:{region:'east',page:37}});
  expect(f.run.mock.calls[0][0]).toMatchObject({id:'refresh',mode:'create',host:'127.0.0.1',port:41111,tunneled:true,
    config:{driverSecrets:{token:'secret-driver'},password:'secret-db'}});
  expect(JSON.stringify(f.run.mock.calls[0][0])).not.toContain('secret-jump');
  expect(f.create).not.toHaveBeenCalled();
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(f.config).toEqual(before);
  expect(f.registry.getStatuses()).toEqual({});
  expect(()=>f.registry.requireIdle(f.item.id)).not.toThrow();
});

it('checks exact action, mode, current provider version and input types even for a partial form',async()=>{
  for(const patch of [{id:'hidden'},{mode:'edit'},{version:'2.0.0'},{timeoutMs:999},{writes:['tenant']},
    {mode:'edit',id:'status'}]){
    const f=fixture();
    Object.assign(f.request,patch);
    expect((await f.invoke()).success).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
  }
  for(const patch of [{page:300},{region:'south'},{onlyWest:'v'},{notDeclared:false},{token:'bad'}]) {
    const f=fixture();
    Object.assign(f.config,{driverOptions:patch});
    expect((await f.invoke()).success).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
  }
  const f=fixture();
  Object.assign(f.request,{mode:'edit',id:'status'});
  f.config.driverOptions={region:'east'};
  f.run.mockResolvedValueOnce({success:true});
  expect((await f.invoke()).success).toBe(true);
});

it('rejects the whole response on invalid, hidden, unauthorized or sensitive output without returning driver errors',async()=>{
  const f=fixture();
  for(const raw of [
    {success:true,other:1},{success:false,message:'secret-db'},
    {success:true,message:'secret-driver'},{success:true,message:'label\nother'},{success:true,fieldValues:[]},
    ...[{page:0},{page:1,tenant:'a'},{region:'wrong'},{region:'east',onlyWest:'value'},
      {onlyWest:'x'},{region:'east',password:'bad'},{token:'secret-driver'},{page:'10'}]
      .map(fieldValues=>({success:true,fieldValues})),
  ]){
    f.run.mockResolvedValueOnce(raw as DriverActionResponse);
    const response=await f.invoke();
    expect(response.success).toBe(false);
    expect(response.fieldValues).toBeUndefined();
    expect(JSON.stringify(response)).not.toContain('secret-');
  }
  f.run.mockRejectedValueOnce(new Error('secret-driver'));
  expect(JSON.stringify(await f.invoke())).not.toContain('secret-');
  f.config.driverOptions={region:'west'};
  f.run.mockResolvedValueOnce({success:true,fieldValues:{onlyWest:'prefix secret-jump'}});
  expect((await f.invoke()).success).toBe(false);
  f.run.mockResolvedValueOnce({success:true,fieldValues:{onlyWest:'ok'}});
  expect((await f.invoke()).fieldValues).toEqual({onlyWest:'ok'});
});

it('closes an SSH tunnel that finishes opening after the form was cancelled',async()=>{
  const f=fixture();
  f.config.ssh.enabled=true;
  let connected!:()=>void;
  const started=new Promise<void>(resolve=>{connected=resolve;});
  let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  f.tunnel.mockImplementationOnce(async()=>{
    connected();
    await wait;
    return {localHost:'127.0.0.1',localPort:41111,close:f.close};
  });
  const pending=f.invoke();
  await started;
  f.cancel.abort();
  expect((await pending).success).toBe(false);
  release();
  await vi.waitFor(()=>expect(f.close).toHaveBeenCalledTimes(1));
  expect(f.run).not.toHaveBeenCalled();
  expect(f.registry.getStatuses()).toEqual({});
});

it('rejects a provider that changes during authorization before any operation runs',async()=>{
  const f=fixture();
  const authorize=f.plugins.authorize.bind(f.plugins);
  vi.spyOn(f.plugins,'authorize').mockImplementationOnce(async c=>{
    f.item.version='2.0.0';
    return authorize(c);
  });
  expect((await f.invoke()).success).toBe(false);
  expect(f.run).not.toHaveBeenCalled();
  expect(f.create).not.toHaveBeenCalled();
});

it.each(['timeout','cancel','lock','revoke','changed'])('drops %s replies and releases pending connection work',async reason=>{
  const f=fixture();
  f.config.ssh.enabled=true;
  f.item.connector!.profile.actions![0].timeoutMs=reason==='timeout'?70:2000;
  let complete!:(v:DriverActionResponse)=>void;
  let ready!:()=>void;
  const started=new Promise<void>(resolve=>{ready=resolve;});
  f.run.mockImplementationOnce(async()=>{ready();return new Promise(resolve=>{complete=resolve;});});
  const pending=f.invoke();
  await started;
  expect(()=>f.registry.requireIdle(f.item.id)).toThrow();
  if(reason==='cancel')f.cancel.abort();
  if(reason==='lock')await f.registry.disconnectAll();
  if(reason==='revoke'){f.item.enabled=false;await f.registry.disconnectUnavailable();}
  if(reason==='changed'){
    f.check.mockImplementation(()=>{throw Error('stale');});
    complete({success:true,fieldValues:{region:'east'}});
  }
  const res=await pending;
  expect(res.success).toBe(false);
  expect(res.fieldValues).toBeUndefined();
  if(reason==='timeout')expect(res.message).toContain('超时');
  if(reason!=='changed')expect(f.run.mock.calls[0][1].aborted).toBe(true);
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(()=>f.registry.requireIdle(f.item.id)).not.toThrow();
  complete({success:true,fieldValues:{region:'east'}});
  expect(f.registry.getStatuses()).toEqual({});
});
