import {request} from 'node:https';
import {createHmac,createHash} from 'node:crypto';
import {unzipSync,zipSync} from 'fflate';
import type {S3Destination} from '../../shared/types/sync';
import {maxBytes} from './envelope';
import {s3Target,s3Url} from './s3';
import {SyncRefusal,requireTag,type SyncTransport} from './transport';

type Method='HEAD'|'GET'|'PUT';
export interface S3Call {
  method:Method;
  url:string;
  headers:Record<string,string>;
  body?:Buffer;
}
type Result={status:number;etag?:string;body?:Buffer};
export type S3Exchange=(call:S3Call,signal:AbortSignal)=>Promise<Result>;
export interface S3Transport extends SyncTransport<S3Destination>{
  test(d:S3Destination,signal:AbortSignal):Promise<void>;
}

const zipEntry='workspace.cbsync';
const limit=maxBytes+256;
const invalid='S3 快照文件格式无效或超过大小限制。';
const failure='S3 请求失败，请检查地址、网络和 TLS 证书。';
const uncertain='S3 写入结果未确认。请先核对远端对象，勿直接重复上传。';
const archive=(raw:Buffer)=>Buffer.from(zipSync({[zipEntry]:raw},{level:0,mtime:new Date(2000,0,1)}));

function unpack(data:Buffer,zip:boolean){
  if(zip){
    try{
      // Accept only our single stored (already encrypted) member. No extraction to disk.
      let count=0;
      const files=unzipSync(data,{filter:f=>{
        if(++count!==1||f.name!==zipEntry||f.compression!==0||!f.size||f.size>maxBytes||f.originalSize!==f.size)throw Error();
        return true;
      }});
      const bytes=Buffer.from(files[zipEntry]);
      if(count!==1||!archive(bytes).equals(data))throw Error();
      data=bytes;
    }catch{throw new SyncRefusal('remote','仅支持当前 ConnBase 导出的单文件加密快照 ZIP。');}
  }
  if(!data.length||data.length>maxBytes||!Buffer.from(data.toString()).equals(data))throw new SyncRefusal('remote',invalid);
  return data.toString();
}

const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
const mac=(key:string|Buffer,s:string)=>createHmac('sha256',key).update(s).digest();

// S3 Signature Version 4, header authentication. The object path is already encoded once.
function signed(d:S3Destination,method:Method,body?:Buffer,tag?:string):S3Call{
  const url=s3Url(d,method==='HEAD'),target=new URL(url);
  const stamp=new Date().toISOString().replace(/[-:]|\.\d{3}/g,'');
  const day=stamp.slice(0,8),region=s3Target(d).region;
  const scope=[day,region,'s3','aws4_request'].join('/');
  const digest=hash(body??'');
  const headers:Record<string,string>={'host':target.host,'x-amz-content-sha256':digest,'x-amz-date':stamp};
  if(d.sessionToken)headers['x-amz-security-token']=d.sessionToken;
  if(body){
    headers['content-type']=d.objectKey.endsWith('.zip')?'application/zip':'application/octet-stream';
    headers['content-length']=String(body.length);
    if(tag!==undefined)headers['if-match']=requireTag({raw:'',etag:tag});
    else headers['if-none-match']='*';
  }
  const names=Object.keys(headers).sort();
  const list=names.join(';');
  const canonical=[method,target.pathname,'',...names.map(k=>k+':'+headers[k]),'',list,digest].join('\n');
  const text=['AWS4-HMAC-SHA256',stamp,scope,hash(canonical)].join('\n');
  const key=mac(mac(mac(mac('AWS4'+d.secret,day),region),'s3'),'aws4_request');
  try{
    headers.authorization='AWS4-HMAC-SHA256 Credential='+d.accessKeyId+'/'+scope+
      ', SignedHeaders='+list+', Signature='+mac(key,text).toString('hex');
  }finally{key.fill(0);}
  return {method,headers,url,body};
}

const exchange:S3Exchange=({url,headers,method,body},signal)=>{
  const stop=AbortSignal.any([signal,AbortSignal.timeout(30000)]);
  return new Promise((resolve,reject)=>{
    const fail=()=>reject(Error(method==='PUT'?uncertain:failure));
    const req=request(url,{method,agent:false,rejectUnauthorized:true,signal:stop,
      headers:{...headers,'accept-encoding':'identity','cache-control':'no-store'}},res=>{
      const status=res.statusCode??0,etag=res.headers.etag;
      res.on('error',fail);
      if(method!=='GET'||(status!==200&&status!==404)){
        resolve({status,etag});res.destroy();return;
      }
      const bound=status===404?8192:limit;
      const chunks:Buffer[]=[];
      const tooLarge=()=>{reject(new SyncRefusal('remote',invalid));res.destroy();};
      if(Number(res.headers['content-length'])>bound)return tooLarge();
      let size=0;
      res.on('data',(chunk:Buffer)=>{
        size+=chunk.length;
        if(size>bound)return tooLarge();
        chunks.push(chunk);
      });
      res.on('end',()=>res.complete?resolve({status,etag,body:Buffer.concat(chunks)}):fail());
    });
    req.on('error',fail);
    req.end(body);
  });
};

export function makeS3Transport(http:S3Exchange=exchange):S3Transport{
  async function call(d:S3Destination,method:Method,signal:AbortSignal,body?:Buffer,tag?:string){
    signal.throwIfAborted();
    const req=signed(d,method,body,tag);
    let response:Result;
    try{response=await http(req,signal);}
    catch(error){
      if(error instanceof SyncRefusal)throw error;
      throw Error(method==='PUT'?uncertain:failure);
    }
    signal.throwIfAborted();
    const {status}=response;
    if(status===200)return response;
    if(status===404&&method==='GET'&&!response.body?.includes('<Code>NoSuchBucket</Code>'))return undefined;
    if(status===401||status===403)throw new SyncRefusal('credentials','S3 拒绝访问，请核对密钥、令牌有效期、签名区域和存储桶权限。');
    if(status===412||status===409)throw new SyncRefusal('remote','S3 对象已变化，已停止写入。请先恢复并核对。');
    if(status>=300&&status<400)throw new SyncRefusal('remote','S3 地址发生跳转，请核对区域和最终服务地址。');
    if(status===404)throw new SyncRefusal('remote','找不到 S3 存储桶或对象，请核对地址。');
    if(status>=400&&status<500&&status!==429&&status!==408)
      throw new SyncRefusal('remote','S3 请求被拒绝，请核对区域、系统时间、对象键和条件写入支持。');
    throw Error(method==='PUT'?uncertain:failure);
  }
  return {
    async test(d,signal){await call(d,'HEAD',signal);},
    async read(d,signal){
      const result=await call(d,'GET',signal);
      if(!result)return undefined;
      if(!result.body||result.body.length>limit)throw new SyncRefusal('remote',invalid);
      return {raw:unpack(result.body,d.objectKey.endsWith('.zip')),etag:result.etag};
    },
    async write(d,signal,raw,tag){
      if(!raw||Buffer.byteLength(raw)>maxBytes)throw Error(invalid);
      const bytes=Buffer.from(raw);
      await call(d,'PUT',signal,d.objectKey.endsWith('.zip')?archive(bytes):bytes,tag);
    },
  };
}
