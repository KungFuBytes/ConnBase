import {once} from 'node:events';
import {createServer,createConnection,type AddressInfo} from 'node:net';
import {afterEach,expect,it,vi} from 'vitest';
import {connectProxy,proxyForward} from '../src/main/drivers/proxyTransport';
// @ts-ignore Also used in packaged Electron tests
import {startProxy} from './fixtures/networkProxy.mjs';

const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{while(cleanup.length)await cleanup.pop()!();});
async function fixture(kind:string,options={}){
  const server=createServer(s=>{s.on('error',()=>s.destroy());s.write('banner');s.pipe(s);});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  cleanup.push(()=>new Promise(resolve=>server.close(()=>resolve())));
  const target={host:'db.internal.test',port:3306};
  const proxy=await startProxy(kind,(server.address() as AddressInfo).port,{...target,...options});
  cleanup.push(()=>proxy.close());
  const connect=(login=proxy.draft,ms=1000,signal=new AbortController().signal)=>connectProxy(login,target,ms,signal);
  return {proxy,connect,target};
}

for(const kind of ['socks5','http-connect']){
  for(const auth of [true,false])it(kind+' forwards a server greeting, uses remote DNS and tears down both sockets, auth='+auth,async()=>{
    const {proxy,target}=await fixture(kind,{auth});
    const stop=new AbortController();
    const tunnel=await proxyForward(proxy.draft,target,1500,stop.signal,vi.fn());
    cleanup.push(()=>tunnel.close());
    expect(tunnel.localHost).toBe('127.0.0.1');
    const socket=createConnection(tunnel.localPort,tunnel.localHost);
    socket.on('error',()=>socket.destroy());
    try{
      expect(String((await once(socket,'data'))[0])).toBe('banner');
      socket.write('local');
      expect(String((await once(socket,'data'))[0])).toBe('local');
      expect(proxy.attempts).toEqual([[target.host,target.port]]);
      await tunnel.close();
      await vi.waitFor(()=>expect(proxy.count()).toBe(0));
    }finally{socket.destroy();}
  });
  it(kind+' refuses a bad password, blocked target, timeout and cancellation without direct retry',async()=>{
    const {proxy,connect}=await fixture(kind);
    await expect(connect({...proxy.draft,password:'wrong'})).rejects.toMatchObject({code:'PROXY_AUTH'});
    expect(proxy.attempts).toHaveLength(0);
    const other=await fixture(kind,{behavior:'reject'});
    await expect(other.connect()).rejects.toMatchObject({code:'PROXY_TARGET'});
    const stall=await fixture(kind,{behavior:'stall'});
    await expect(stall.connect(undefined,60)).rejects.toMatchObject({code:'PROXY_TIMEOUT'});
    const stop=new AbortController();
    const pending=stall.connect(undefined,1000,stop.signal);
    stop.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(()=>expect(stall.proxy.count()).toBe(0));
  });
}
it('SOCKS5 refuses an unoffered authentication method',async()=>{
  const {proxy,connect}=await fixture('socks5',{behavior:'downgrade'});
  await expect(connect()).rejects.toMatchObject({code:'PROXY_AUTH'});
  expect(proxy.attempts).toHaveLength(0);
});
