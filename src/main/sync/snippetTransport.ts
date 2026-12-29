import {request} from 'node:https';
import type {SnippetDestination,SnippetProvider} from '../../shared/types/sync';
import {maxBytes} from './envelope';
import {instanceUrl,validId} from './snippetProfiles';

type Method='GET'|'POST'|'PATCH'|'PUT';
type Call={method:Method;url:string;headers:Record<string,string>;body?:string};
export type SnippetHttp=(call:Call,signal:AbortSignal)=>Promise<string>;
export interface SnippetTransport {
  read(d:SnippetDestination,signal:AbortSignal):Promise<string>;
  write(d:SnippetDestination,signal:AbortSignal,raw:string):Promise<string>;
}

const filename='connbase-sync.json';
const title='ConnBase encrypted workspace';
const limit=maxBytes+512*1024;
const invalid='无法核对片段编号、可见性或文件清单。仅支持 ConnBase 创建的非公开单文件片段。';
const failure='无法访问片段服务，请检查网络、TLS 证书、地址和令牌权限。';
const uncertain='片段写入结果未确认。请先在服务端核对，勿重复提交。';
const oversized='片段超过允许大小，请减少收藏 SQL 或使用加密文件。';

function readError(code:number){
  if(code===401||code===403)return '服务拒绝访问，请检查令牌、授权范围和请求限额。';
  if(code===404)return '片段不存在或无权访问，请核对地址与片段 ID。';
  if(code===413)return oversized;
  if(code===429)return '请求过于频繁，请稍后再试。';
  if(code>=300&&code<400)return '片段接口发生跳转，已停止请求。请核对服务地址。';
  return failure;
}

// No cookie jar, redirect, authentication in query strings, or provider text in errors.
const exchange:SnippetHttp=async({url,method,headers,body},signal)=>{
  signal.throwIfAborted();
  const writing=method!=='GET';
  const stop=AbortSignal.any([signal,AbortSignal.timeout(30000)]);
  return new Promise((resolve,reject)=>{
    const fail=(message=writing?uncertain:failure)=>reject(Error(message));
    const req=request(url,{method,headers,agent:false,rejectUnauthorized:true,signal:stop},res=>{
      const code=res.statusCode??0;
      if(code!==200 && !(method==='POST' && code===201)){
        res.destroy();return fail(writing&&code>=500?uncertain:readError(code));
      }
      if(Number(res.headers['content-length'])>limit){res.destroy();return fail(oversized);}
      const chunks:Buffer[]=[];
      let size=0;
      res.on('error',()=>fail());
      res.on('data',(chunk:Buffer)=>{
        size+=chunk.length;
        if(size>limit){res.destroy();fail(oversized);return;}
        chunks.push(chunk);
      });
      res.on('end',()=>{
        if(!res.complete||!size)return fail();
        try{resolve(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}
        catch{fail();}
      });
    });
    req.on('error',()=>fail());
    req.end(body);
  });
};

function route(d:SnippetDestination){
  const instance=instanceUrl(d.provider,d.instance);
  if(d.id!==''&&!validId(d.provider,d.id))throw Error('片段 ID 无效。');
  const base=d.provider==='github'?'https://api.github.com/gists':d.provider==='gitee'?
    'https://gitee.com/api/v5/gists':instance+'/api/v4/snippets';
  return base+(d.id?'/'+d.id:'');
}

type RecordValue=Record<string,unknown>;
function object(v:unknown):v is RecordValue{return !!v&&typeof v==='object'&&!Array.isArray(v);}
function metadata(d:SnippetDestination,raw:string,creating=false){
  let value:unknown;
  try{value=JSON.parse(raw);}catch{throw Error(invalid);}
  if(creating&&d.provider==='gitee'&&Array.isArray(value)&&value.length===1)value=value[0];
  if(!object(value))throw Error(invalid);
  const id=d.provider==='gitlab'&&Number.isSafeInteger(value.id)?String(value.id):value.id;
  if(typeof id!=='string'||!validId(d.provider,id)||d.id&&d.id!==id)throw Error(invalid);
  if(d.provider==='gitlab'){
    if(value.visibility!=='private'||value.project_id!==null)throw Error(invalid);
  }else if(value.public!==false)throw Error(invalid);
  return {id,value};
}

function payload(provider:SnippetProvider,update:boolean,content:string){
  if(provider==='gitlab'){
    const file={file_path:filename,content};
    return update?{files:[{...file,action:'update'}]}:{title,visibility:'private',files:[file]};
  }
  const files={[filename]:{content}};
  return update?{files}:{files,description:title,public:false};
}

function githubRawUrl(meta:RecordValue,file:RecordValue,id:string){
  const login=object(meta.owner)?meta.owner.login:undefined;
  if(typeof login!=='string'||!/^[A-Za-z0-9-]{1,39}$/.test(login)||typeof file.raw_url!=='string')throw Error(invalid);
  const prefix='https://gist.githubusercontent.com/'+login+'/'+id+'/raw/';
  const url=file.raw_url;
  if(!url.startsWith(prefix)||!/^[a-f0-9]{40}\/connbase-sync[.]json$/.test(url.slice(prefix.length)))throw Error(invalid);
  return url;
}

export function makeSnippetTransport(http:SnippetHttp=exchange):SnippetTransport{
  const call=(d:SnippetDestination,method:Method,signal:AbortSignal,raw=false,body?:string)=>{
    signal.throwIfAborted();
    const headers:Record<string,string>={'user-agent':'ConnBase','accept-encoding':'identity',
      'cache-control':'no-store',accept:raw?'text/plain':'application/json'};
    if(d.provider==='gitlab')headers['private-token']=d.token;
    else headers.authorization='Bearer '+d.token;
    if(body){headers['content-type']='application/json';headers['content-length']=String(Buffer.byteLength(body));}
    return http({url:route(d)+(raw?'/raw':''),method,headers,body},signal);
  };
  return {
    async read(d,signal){
      if(!d.id)throw Error('请填写片段 ID。');
      const {id,value}=metadata(d,await call(d,'GET',signal));
      const files=value.files;
      let raw:unknown;
      if(d.provider==='gitlab'){
        if(files!==undefined?(!Array.isArray(files)||files.length!==1||files[0]?.path!==filename):value.file_name!==filename)
          throw Error(invalid);
        raw=await call(d,'GET',signal,true);
      }else{
        if(!object(files)||value.truncated===true||Object.keys(files).length!==1)throw Error(invalid);
        const file=files[filename];
        if(!object(file)||file.filename!==undefined&&file.filename!==filename)throw Error(invalid);
        if(file.truncated===true){
          if(d.provider!=='github')throw Error('服务返回了截断的快照，请使用完整文件。');
          signal.throwIfAborted();
          // GitHub caps inline file content. Never forward the API token to the raw file host.
          raw=await http({url:githubRawUrl(value,file,id),method:'GET',
            headers:{'user-agent':'ConnBase','accept-encoding':'identity'}},signal);
        }else raw=file.content;
      }
      signal.throwIfAborted();
      if(typeof raw!=='string'||!raw)throw Error(invalid);
      if(Buffer.byteLength(raw)>maxBytes)throw Error(oversized);
      return raw;
    },
    async write(d,signal,raw){
      const method=!d.id?'POST':d.provider==='gitlab'?'PUT':'PATCH';
      const response=await call(d,method,signal,false,JSON.stringify(payload(d.provider,!!d.id,raw)));
      signal.throwIfAborted();
      try{return metadata(d,response,!d.id).id;}
      catch{throw Error(uncertain);}
    },
  };
}
