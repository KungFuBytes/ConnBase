import {randomBytes} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {connect,sensitiveHeaders} from 'node:http2';
import {PassThrough} from 'node:stream';
import {afterEach,expect,it,vi} from 'vitest';
import {connectProxy} from '../src/main/drivers/proxyTransport';
import {NetworkPath} from '../src/main/drivers/networkPath';
import {SshPool} from '../src/main/drivers/sshPool';
import type {NetworkLogin} from '../src/shared/types/network';
import {connectionFailure,networkFault} from '../src/main/drivers/connectionDiagnosis';
import type {ConnectionConfig} from '../src/shared/types/connection';

vi.mock('node:http2',async original=>({...await original<typeof import('node:http2')>(),connect:vi.fn()}));
const token=randomBytes(32).toString('hex');
const profile:NetworkLogin={name:'Private DB',env:'local',kind:'http-tunnel',host:'tunnel.test',port:443,
  auth:'token',username:'',token};
const target={host:'10.1.2.3',port:3306};
const open=(signal=new AbortController().signal,ms=3000)=>connectProxy(profile,target,ms,signal);
const accepted={':status':200,'content-type':'application/octet-stream','x-connbase-tunnel':'1'};
afterEach(()=>vi.clearAllMocks());

function fixture(alpnProtocol='h2'){
  const stream=new PassThrough();
  const session=Object.assign(new EventEmitter(),{alpnProtocol,request:vi.fn((_headers:any,_options:any)=>stream),
    destroy:vi.fn(()=>{stream.destroy();})});
  vi.mocked(connect).mockReturnValueOnce(session as unknown as ReturnType<typeof connect>);
  return {session,stream};
}
it('sends only the approved next hop on a verified duplex request and drops an established session on cancellation',async()=>{
  const {session,stream}=fixture();
  const stop=new AbortController();
  const result=open(stop.signal);
  expect(connect).toHaveBeenCalledWith('https://tunnel.test:443',expect.objectContaining({
    rejectUnauthorized:true,servername:'tunnel.test',minVersion:'TLSv1.2',settings:{enablePush:false}
  }));
  expect(session.request).not.toHaveBeenCalled();
  session.emit('connect');
  const [[headers,options]]=session.request.mock.calls;
  expect(headers[':path']).toBe('/connbase/v1/database');
  expect(headers[':method']).toBe('POST');
  expect(headers.authorization==='Bearer '+token).toBe(true);
  expect(headers[sensitiveHeaders]).toContain('authorization');
  expect([headers['x-connbase-host'],headers['x-connbase-port']]).toEqual([target.host,String(target.port)]);
  expect(options).toEqual({endStream:false});
  stream.emit('response',accepted);
  expect(await result).toBe(stream);
  stop.abort();
  expect(stream.destroyed).toBe(true);
  expect(session.destroy).toHaveBeenCalledOnce();
});
it.each([[401,'TUNNEL_AUTH'],[403,'TUNNEL_TARGET'],[429,'TUNNEL_BUSY'],[502,'TUNNEL_TARGET'],
  [504,'TUNNEL_TIMEOUT'],[307,'TUNNEL_PROTOCOL'],[200,'TUNNEL_PROTOCOL']] as const)(
  'rejects an unusable HTTP %i response without trusting a redirect or reflecting the gateway body',async(status,code)=>{
    const {session,stream}=fixture();
    const result=open();
    session.emit('connect');
    stream.emit('response',{':status':status,location:'https://other.test/',detail:token});
    await expect(result).rejects.toMatchObject({code,message:code});
    expect(connect).toHaveBeenCalledOnce();
    expect(stream.destroyed).toBe(true);
    const failure=connectionFailure({code,message:token},'connect',{} as ConnectionConfig);
    expect(failure.diagnostic).toMatchObject({stage:'route',code,hint:networkFault(code)});
    expect(JSON.stringify(failure)).not.toContain(token);
  });
it('refuses protocol downgrade, handshake errors and stalled or cancelled connections',async()=>{
  for(const event of ['connect','error','close','cancel','timeout']){
    const {session}=fixture('http/1.1');
    const stop=new AbortController();
    const result=open(stop.signal,60);
    if(event==='cancel')stop.abort();
    else if(event!=='timeout')session.emit(event,Error(token));
    const code=event==='cancel'?'TUNNEL_CLOSED':event==='timeout'?'TUNNEL_TIMEOUT':'TUNNEL_PROTOCOL';
    await expect(result).rejects.toMatchObject({code,message:code});
    session.emit('connect');
    expect(session.request).not.toHaveBeenCalled();
    expect(session.destroy).toHaveBeenCalledOnce();
  }
});
it('rejects a second tunnel or a test with a prefix before any outbound connection',async()=>{
  const hop={...profile,id:'a',revision:'b'};
  const pool=new SshPool();
  expect(()=>new NetworkPath(pool,[hop,hop],'local',2000)).toThrow(/第一跳/);
  const path=new NetworkPath(pool,[hop],'local',2000);
  await expect(path.probe(profile,target,new AbortController().signal)).rejects.toThrow(/第一跳/);
  expect(connect).not.toHaveBeenCalled();
});
it('does not reinterpret numeric host aliases or accept a closed or encoded success stream',async()=>{
  const login=(host:string)=>connectProxy(profile,{host,port:target.port},500,new AbortController().signal);
  await expect(login('127.1')).rejects.toMatchObject({code:'TUNNEL_TARGET'});
  expect(connect).not.toHaveBeenCalled();
  for(const end of [true,false]){
    const {session,stream}=fixture();
    const pending=open();
    session.emit('connect');
    stream.emit('response',end?accepted:{...accepted,'content-encoding':'gzip'},end?1:0);
    await expect(pending).rejects.toMatchObject({code:'TUNNEL_PROTOCOL'});
    expect(stream.destroyed).toBe(true);
  }
});
