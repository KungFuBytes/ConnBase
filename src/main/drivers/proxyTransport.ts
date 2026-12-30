import {request} from 'node:http';
import {createConnection,createServer,isIP,type Socket} from 'node:net';
import {domainToASCII} from 'node:url';
import {once} from 'node:events';
import type {ActiveSshTunnel} from '../../../sdk/driver';
import type {NetworkLogin} from '../../shared/types/network';
import {validEndpoint} from '../storage/networkProfiles';
import {openHttpTunnel} from './httpTunnel';

export type Endpoint={host:string;port:number};
type ProxyCode='PROXY_AUTH'|'PROXY_TARGET'|'PROXY_TIMEOUT'|'PROXY_PROTOCOL'|'PROXY_CLOSED';
const fault=(code:ProxyCode)=>Object.assign(Error(code),{code});

// Never resolve an internal database or next hop through the workstation's DNS.
function address(host:string){
  const family=isIP(host);
  if(family===4)return Buffer.from([1,...host.split('.').map(Number)]);
  if(family===6){
    const parts=new URL('http://['+host+']/').hostname.slice(1,-1).split('::');
    const words=(s:string)=>s?s.split(':').map(n=>parseInt(n,16)):[];
    const left=words(parts[0]),right=words(parts[1]);
    const bytes=Buffer.alloc(17);
    bytes[0]=4;
    left.forEach((n,i)=>bytes.writeUInt16BE(n,1+i*2));
    right.forEach((n,i)=>bytes.writeUInt16BE(n,17-2*(right.length-i)));
    return bytes;
  }
  const name=Buffer.from(domainToASCII(host),'ascii');
  return Buffer.concat([Buffer.from([3,name.length]),name]);
}

// Read only the SOCKS control frame. The database greeting may already follow it in the same packet.
function take(socket:Socket,n:number):Promise<Buffer>{
  return new Promise((resolve,reject)=>{
    const clear=()=>{socket.off('readable',read);socket.off('close',end);socket.off('end',end);};
    const end=()=>{clear();reject(fault('PROXY_PROTOCOL'));};
    const read=()=>{
      if(socket.destroyed || socket.readableEnded)return end();
      const buf=socket.read(n) as Buffer|null;
      if(!buf)return;
      clear();
      if(buf.length===n)resolve(buf);else reject(fault('PROXY_PROTOCOL'));
    };
    socket.on('readable',read).once('close',end).once('end',end);
    read();
  });
}

async function socks(login:NetworkLogin,target:Endpoint,signal:AbortSignal):Promise<Socket>{
  const socket=createConnection({host:login.host,port:login.port});
  const abort=()=>socket.destroy(fault('PROXY_CLOSED'));
  signal.addEventListener('abort',abort,{once:true});
  socket.on('error',()=>socket.destroy());
  try {
    await once(socket,'connect');
    const method=login.auth==='password'?2:0;
    socket.write(Buffer.from([5,1,method]));
    const selected=await take(socket,2);
    if(selected[0]!==5 || selected[1]!==method)throw fault('PROXY_AUTH');
    if(method===2){
      const username=Buffer.from(login.username),secret=Buffer.from(login.password??'');
      if(!username.length || username.length>255 || !secret.length || secret.length>255)throw fault('PROXY_AUTH');
      socket.write(Buffer.concat([Buffer.from([1,username.length]),username,Buffer.from([secret.length]),secret]));
      const result=await take(socket,2);
      if(result[0]!==1 || result[1]!==0)throw fault('PROXY_AUTH');
    }
    const port=Buffer.alloc(2);
    port.writeUInt16BE(target.port);
    socket.write(Buffer.concat([Buffer.from([5,1,0]),address(target.host),port]));
    const [version,reply,reserved,type]=await take(socket,4);
    if(version!==5 || reserved!==0)throw fault('PROXY_PROTOCOL');
    if(reply!==0)throw fault('PROXY_TARGET');
    const length=type===1?4:type===4?16:type===3?(await take(socket,1))[0]:0;
    if(!length)throw fault('PROXY_PROTOCOL');
    await take(socket,length+2);
    return socket;
  } catch(error){
    socket.destroy();
    throw error;
  } finally {
    signal.removeEventListener('abort',abort);
  }
}

function httpConnect(login:NetworkLogin,target:Endpoint,signal:AbortSignal):Promise<Socket>{
  const host=isIP(target.host)===6?'['+target.host+']':domainToASCII(target.host);
  const path=host+':'+target.port;
  const headers:Record<string,string>={Host:path};
  if(login.auth==='password'){
    headers['Proxy-Authorization']='Basic '+Buffer.from(login.username+':'+login.password).toString('base64');
  }
  return new Promise((resolve,reject)=>{
    const req=request({method:'CONNECT',host:login.host,port:login.port,path,headers,signal,
      agent:false,maxHeaderSize:16384});
    req.on('error',reject);
    req.once('connect',(response,socket,head)=>{
      socket.on('error',()=>socket.destroy());
      const status=response.statusCode??0;
      if(status<200 || status>=300){
        socket.destroy();
        reject(fault(status===407?'PROXY_AUTH':'PROXY_TARGET'));
        return;
      }
      socket.pause();
      if(head.length)socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}

export async function connectProxy(login:NetworkLogin,target:Endpoint,timeout:number,signal:AbortSignal){
  if(login.kind==='http-tunnel')return openHttpTunnel(login,target,timeout,signal);
  if(!validEndpoint(target.host,target.port) || !validEndpoint(login.host,login.port))throw fault('PROXY_TARGET');
  if(!['socks5','http-connect'].includes(login.kind) || !['none','password'].includes(login.auth) ||
    (login.auth==='password' && (!login.username || !login.password)))throw fault('PROXY_PROTOCOL');
  signal.throwIfAborted();
  const timer=AbortSignal.timeout(timeout);
  const cancel=AbortSignal.any([signal,timer]);
  try {
    const socket=await (login.kind==='socks5'?socks:httpConnect)(login,target,cancel);
    if(cancel.aborted){socket.destroy();throw fault('PROXY_CLOSED');}
    return socket;
  } catch(error){
    if(signal.aborted)throw fault('PROXY_CLOSED');
    if(timer.aborted)throw fault('PROXY_TIMEOUT');
    if(error instanceof Error && ['PROXY_AUTH','PROXY_TARGET'].includes(error.message))throw error;
    throw fault('PROXY_PROTOCOL');
  }
}

/** A dedicated loopback port per destination. The proxy sees only its own login and the next address. */
export async function proxyForward(login:NetworkLogin,target:Endpoint,timeout:number,signal:AbortSignal,
  onLost:()=>void):Promise<ActiveSshTunnel>{
  signal.throwIfAborted();
  const sockets=new Set<Socket>();
  const stop=new AbortController();
  let closing:Promise<void>|undefined;
  const server=createServer({pauseOnConnect:true},socket=>{
    if(stop.signal.aborted){socket.destroy();return;}
    sockets.add(socket);
    const request=new AbortController();
    const cancel=AbortSignal.any([stop.signal,request.signal]);
    socket.on('error',()=>socket.destroy()).once('close',()=>{
      sockets.delete(socket);
      request.abort();
    });
    void connectProxy(login,target,timeout,cancel).then(remote=>{
      if(socket.destroyed || cancel.aborted){remote.destroy();return;}
      // A server-side disconnect leaves no authenticated session to authorize further work.
      // An intentional close by the local adapter only releases this socket.
      let ended=false;
      const remoteEnd=()=>{
        if(!ended && !socket.destroyed && !socket.readableEnded && !cancel.aborted){
          ended=true;
          onLost();
        }
      };
      remote.once('end',remoteEnd).once('error',remoteEnd);
      if(login.kind==='http-tunnel')remote.once('close',remoteEnd);
      socket.once('close',()=>remote.destroy());
      remote.once('close',()=>socket.destroy());
      socket.pipe(remote).pipe(socket);
    },error=>{
      if(!cancel.aborted)fail(error);
      socket.destroy();
    });
  });
  const close=()=>{
    if(closing)return closing;
    signal.removeEventListener('abort',abort);
    stop.abort();
    for(const socket of sockets)socket.destroy();
    closing=new Promise<void>(resolve=>server.listening?server.close(()=>resolve()):resolve());
    return closing;
  };
  const tunnel:ActiveSshTunnel={localHost:'127.0.0.1',localPort:0,close};
  function fail(error:Error){
    if(stop.signal.aborted)return;
    tunnel.failure=error;
    void close();
    if(tunnel.localPort)onLost();
  }
  const abort=()=>fail(fault('PROXY_CLOSED'));
  signal.addEventListener('abort',abort,{once:true});
  server.on('error',()=>fail(fault('PROXY_PROTOCOL')));
  try{
    server.listen(0,tunnel.localHost);
    await once(server,'listening');
    if(stop.signal.aborted){server.close();throw fault('PROXY_CLOSED');}
    const endpoint=server.address();
    if(!endpoint || typeof endpoint==='string')throw fault('PROXY_PROTOCOL');
    tunnel.localPort=endpoint.port;
    return tunnel;
  }catch(error){
    await close();
    throw error;
  }
}
