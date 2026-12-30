import {lookup} from 'node:dns/promises';
import {request} from 'node:https';
import {BlockList,isIP} from 'node:net';
import type {PanelNetworkCommand,PanelNetworkResponse} from '../../../sdk';

const maxBytes=1024*1024;
// Only host-authored messages may cross the sandbox boundary. TLS/DNS errors can include private data.
class PolicyError extends Error {}
export function networkFailure(error:unknown){
  if(error instanceof PolicyError)return error.message;
  const code=(error as NodeJS.ErrnoException|null)?.code;
  if(code==='ENOTFOUND' || code==='EAI_AGAIN')return '请求失败，域名解析失败，请检查网络和域名';
  if(typeof code==='string' && /^(?:CERT_|ERR_TLS_CERT_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_|DEPTH_ZERO_SELF_SIGNED_|SELF_SIGNED_CERT_)/.test(code))
    return '请求失败，无法验证站点的 HTTPS 证书';
  return '请求失败，请检查网络和站点是否可用';
}
const special=new BlockList();
const globalV6=new BlockList();
globalV6.addSubnet('2000::',3,'ipv6');
// Conservative exclusions from the IANA special-purpose registries, including mapped and transition ranges.
for(const subnet of [
  '0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12',
  '192.0.0.0/24','192.0.2.0/24','192.31.196.0/24','192.52.193.0/24','192.88.99.0/24',
  '192.168.0.0/16','192.175.48.0/24','198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3',
  '2001::/23','2001:db8::/32','2002::/16','2620:4f:8000::/48','3fff::/20'
]){
  const [address,bits]=subnet.split('/');
  special.addSubnet(address,Number(bits),address.includes(':')?'ipv6':'ipv4');
}

export function isPublicAddress(address:string){
  if(address.includes('%'))return false;
  const family=isIP(address);
  if(family===4)return !special.check(address);
  return family===6 && globalV6.check(address,'ipv6') && !special.check(address,'ipv6');
}

async function resolvePublic(hostname:string,signal:AbortSignal){
  signal.throwIfAborted();
  let abort!:()=>void;
  const stop=new Promise<never>((_,reject)=>{
    abort=()=>reject(Error('cancelled'));
    signal.addEventListener('abort',abort,{once:true});
  });
  try{
    const addresses=await Promise.race([lookup(hostname,{all:true,verbatim:true}),stop]);
    if(!addresses.length || addresses.some(a=>isIP(a.address)!==a.family || !isPublicAddress(a.address)))
      throw new PolicyError('请求失败，域名解析结果为空或包含非公网地址，请检查 DNS 或代理设置');
    return addresses.find(a=>a.family===4)??addresses[0];
  }finally{signal.removeEventListener('abort',abort);}
}

// The caller has checked the exact origin and obtained user consent. Pin the inspected IP while
// retaining the original Host header, TLS server name and certificate checks. Never follow redirects.
export async function sendPanelRequest(command:PanelNetworkCommand,signal:AbortSignal):Promise<PanelNetworkResponse>{
  const url=new URL(command.url);
  const {address,family}=await resolvePublic(url.hostname,signal);
  signal.throwIfAborted();
  const post=command.method==='POST';
  return new Promise((resolve,reject)=>{
    const req=request(url,{
      signal,method:command.method,agent:false,family,servername:url.hostname,rejectUnauthorized:true,
      lookup:(_host,_options,done)=>done(null,address,family),
      headers:{Origin:'null','User-Agent':'ConnBase-Panel','Accept-Encoding':'identity',
        ...(post && {'Content-Type':'text/plain;charset=UTF-8','Content-Length':Buffer.byteLength(command.body)})}
    },response=>{
      const headers=response.headers,status=response.statusCode??0;
      const stop=(reason:string)=>{
        reject(new PolicyError('请求失败，'+reason));
        response.destroy();
      };
      const incomplete=()=>stop('响应不完整，请重试');
      const tooLarge=()=>stop('响应超过 1 MiB 限制');
      response.once('error',reject);
      response.once('aborted',incomplete);
      if(status<200)return incomplete();
      if(status>=300 && status<400)return stop('不允许重定向，请直接请求目标网址');
      if(headers['access-control-allow-origin']!=='*')return stop('站点未允许公开跨域读取');
      if(headers['content-encoding'] && headers['content-encoding']!=='identity')return stop('不支持压缩响应');
      if(command.method!=='HEAD' && Number(headers['content-length'])>maxBytes)return tooLarge();
      const type=headers['content-type']?.split(';')[0].trim()??'';
      const contentType=/^[a-z0-9.+-]{1,40}\/[a-z0-9.+-]{1,80}$/i.test(type)?type:'application/octet-stream';
      const chunks:Buffer[]=[];
      let total=0;
      response.on('data',(chunk:Buffer)=>{
        total+=chunk.length;
        if(total>maxBytes)return tooLarge();
        chunks.push(chunk);
      });
      response.once('end',()=>{
        if(!response.complete || signal.aborted)return incomplete();
        resolve({status,contentType,bytes:new Uint8Array(Buffer.concat(chunks,total))});
      });
    });
    req.once('error',reject);
    req.end(post?command.body:undefined);
  });
}
