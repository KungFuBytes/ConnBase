import {createConnection,createServer,type Server,type Socket} from 'node:net';
import {networkInterfaces} from 'node:os';
import type {ActiveSshTunnel} from '../../../sdk/driver';
import type {SshForward} from '../../shared/types/connection';
import {privateAddress} from '../../shared/utils/sshForward';

type Lan=NonNullable<SshForward['lan']>;
export type ApproveLan=(lan:Lan,port:number,signal:AbortSignal)=>Promise<boolean>;
export type ForwardPolicy=ApproveLan|'internal';
export interface PublishedForward {
  endpoint:{port:number;lan?:Lan};
  readonly failure?:Error;
  stop():void;
}

const loopback='127.0.0.1';
const failure=(code:string)=>Object.assign(Error(code),{code});

function networks(){
  let entries:ReturnType<typeof networkInterfaces>;
  try{entries=networkInterfaces();}catch{return [];}
  return Object.values(entries).flatMap(rows=>rows??[]).filter(
    row=>row.family==='IPv4'&&!row.internal&&privateAddress(row.address)
  );
}
export function lanAddresses(){
  return [...new Set(networks().map(row=>row.address))].sort();
}
const bits=(ip:string)=>ip.split('.').reduce((v,n)=>(v<<8)+Number(n),0)>>>0;

export function matchesNetwork(lan:Lan,rows:ReadonlyArray<{address:string;netmask:string}>){
  if(!privateAddress(lan.address)||!privateAddress(lan.peer)||rows.some(row=>row.address===lan.peer))return false;
  const matches=rows.filter(row=>row.address===lan.address);
  if(matches.length!==1)return false;
  const mask=bits(matches[0].netmask),peer=bits(lan.peer);
  if((~mask&(~mask+1))!==0)return false;
  const host=peer&~mask;
  return mask!==0&&(peer&mask)===(bits(lan.address)&mask)&&host!==0&&host!==~mask;
}

export function allowPeer(lan:Lan,peer:string|undefined,local:string|undefined){
  return peer===lan.peer&&local===lan.address&&matchesNetwork(lan,networks());
}

/** Publish an already authenticated, connection-specific loopback channel. The SSH provider
 * retains its private listener. Only the host can approve and publish additional ports. */
export async function publishForward(spec:SshForward,tunnel:ActiveSshTunnel,signal:AbortSignal,
  active:()=>boolean,lost:()=>void,approve?:ApproveLan):Promise<PublishedForward>{
  const {localHost,localPort}=tunnel;
  if(localHost!==loopback||!Number.isInteger(localPort)||localPort<1||localPort>65535)throw failure('SSH_LISTENER');
  const port=spec.port??localPort,lan=spec.lan&&{...spec.lan};
  signal.throwIfAborted();
  if(lan){
    if(!matchesNetwork(lan,networks()))throw failure('SSH_LAN_ADDRESS');
    if(!approve||!await approve({...lan},port,signal))throw failure('SSH_LAN_DECLINED');
    signal.throwIfAborted();
    if(!matchesNetwork(lan,networks()))throw failure('SSH_LAN_ADDRESS');
  }
  const servers:Server[]=[],sockets=new Set<Socket>();
  let stopped=false,error:Error|undefined,watch:NodeJS.Timeout|undefined;
  const stop=()=>{
    if(stopped)return;
    stopped=true;
    clearInterval(watch);
    signal.removeEventListener('abort',stop);
    for(const server of servers)server.close();
    for(const socket of sockets)socket.destroy();
    sockets.clear();
  };
  const fail=(code:string)=>{
    if(stopped)return;
    error=failure(code);
    stop();
    lost();
  };
  const current=()=>!stopped&&!signal.aborted&&!tunnel.failure&&active();
  const accept=(client:Socket,external:boolean)=>{
    client.on('error',()=>client.destroy());
    if(!current()||sockets.size>=64||!(external?lan&&allowPeer(lan,client.remoteAddress,client.localAddress):
       client.remoteAddress===loopback&&client.localAddress===loopback)){
      client.destroy();
      return;
    }
    const upstream=createConnection({host:loopback,port:localPort});
    sockets.add(client);sockets.add(upstream);
    const end=()=>{
      client.destroy();upstream.destroy();
      sockets.delete(client);sockets.delete(upstream);
    };
    client.once('close',end);
    upstream.once('close',end).once('error',end).once('connect',()=>{
      if(!current()){end();return;}
      client.pipe(upstream).pipe(client);
    });
  };
  const bind=(host:string)=>new Promise<void>((resolve,reject)=>{
    const server=createServer({pauseOnConnect:true},socket=>accept(socket,host!==loopback));
    servers.push(server);
    const failed=(err:NodeJS.ErrnoException)=>reject(failure(err.code==='EADDRINUSE'?'SSH_PORT_BUSY':'SSH_BIND'));
    server.once('error',failed);
    server.listen({host,port,exclusive:true},()=>{
      server.off('error',failed);
      server.on('error',()=>fail('SSH_BIND'));
      resolve();
    });
  });
  try{
    if(port!==localPort)await bind(loopback);
    signal.throwIfAborted();
    if(lan){
      if(!matchesNetwork(lan,networks()))throw failure('SSH_LAN_ADDRESS');
      await bind(lan.address);
      watch=setInterval(()=>{if(!matchesNetwork(lan,networks()))fail('SSH_LAN_ADDRESS');},2000).unref();
    }
    if(error)throw error;
    signal.throwIfAborted();
    signal.addEventListener('abort',stop,{once:true});
    return {endpoint:{port,lan},get failure(){return error;},stop};
  }catch(e){stop();throw e;}
}
