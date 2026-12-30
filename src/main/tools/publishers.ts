import {createHash,createPublicKey,sign,verify,type KeyObject} from 'node:crypto';
import {lstatSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {hasPluginSources} from '../../shared/utils/pluginSources';
import {isToolVersion} from '../../shared/utils/toolVersion';
import type {ToolPublisher} from '../../../sdk';
import type {LocalTool} from '../../shared/types/localTools';
import {DRIVER_PUBLIC_KEY} from './driverTrust';

const authorDomain=Buffer.from('ConnBase/publisher/1\n');
const reviewDomain=Buffer.from('ConnBase/catalog/1\n');
const hash=/^[0-9a-f]{64}$/;
const fields=['keyId','githubUrl','giteeUrl'];
const invalid='第三方发行目录格式无效';
export const catalogLimit=4*1024*1024;

// Only messages authored here are safe for a background check to display.
export class CatalogValidationError extends Error {}

function check(value:unknown,message=invalid):asserts value {
  if(!value)throw new CatalogValidationError(message);
}
function exact(value:unknown,keys:string[]):value is Record<string,unknown>{
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
}
function thirdParty(id:unknown):id is string{
  return typeof id==='string' && id.length<=100 && /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id) &&
    !/^(?:connbase|builtin|binlog|drivers|tools)(?:[.-]|$)/.test(id);
}
function hex(value:unknown):value is string{
  return typeof value==='string' && value.length===64 && hash.test(value);
}

export function validatePublisher(value:unknown,id:unknown,author:unknown):ToolPublisher{
  check(exact(value,fields) && hex(value.keyId) && hasPluginSources(value) && thirdParty(id) &&
    typeof author==='string' && !!author.trim() && author===author.trim() && author.length<=100 &&
    !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(author),
    '作者签名需要第三方工具标识、作者、有效密钥指纹和公开 GitHub 或 Gitee 仓库');
  return {keyId:value.keyId,githubUrl:value.githubUrl,giteeUrl:value.giteeUrl};
}

function spki(key:KeyObject){
  check(key.asymmetricKeyType==='ed25519','请使用 Ed25519 作者密钥');
  return (key.type==='private'?createPublicKey(key):key).export({type:'spki',format:'der'});
}
export function keyFingerprint(key:KeyObject){
  return createHash('sha256').update(spki(key)).digest('hex');
}

/** Only the SDK calls this with an author's private key. Driver signatures have a separate format. */
export function authorSignature(key:KeyObject,sums:Buffer){
  return Buffer.concat([spki(key),sign(null,Buffer.concat([authorDomain,sums]),key)]);
}
export function verifyAuthor(spec:Record<string,unknown>,sums:Buffer,proof?:Buffer){
  if(!Object.hasOwn(spec,'publisher') && !proof)return;
  const publisher=validatePublisher(spec.publisher,spec.id,spec.author);
  const bad='工具作者签名无效，请核对公钥指纹和插件来源';
  check(spec.kind==='tool' && proof?.length===108 && publisher.keyId!==keyFingerprint(createPublicKey(DRIVER_PUBLIC_KEY)),bad);
  try{
    const der=proof.subarray(0,44);
    const key=createPublicKey({key:der,format:'der',type:'spki'});
    check(spki(key).equals(der) && keyFingerprint(key)===publisher.keyId &&
      verify(null,Buffer.concat([authorDomain,sums]),key,proof.subarray(44)),bad);
  }catch{throw Error(bad);}
}

type Version={id:string;version:string};
export type ReviewedRelease=Version & ToolPublisher & {sha256:string;author:string};
export type ReleaseCatalog={
  serial:number;
  releases:ReviewedRelease[];
  revokedKeys:string[];
  revokedVersions:Version[];
};
function versionKey(row:Version){
  check(thirdParty(row.id) && isToolVersion(row.version));
  return row.id+'@'+row.version;
}

export class ReviewedCatalog {
  private readonly releases=new Map<string,ReviewedRelease>();
  private readonly owners=new Map<string,string>();
  private readonly keys=new Set<string>();
  private readonly versions=new Set<string>();

  constructor(readonly data:ReleaseCatalog){
    check(exact(data,['serial','releases','revokedKeys','revokedVersions']) &&
      Number.isSafeInteger(data.serial) && data.serial>0 &&
      Array.isArray(data.releases) && Array.isArray(data.revokedKeys) && Array.isArray(data.revokedVersions) &&
      data.releases.length+data.revokedKeys.length+data.revokedVersions.length<=10000);
    for(const item of data.releases){
      check(exact(item,['id','author','version','sha256',...fields]) && hex(item.sha256));
      const {id,version,author,sha256,...publisher}=item;
      const owner=validatePublisher(publisher,id,author);
      const tag=versionKey(item);
      const identity=JSON.stringify([author,owner.keyId,owner.githubUrl,owner.giteeUrl]);
      check(!this.releases.has(tag) && (!this.owners.has(id)||this.owners.get(id)===identity),
        '发行版本重复，或更新更换了作者、密钥或仓库');
      this.releases.set(tag,{id,version,author,sha256,...owner});
      this.owners.set(id,identity);
    }
    for(const key of data.revokedKeys){
      check(hex(key) && !this.keys.has(key));
      this.keys.add(key);
    }
    for(const item of data.revokedVersions){
      check(exact(item,['id','version']));
      const tag=versionKey(item);
      check(!this.versions.has(tag));
      this.versions.add(tag);
    }
  }

  requireSuccessor(next:ReviewedCatalog){
    check(next.data.serial>this.data.serial,'发行目录版本过旧或已导入');
    for(const [tag,current] of this.releases){
      check(JSON.stringify(next.releases.get(tag))===JSON.stringify(current),'不能移除或替换已审核的发行记录');
    }
    for(const key of this.keys)check(next.keys.has(key),'不能移除已撤销的作者密钥');
    for(const tag of this.versions)check(next.versions.has(tag),'不能移除已撤销的插件版本');
  }

  revoked(id:string,version:string,keyId:string){
    return this.keys.has(keyId) || this.versions.has(id+'@'+version);
  }

  problem(tool:LocalTool,sha256?:string){
    const tag=tool.id+'@'+tool.version;
    const publisher=tool.publisher;
    if(publisher && this.keys.has(publisher.keyId))return '该作者密钥已撤销，此密钥签署的所有版本均已停用';
    if(this.versions.has(tag))return '该插件版本已撤销';
    if(!publisher)return this.owners.has(tool.id)?'该标识需要已审核的作者签名':undefined;

    const entry=this.releases.get(tag);
    if(!entry)return '当前发行目录中没有此版本，请先更新目录';
    if(entry.keyId!==publisher.keyId || entry.githubUrl!==publisher.githubUrl ||
      entry.giteeUrl!==publisher.giteeUrl || entry.author!==tool.author || entry.sha256!==sha256)
      return '工具包与已审核的作者、源码仓库或发行摘要不符';
  }

  status(){
    return {serial:this.data.serial,releases:this.releases.size,revokedKeys:this.keys.size,revokedVersions:this.versions.size};
  }
}

/** The authority signs a fixed prefix and exact UTF-8 bytes. The catalog never supplies a trust root. */
export function readCatalog(bytes:Buffer,authority:string=DRIVER_PUBLIC_KEY){
  check(bytes.length>64 && bytes.length<=catalogLimit);
  const body=bytes.subarray(64);
  check(verify(null,Buffer.concat([reviewDomain,body]),authority,bytes.subarray(0,64)),'发行目录签名无效');
  let data:ReleaseCatalog;
  try {data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));}catch{throw new CatalogValidationError(invalid);}
  check(body.equals(Buffer.from(JSON.stringify(data))));
  const catalog=new ReviewedCatalog(data);
  const rootId=keyFingerprint(createPublicKey(authority));
  check(data.releases.every(row=>row.keyId!==rootId),'审核密钥不能用于签署工具包');
  return catalog;
}
export function signCatalog(data:ReleaseCatalog,signer:(input:Buffer)=>Buffer,authority:string=DRIVER_PUBLIC_KEY){
  new ReviewedCatalog(data);
  const body=Buffer.from(JSON.stringify(data));
  check(body.length+64<=catalogLimit);
  const bytes=Buffer.concat([signer(Buffer.concat([reviewDomain,body])),body]);
  readCatalog(bytes,authority);
  return bytes;
}

export class PublisherPolicy {
  readonly file:string;
  private cached?:{bytes:Buffer;catalog:ReviewedCatalog};
  constructor(directory:string,private readonly authority:string=DRIVER_PUBLIC_KEY){
    this.file=join(directory,'publishers.cbtrust');
  }

  private current(){
    try{
      const stat=lstatSync(this.file);
      check(stat.isFile() && stat.size>64 && stat.size<=catalogLimit);
      const bytes=readFileSync(this.file);
      if(this.cached?.bytes.equals(bytes))return this.cached.catalog;
      const catalog=readCatalog(bytes,this.authority);
      this.cached?.catalog.requireSuccessor(catalog);
      this.cached={bytes,catalog};
      return catalog;
    }catch(error){
      if(!this.cached && (error as NodeJS.ErrnoException)?.code==='ENOENT')return;
      throw new CatalogValidationError('发行目录读取或验签失败。已保留原文件，请检查 publishers.cbtrust。');
    }
  }

  status(){
    return this.current()?.status()??{serial:0,releases:0,revokedKeys:0,revokedVersions:0};
  }

  isCurrent(bytes:Buffer){
    // Reload the local file first. A deleted or unreadable catalog must fail closed.
    return !!this.current() && this.cached!.bytes.equals(bytes);
  }

  assess(bytes:Buffer){
    const catalog=readCatalog(bytes,this.authority);
    this.current()?.requireSuccessor(catalog);
    return catalog;
  }

  evaluate(){
    const current=this.current();
    return (tool:LocalTool,sha256?:string)=>current?current.problem(tool,sha256):
      tool.publisher?'请先在扩展中心导入已签名的发行目录':undefined;
  }

  require(tool:LocalTool,sha256?:string){
    const reason=this.evaluate()(tool,sha256);
    if(reason)throw Error(reason);
  }
}
