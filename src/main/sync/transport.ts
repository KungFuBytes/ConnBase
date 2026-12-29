import {request} from 'node:https';
import {createHash} from 'node:crypto';
import {open,lstat} from 'node:fs/promises';
import type {SyncDestination} from '../../shared/types/sync';
import {maxBytes} from './envelope';

type Dav=Extract<SyncDestination,{kind:'webdav'}>;
export type RemoteFile={raw:string;etag?:string};
export interface SyncTransport<T=Dav> {
  read(dest:T,signal:AbortSignal):Promise<RemoteFile|undefined>;
  write(dest:T,signal:AbortSignal,raw:string,etag?:string):Promise<void>;
}
export const checksum=(text:string)=>createHash('sha256').update(text).digest('hex');
export class SyncRefusal extends Error{
  constructor(readonly reason:'credentials'|'remote',message:string){super(message);}
}
const changed='远端快照已变化。请先下载并核对，或更换新文件名。';
const incomplete='未能核实远端写入结果。请先下载并核对，勿直接重复上传。';
const failed='WebDAV 请求失败，请核对网络、证书和访问权限。';
const strong=(etag?:string)=>typeof etag==='string' && /^"[\x21\x23-\x7e]{0,510}"$/.test(etag);
const safe=(s:string,n:number)=>typeof s==='string' && !!s.trim() && s.length<=n && !/[\x00-\x1f\x7f]/.test(s);

export function davLocation(location:string){
  try{
    if(!safe(location,2048) || /[\s\\?#]/.test(location) || !/^https:\/\//.test(location))throw Error();
    const url=new URL(location);
    if(!url.hostname || url.username || url.password || !url.pathname.toLowerCase().endsWith('.cbsync') ||
      url.pathname.split('/').some(p=>/[/\\\x00-\x1f\x7f]/.test(decodeURIComponent(p))))throw Error();
    if(url.href.length>2048)throw Error();
    return url.href;
  }catch{throw Error('请填写 HTTPS 文件地址（以 .cbsync 结尾，无内嵌账号或查询参数）、用户名和应用密码。');}
}

export function davUrl(dest:Dav){
  if(!safe(dest.username,255) || dest.username.includes(':') || !safe(dest.secret,4096))
    throw Error('请核对 WebDAV 用户名和应用密码。');
  return davLocation(dest.url);
}

async function exchange(dest:Dav,signal:AbortSignal,body?:string,tag?:string):Promise<RemoteFile|undefined>{
  const url=davUrl(dest);
  signal.throwIfAborted();
  const sending=body!==undefined;
  if(sending && tag!==undefined && !strong(tag))throw Error('WebDAV 需要强 ETag 才能更新已有文件。');
  const timeout=AbortSignal.timeout(30000);
  const stop=AbortSignal.any([signal,timeout]);
  return new Promise((resolve,reject)=>{
    const failure=(msg:string)=>reject(Error(msg));
    const headers:Record<string,string>={
      authorization:'Basic '+Buffer.from(dest.username+':'+dest.secret).toString('base64'),
      'accept-encoding':'identity','cache-control':'no-store',
    };
    if(sending){
      headers['content-type']='application/octet-stream';
      headers['content-length']=String(Buffer.byteLength(body));
      if(tag)headers['if-match']=tag;
      else headers['if-none-match']='*';
    }
    const req=request(url,{method:sending?'PUT':'GET',headers,agent:false,signal:stop,rejectUnauthorized:true},res=>{
      const code=res.statusCode;
      const finish=(error?:string,reason?:'credentials'|'remote')=>{
        res.destroy();
        if(error && reason)reject(new SyncRefusal(reason,error));
        else if(error)failure(error);
        else resolve(undefined);
      };
      if(code===401||code===403)return finish('WebDAV 拒绝访问，请核对账户、应用密码和目录权限。','credentials');
      if(code===412||code===409)return finish(changed,'remote');
      if(code && code>=300 && code<400)return finish('WebDAV 地址发生跳转，请改用最终 HTTPS 地址。','remote');
      if(code===404&&!sending)return finish();
      if(code && code>=400 && code<500 && ![408,429].includes(code))return finish(failed,'remote');
      if(sending)return finish([200,201,204].includes(code??0)?undefined:incomplete);
      if(code!==200)return finish(failed);
      if(Number(res.headers['content-length'])>maxBytes)return finish('远端文件超过大小限制。','remote');
      const chunks:Buffer[]=[];
      let length=0;
      res.on('error',()=>failure(failed));
      res.on('data',(buf:Buffer)=>{
        length+=buf.length;
        if(length>maxBytes)return finish('远端文件超过大小限制。','remote');
        chunks.push(buf);
      });
      res.on('end',()=>{
        if(!res.complete)return failure(failed);
        const raw=Buffer.concat(chunks);
        if(!raw.length || !Buffer.from(raw.toString()).equals(raw))return finish('远端文件格式无效。','remote');
        resolve({raw:raw.toString(),etag:res.headers.etag});
      });
    });
    req.on('error',()=>failure(sending?incomplete:failed));
    req.end(body);
  });
}

export const webdav:SyncTransport={
  read:(dest,signal)=>exchange(dest,signal),
  async write(dest,signal,raw,tag){await exchange(dest,signal,raw,tag);},
};

export function requireTag(file:RemoteFile){
  if(!strong(file.etag))throw Error('远端服务需要强 ETag 才能更新已有文件。请使用新文件名。');
  return file.etag!;
}

export async function readFileTarget(path:string,sending:boolean,signal:AbortSignal){
  if(!path.toLowerCase().endsWith('.cbsync'))throw Error('请选择 .cbsync 文件。');
  const stat=await lstat(path).catch(e=>{
    if(e.code!=='ENOENT')throw Error('无法检查所选位置。');
  });
  signal.throwIfAborted();
  if(sending){
    if(stat)throw Error('请指定新文件名，已有文件不会被覆盖。');
    return;
  }
  if(!stat?.isFile()||stat.size>maxBytes)throw Error('请选择不超过 12 MiB 的普通快照文件。');
  const file=await open(path,'r').catch(()=>{throw Error('无法打开所选文件。');});
  try{
    const buf=Buffer.alloc(stat.size+1);
    let total=0;
    while(total<buf.length){
      signal.throwIfAborted();
      const {bytesRead}=await file.read(buf,total,buf.length-total);
      if(!bytesRead)break;
      total+=bytesRead;
    }
    if(total!==stat.size)throw Error();
    return {raw:new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,total))};
  }catch{throw Error('快照读取失败或已变化。');}
  finally{await file.close();}
}

export async function writeFileTarget(path:string,raw:string,signal:AbortSignal){
  signal.throwIfAborted();
  const file=await open(path,'wx',0o600).catch(()=>{throw Error('无法另存快照。请指定可写位置的新文件名。');});
  try{
    await file.writeFile(raw,{signal});
    await file.sync();
  }catch{throw Error('保存失败，新文件可能不完整，请勿用于恢复。');}
  finally{await file.close();}
}
