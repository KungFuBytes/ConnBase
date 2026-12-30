import {connect,constants,sensitiveHeaders,type ClientHttp2Stream} from 'node:http2';
import {isIP} from 'node:net';
import {domainToASCII} from 'node:url';
import type {NetworkLogin} from '../../shared/types/network';
import {validEndpoint,validLayer,validSecrets} from '../storage/networkProfiles';

type Code='TUNNEL_AUTH'|'TUNNEL_TARGET'|'TUNNEL_TIMEOUT'|'TUNNEL_PROTOCOL'|'TUNNEL_CLOSED'|'TUNNEL_BUSY';
function fault(code:Code){
  return Object.assign(Error(code),{code});
}

// One TLS session and one duplex POST per local socket. Never forward the token to a redirect,
// an unverified origin, the connector, or a subsequent layer of the route.
export async function openHttpTunnel(login:NetworkLogin,target:{host:string;port:number},timeout:number,signal:AbortSignal){
  if(login.kind!=='http-tunnel'||!validLayer(login)||!validSecrets(login))throw fault('TUNNEL_AUTH');
  if(!validEndpoint(target.host,target.port)||target.host.includes('%'))throw fault('TUNNEL_TARGET');
  if(signal.aborted)throw fault('TUNNEL_CLOSED');
  const host=isIP(login.host)===6?'['+login.host+']':login.host;
  const origin='https://'+host+':'+login.port;
  const destination=isIP(target.host)?target.host:domainToASCII(target.host);
  if(destination!==target.host&&isIP(destination))throw fault('TUNNEL_TARGET');
  return new Promise<ClientHttp2Stream>((resolve,reject)=>{
    let session:ReturnType<typeof connect>;
    try {
      session=connect(origin,{rejectUnauthorized:true,minVersion:'TLSv1.2',settings:{enablePush:false},
        servername:isIP(login.host)?'':login.host,maxHeaderListPairs:32});
    }catch{reject(fault('TUNNEL_PROTOCOL'));return;}
    let opened=false,closed=false;
    const timer=setTimeout(()=>stop('TUNNEL_TIMEOUT'),timeout);
    const abort=()=>stop('TUNNEL_CLOSED');
    const failed=()=>stop('TUNNEL_PROTOCOL');
    function stop(code:Code){
      if(closed)return;
      closed=true;
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      session.destroy();
      if(!opened)reject(fault(code));
    }
    signal.addEventListener('abort',abort,{once:true});
    session.on('error',failed).once('close',failed);
    session.once('connect',()=>{
      if(closed||session.alpnProtocol!=='h2')return failed();
      try{
        const stream=session.request({
          ':method':'POST',':path':'/connbase/v1/database','content-type':'application/octet-stream',
          'authorization':'Bearer '+login.token,'x-connbase-host':destination,'x-connbase-port':String(target.port),
          [sensitiveHeaders]:['authorization','x-connbase-host','x-connbase-port']
        },{endStream:false});
        stream.on('error',failed).once('close',failed);
        stream.once('response',(headers,flags)=>{
          if(closed)return;
          const status=headers[':status'];
          if(status===401)return stop('TUNNEL_AUTH');
          if(status===403||status===502)return stop('TUNNEL_TARGET');
          if(status===429||status===503)return stop('TUNNEL_BUSY');
          if(status===504)return stop('TUNNEL_TIMEOUT');
          if(status!==200||(flags&constants.NGHTTP2_FLAG_END_STREAM)||headers['x-connbase-tunnel']!=='1'||headers['content-type']!=='application/octet-stream'||
            headers['content-encoding']!==undefined||stream.destroyed||stream.readableEnded)return failed();
          clearTimeout(timer);
          opened=true;
          resolve(stream);
        });
      }catch{failed();}
    });
  });
}
