import {isIP} from 'node:net';
import {randomUUID} from 'node:crypto';
import {validate as uuid} from 'uuid';
import type {S3Destination,S3Profile,S3Target} from '../../shared/types/sync';
import type {CryptoStore} from '../security/cryptoStore';

export interface StoredS3 extends S3Profile {credential:string}
const targetKeys=['endpoint','region','bucket','objectKey','forcePathStyle'];
const requestKeys=[...targetKeys,'kind','secret','accessKeyId','sessionToken','profileId'];
const only=(o:object,keys:string[])=>o&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const encode=(s:string)=>encodeURIComponent(s).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());

export function s3Target(d:S3Target):S3Target{
  const {bucket,objectKey,forcePathStyle}=d;
  if(typeof d.region!=='string'||typeof d.endpoint!=='string'||typeof forcePathStyle!=='boolean')
    throw Error('请核对 S3 区域与寻址方式。');
  const region=d.region||'us-east-1';
  if(!/^[a-z0-9][a-z0-9-]{0,62}$/.test(region)||(!d.endpoint&&region==='auto'))
    throw Error('请核对签名区域，使用 auto 时须指定服务地址。');
  if(typeof bucket!=='string'||!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)||
    /[.][.]|[.]-|-[.]/.test(bucket)||isIP(bucket))throw Error('请填写有效的 S3 存储桶名称。');
  if(typeof objectKey!=='string'||objectKey.startsWith('/')||objectKey.split('/').some(s=>s==='.'||s==='..')||
    /[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(objectKey)||!/[.](?:cbsync|zip)$/.test(objectKey)||
    Buffer.byteLength(objectKey)>1024||Buffer.from(objectKey).toString()!==objectKey)
    throw Error('对象键须以 .cbsync 或 .zip 结尾，不带开头的斜杠，最多 1024 字节。');
  const endpoint=d.endpoint||'https://s3.'+region+'.amazonaws.com'+(region.startsWith('cn-')?'.cn':'');
  try{
    if(endpoint.length>1024||!/^https:\/\/[^\s\\/%?#@]+(?:\/[a-zA-Z0-9._~-]+)*\/?$/.test(endpoint)||
      /\/(?:\.{1,2})(?:\/|$)/.test(endpoint))throw Error();
    const url=new URL(endpoint);
    if(!url.hostname||url.hostname.endsWith('.')||url.username||url.password||url.href.length>1024)throw Error();
    return {endpoint:url.href.replace(/\/$/,''),region,bucket,objectKey,forcePathStyle};
  }catch{throw Error('请使用 S3 服务的 HTTPS 地址，不含内嵌凭据、参数或片段。');}
}

export function s3Url(d:S3Target,head=false){
  const t=s3Target(d);
  const u=new URL(t.endpoint);
  const path=t.forcePathStyle||t.bucket.includes('.')||!!isIP(u.hostname.replace(/^\[|\]$/g,''));
  let base=u.pathname.replace(/\/$/,'');
  if(path)base+='/'+t.bucket;
  else u.hostname=t.bucket+'.'+u.hostname;
  const suffix=head?'':'/'+t.objectKey.split('/').map(encode).join('/');
  return u.origin+(base+suffix||'/');
}

export function validS3Profiles(items?:StoredS3[]){
  if(items===undefined)return true;
  try{
    return Array.isArray(items)&&items.length<=32&&new Set(items.map(i=>i.id)).size===items.length&&items.every(i=>{
      const t=s3Target(i);
      return only(i,[...targetKeys,'id','credential'])&&uuid(i.id)&&i.endpoint===t.endpoint&&i.region===t.region&&
        typeof i.credential==='string'&&/^enc:safe:[A-Za-z0-9+/]+={0,2}$/.test(i.credential);
    });
  }catch{return false;}
}

function sameBucket(a:S3Target,b:S3Target){
  return a.endpoint===b.endpoint&&a.bucket===b.bucket&&a.region===b.region&&a.forcePathStyle===b.forcePathStyle;
}

function validCredentials(d:S3Destination){
  const visible=(v:string,n:number)=>typeof v==='string'&&v.length<=n&&/^[!-~]+$/.test(v);
  return visible(d.accessKeyId,256)&&/^[A-Za-z0-9._-]+$/.test(d.accessKeyId)&&visible(d.secret,4096)&&
    (d.sessionToken===''||visible(d.sessionToken,16384));
}

export function validateS3Login(req:S3Destination):S3Destination{
  if(!only(req,requestKeys)||req.kind!=='s3'||typeof req.profileId!=='string')throw Error('S3 配置格式无效。');
  const dest={...req,...s3Target(req)};
  if(!req.profileId&&!validCredentials(dest))throw Error('请核对 S3 访问密钥和临时会话令牌，不能包含空格或换行。');
  return dest;
}

export function resolveS3(crypto:CryptoStore,items:StoredS3[],req:S3Destination):S3Destination{
  const dest=validateS3Login(req);
  if(req.profileId){
    const profile=items.find(p=>p.id===req.profileId);
    if(!profile||!sameBucket(profile,dest)||req.accessKeyId!==''||req.secret!==''||req.sessionToken!=='')
      throw Error('S3 配置与当前服务或存储桶不符，请重新选择。');
    try{
      const saved=JSON.parse(crypto.decrypt(profile.credential)??'');
      if(saved.id!==profile.id || !sameBucket(saved,dest) || !validCredentials(saved))throw Error();
      dest.accessKeyId=saved.accessKeyId;dest.secret=saved.secret;dest.sessionToken=saved.sessionToken;
    }catch{throw Error('无法读取 S3 访问密钥，请重新设置。');}
  }
  return dest;
}

export function sealS3(crypto:CryptoStore,d:S3Destination):StoredS3{
  if(d.profileId||!validCredentials(d))throw Error('请填写新的 S3 访问密钥。');
  const id=randomUUID();
  const profile={id,...s3Target(d)};
  const credential=crypto.encrypt(JSON.stringify({...profile,accessKeyId:d.accessKeyId,secret:d.secret,sessionToken:d.sessionToken}));
  if(!credential)throw Error('无法加密 S3 访问密钥。');
  return {...profile,credential};
}
