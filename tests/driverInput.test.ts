import {expect,it,vi} from 'vitest';
import {ConnectionRegistry} from '../src/main/drivers/registry';
import {PluginHost} from '../src/main/plugins/pluginHost';
import type {LocalTool} from '../src/shared/types/localTools';
import type {ConnectionConfig,DriverInputHost,DriverInputSpec} from '../src/shared/types/connection';
import type {DesktopInput} from '../src/main/drivers/driverInput';
import type {SqlAdapter} from '../sdk/adapter';

const otp:DriverInputSpec={kind:'secret',prompt:'请输入一次性验证码',timeoutMs:4000};
const account:DriverInputSpec={kind:'choice',prompt:'选择账号',choices:[{label:'分析员',value:'analyst'},{label:'访客',value:'guest'}]};
const answer='627315';

function fixture(){
  const item:LocalTool={id:'example.challenge',version:'1.0.0',minAppVersion:'2.0.0-beta.4',
    name:'交互驱动',description:'测试',author:'测试',enabled:true,filter:{},
    connector:{driver:'example',defaultPort:7330,
      profile:{kind:'sql',transport:'tcp',accentColor:'#333333',capabilities:['connection.input']}}};
  const config:ConnectionConfig={type:'example',id:'one',name:'测试连接',env:'dev',host:'private.invalid',port:7330,
    connectorId:item.id,connectorSource:'local',createdAt:'',updatedAt:'',password:'private-password',username:'internal-user',
    ssl:{enabled:false,rejectUnauthorized:true},ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'}};
  const plugins=new PluginHost();
  const installed={list:()=>[item],driverSource:()=>Buffer.alloc(0),assertRunnable:async()=>{}};
  plugins.attach(installed);
  const disconnect=vi.fn(async()=>{});
  const ping=vi.fn(async()=>({version:answer,latencyMs:2}));
  const connect=vi.fn(async (_signal?:AbortSignal,host?:DriverInputHost)=>{
    expect(await host!.requestInput(otp)).toBe(answer);
    expect(await host!.requestInput(account)).toBe('analyst');
  });
  const adapter={kind:'sql',connect,disconnect,ping} as unknown as SqlAdapter;
  vi.spyOn(plugins,'load').mockReturnValue({createAdapter:()=>adapter});
  const input=vi.fn<DesktopInput>(async q=>q.spec.kind==='choice'?'analyst':answer);
  const registry=new ConnectionRegistry(plugins);
  return {registry,item,config,disconnect,ping,connect,input};
}

it('asks only during a signed desktop test or connection and excludes challenge answers from status',async()=>{
  const f=fixture();
  for(const intent of ['test','connect']){
    const result=intent==='test'?await f.registry.testConnection(f.config,{input:f.input}):
      await f.registry.connect(f.config,f.input);
    if('success' in result)expect(result.success).toBe(true);
    else expect(result.status).toBe('connected');
    expect(JSON.stringify(result)).not.toContain(answer);
    const [question]=f.input.mock.calls.at(-2)!;
    expect(question).toMatchObject({connectorId:f.item.id,connectorName:f.item.name,connectionName:f.config.name,
      env:'dev',intent,spec:otp});
    expect(JSON.stringify(question)).not.toMatch(/private|internal-user|627315|password/);
    await expect(f.connect.mock.calls.at(-1)![1]!.requestInput(otp)).rejects.toThrow();
  }
  expect(f.input).toHaveBeenCalledTimes(4);
  expect(JSON.stringify(f.registry.getStatuses())).not.toContain(answer);
  await f.registry.disconnectAll();
  expect(f.disconnect).toHaveBeenCalledTimes(2);
});

it.each(['cancel','timeout','headless','invalid','missing declaration','revoked','unawaited','concurrent'])(
  'ends the attempt on %s even when the connector ignores its rejection',async cause=>{
    const f=fixture();
    if(cause==='missing declaration')f.item.connector!.profile.capabilities=[];
    f.connect.mockImplementationOnce(async(_signal,host)=>{
      if(cause==='unawaited'){void host!.requestInput(otp);return;}
      try{
        const p=host!.requestInput({...otp,timeoutMs:cause==='timeout'?60:4000});
        if(cause==='concurrent')await Promise.all([p,host!.requestInput(account)]);
        else await p;
      }catch { /* The host still has to reject the connection. */ }
    });
    f.input.mockImplementation(async()=>{
      if(cause==='timeout'||cause==='unawaited'||cause==='concurrent')return new Promise(()=>{});
      if(cause==='revoked')f.item.enabled=false;
      return cause==='invalid'?'a\nb':cause==='cancel'?null:answer;
    });
    const result=await f.registry.connect(f.config,cause==='headless'?undefined:f.input);
    expect(result.status).not.toBe('connected');
    if(cause==='timeout')expect(result.error).toContain('超时');
    if(cause==='headless')expect(result.error).toContain('桌面');
    expect(f.registry.getStatuses()).toEqual({});
    expect(f.ping).not.toHaveBeenCalled();
    expect(f.disconnect).toHaveBeenCalledTimes(1);
  });

it('rejects malformed questions, reflected credentials and unauthorized choices',async()=>{
  for(const bad of [{...otp,kind:'html'},{...otp,prompt:'private-password'},{...otp,prompt:'  '},
    {...otp,timeoutMs:0},{...otp,timeoutMs:300001},{...otp,default:answer},{...otp,title:'a\nb'},
    {...account,choices:[]},{...account,choices:[{label:'a',value:'a'},{label:'b',value:'a'}]}]){
    const f=fixture();
    f.connect.mockImplementationOnce(async(_signal,host)=>{await host!.requestInput(bad as DriverInputSpec);});
    expect((await f.registry.testConnection(f.config,{input:f.input})).success).toBe(false);
    expect(f.input).not.toHaveBeenCalled();
  }
  const f=fixture();
  f.input.mockResolvedValueOnce(answer).mockResolvedValueOnce('unlisted');
  expect((await f.registry.connect(f.config,f.input)).status).toBe('error');
});

it('cancels the outstanding question on lock or explicit test cancellation, including an unresponsive adapter',async()=>{
  for(const action of ['lock','cancel']){
    const f=fixture();
    let ready!:()=>void;
    const waiting=new Promise<void>(resolve=>{ready=resolve;});
    f.input.mockImplementation(async()=>{ready();return new Promise(()=>{});});
    f.connect.mockImplementationOnce(async(_signal,host)=>{
      try {await host!.requestInput(otp);} catch {}
      return new Promise(()=>{});
    });
    const pending=f.registry.testConnection(f.config,{input:f.input,requestId:'r1'});
    await waiting;
    if(action==='lock')await f.registry.disconnectAll();
    else f.registry.cancelTest('r1');
    expect((await pending).success).toBe(false);
    expect(f.input.mock.calls[0][1].aborted).toBe(true);
    expect(f.disconnect).toHaveBeenCalledOnce();
  }
});
