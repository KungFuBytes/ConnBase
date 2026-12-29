import {createPrivateKey,createPublicKey,generateKeyPairSync,sign} from 'node:crypto';
import {lstat,realpath,writeFile} from 'node:fs/promises';
import {dirname,extname,isAbsolute,relative,resolve,sep} from 'node:path';
import {DRIVER_PUBLIC_KEY} from '../src/main/tools/driverTrust';
import {isRecord,parseCbpBytes,readBounded,readCbpBytes,requireValid} from '../src/main/tools/localToolPackage';
import {parsePublishManifest} from '../src/main/tools/localTools';
import {authorSignature,catalogLimit,keyFingerprint,readCatalog,ReviewedCatalog,signCatalog,type ReleaseCatalog} from '../src/main/tools/publishers';

const rootId=()=>keyFingerprint(createPublicKey(DRIVER_PUBLIC_KEY));
async function privateKey(variable:'CONNBASE_PUBLISHER_KEY'|'CONNBASE_CATALOG_SIGNING_KEY',sourceDir?:string){
  const path=process.env[variable];
  requireValid(path,'请用 '+variable+' 指定 Ed25519 私钥文件');
  try{
    requireValid((await lstat(path)).isFile(),'');
    if(sourceDir){
      const rel=relative(await realpath(sourceDir),await realpath(path));
      requireValid(isAbsolute(rel) || rel.startsWith('..'+sep),'');
    }
    const key=createPrivateKey(await readBounded(path,4096));
    requireValid(key.asymmetricKeyType==='ed25519','');
    return key;
  }catch{
    throw Error(variable+' 不可用。请使用放在项目目录外的独立 Ed25519 私钥文件。');
  }
}

export async function publisherKey(path?:string){
  let key;
  if(path){
    key=generateKeyPairSync('ed25519').privateKey;
    try{
      await writeFile(path,key.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600});
    }catch{throw Error('无法新建作者密钥，请指定可写目录内未使用的文件名。');}
  }else key=await privateKey('CONNBASE_PUBLISHER_KEY');
  const keyId=keyFingerprint(key);
  requireValid(keyId!==rootId(),'发行审核密钥不能作为作者密钥');
  return {keyId};
}

export async function publisherSigner(dir:string,spec:Record<string,unknown>){
  const key=await privateKey('CONNBASE_PUBLISHER_KEY',dir);
  const id=keyFingerprint(key);
  requireValid(isRecord(spec.publisher) && id===spec.publisher.keyId && id!==rootId(),'作者密钥与清单不匹配或使用了审核密钥');
  return (sums:Buffer)=>authorSignature(key,sums);
}

export async function checkCatalog(path:string){
  requireValid(extname(path).toLowerCase()==='.cbtrust','请选择 .cbtrust 发行目录');
  return readCatalog(await readBounded(path,catalogLimit));
}

/** The reviewer pins complete archive hashes. Never trust metadata copied from an approval form. */
export async function publishCatalog(path:string,output:string){
  requireValid(extname(output).toLowerCase()==='.cbtrust','请指定 .cbtrust 输出文件');
  const bad='请核对发行计划的序号、前序目录、包文件及 SHA-256、撤销密钥与版本';
  let plan;
  const raw=await readBounded(path,catalogLimit);
  try{plan=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));}catch{throw Error(bad);}
  requireValid(isRecord(plan) && Object.keys(plan).length===5 && typeof plan.previous==='string' &&
    typeof plan.serial==='number' && Number.isSafeInteger(plan.serial) && Array.isArray(plan.packages) &&
    Array.isArray(plan.revokedKeys) && Array.isArray(plan.revokedVersions) &&
    plan.packages.length+plan.revokedKeys.length+plan.revokedVersions.length<=10000,bad);
  const base=dirname(path);
  const previous=plan.previous?await checkCatalog(resolve(base,plan.previous)):undefined;
  requireValid(plan.serial===(previous?.data.serial??0)+1,'请提供紧邻的前序签名目录，首期序号必须为 1');
  const data:ReleaseCatalog={serial:plan.serial,releases:[...previous?.data.releases??[]],
    revokedKeys:[...previous?.data.revokedKeys??[],...plan.revokedKeys],
    revokedVersions:[...previous?.data.revokedVersions??[],...plan.revokedVersions]};
  const holds=new ReviewedCatalog(data);
  for(const pkg of plan.packages){
    requireValid(isRecord(pkg) && Object.keys(pkg).length===2 && typeof pkg.file==='string' &&
      typeof pkg.sha256==='string' && /^[0-9a-f]{64}$/.test(pkg.sha256),bad);
    const bytes=await readCbpBytes(resolve(base,pkg.file));
    const {manifest,code,panel,archiveHash}=parseCbpBytes(bytes);
    requireValid(archiveHash===pkg.sha256,'工具包与审核计划的 SHA-256 不符');
    const tool=parsePublishManifest(manifest,code,panel,archiveHash);
    const {id,version,author,publisher}=tool;
    requireValid(publisher && author,'审核只接受已签名的第三方工具包');
    requireValid(!holds.revoked(id,version,publisher.keyId),'禁止为已撤销的版本或密钥签发新记录');
    data.releases.push({id,version,author,sha256:archiveHash,...publisher});
  }
  const next=new ReviewedCatalog(data);
  previous?.requireSuccessor(next);
  const key=await privateKey('CONNBASE_CATALOG_SIGNING_KEY');
  requireValid(keyFingerprint(key)===rootId(),'审核私钥与内置发行公钥不符');
  const bytes=signCatalog(data,input=>sign(null,input,key));
  await writeFile(output,bytes,{flag:'wx'});
  return next.status();
}
