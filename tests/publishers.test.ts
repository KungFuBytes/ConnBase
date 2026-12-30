import {afterEach, beforeEach, expect, it} from 'vitest';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildToolPackage} from '../src/main/tools/buildPackage';
import {parseCbpBytes} from '../src/main/tools/localToolPackage';
import {LocalToolStore} from '../src/main/tools/localTools';
import {authorSignature, keyFingerprint, signCatalog, type ReleaseCatalog} from '../src/main/tools/publishers';

const keys=()=>generateKeyPairSync('ed25519');
const alice=keys(),bob=keys(),issuer=keys();
const publicKey=issuer.publicKey.export({type:'spki',format:'pem'}).toString();
const signer=(data:Buffer)=>sign(null,data,issuer.privateKey);
const base=JSON.parse(readFileSync('examples/sdk/actions/manifest.json','utf8'));
const code=readFileSync('examples/sdk/actions/index.mjs');
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const tool=(name='alice',version='1.0.0',pair=name==='alice'?alice:bob)=>{
  const publisher={keyId:keyFingerprint(pair.publicKey),githubUrl:'https://github.com/'+name+'/demo',giteeUrl:''};
  const manifest={...base,id:name+'.demo',author:name,version,publisher};
  const bytes=buildToolPackage(Buffer.from(JSON.stringify(manifest)),code,undefined,undefined,undefined,
    sums=>authorSignature(pair.privateKey,sums));
  const release={...publisher,id:manifest.id,author:name,version,sha256:digest(bytes)};
  return {bytes,manifest,release};
};
const catalog=(value:ReleaseCatalog)=>signCatalog(value,signer,publicKey);
let dir:string;
let store:LocalToolStore;
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'publisher-catalog-'));
  store=new LocalToolStore(dir,publicKey);
});
afterEach(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}));
const file=(bytes:Buffer,name='demo.cbp')=>{
  const path=join(dir,name);
  writeFileSync(path,bytes);
  return path;
};
const preview=(t:ReturnType<typeof tool>)=>store.preview(file(t.bytes));
const install=async(t:ReturnType<typeof tool>)=>store.install((await preview(t)).token);
const approve=(data:ReleaseCatalog)=>store.applyPublisherCatalog(catalog(data));

it('checks the Ed25519 author signature, source home page and key fingerprint independently of driver trust',()=>{
  const {bytes,manifest}=tool();
  expect(parseCbpBytes(bytes).manifest.publisher).toEqual(manifest.publisher);
  const stamp=authorSignature(alice.privateKey,Buffer.from('sums'));
  const offset=bytes.indexOf(stamp.subarray(0,44));
  expect(offset).toBeGreaterThan(0);
  const changed=Buffer.from(bytes);
  changed[offset+50]^=1;
  expect(()=>parseCbpBytes(changed)).toThrow();
  const build=(data:unknown,key=alice)=>buildToolPackage(Buffer.from(JSON.stringify(data)),code,undefined,undefined,undefined,
    sums=>authorSignature(key.privateKey,sums));
  expect(()=>build(manifest,bob)).toThrow(/签名|密钥/);
  expect(()=>buildToolPackage(Buffer.from(JSON.stringify(manifest)),code)).toThrow();
  expect(()=>build(base)).toThrow();
  for(const patch of [{githubUrl:''},{extra:true},{keyId:'A'.repeat(64)},{githubUrl:'https://github.com/u/repo.git'},
    {githubUrl:'https://user@github.com/u/repo'},{githubUrl:'https://github.com/u/repo?test'}]){
    expect(()=>build({...manifest,publisher:{...manifest.publisher,...patch}})).toThrow();
  }
  for(const patch of [{kind:'connector'},{author:undefined},{id:'drivers.sqlite'},{id:'tools.official'}])
    expect(()=>build({...manifest,...patch})).toThrow();
});

it('checks signed filters against the original archive and preserves the index when catalog reads fail',async()=>{
  const {publisher}=tool().manifest;
  const manifest={...JSON.parse(readFileSync('examples/orders-delete.json','utf8')),id:'alice.orders',author:'alice',publisher};
  const {id,author,version}=manifest;
  const bytes=buildToolPackage(Buffer.from(JSON.stringify(manifest)),undefined,undefined,undefined,undefined,
    input=>authorSignature(alice.privateKey,input));
  const row={...publisher,id,author,version,sha256:digest(bytes)};
  approve({serial:1,releases:[row],revokedKeys:[],revokedVersions:[]});
  await expect(store.preview(file(Buffer.from(JSON.stringify(manifest)),'not-signed.json'))).rejects.toThrow();
  const result=store.install((await store.preview(file(bytes))).token);
  expect(result[0]).toMatchObject({id,enabled:true,publisher});
  expect(store.verifyPackage(id,version)).toMatchObject({publisher,signed:true,sha256:row.sha256});
  const index=join(dir,'plugins.json');
  const original=readFileSync(index);
  const data=JSON.parse(original.toString('utf8'));
  data[0].filter.table='different';
  writeFileSync(index,JSON.stringify(data));
  expect(()=>store.list()).toThrow(/快照/);
  writeFileSync(index,original);
  writeFileSync(join(dir,'publishers.cbtrust'),'corrupted');
  expect(()=>store.setEnabled(id,false)).toThrow(/发行目录/);
  expect(readFileSync(index)).toEqual(original);
});

it('does not accept the issuer identity as a third-party author',()=>{
  const entry=tool('issuer','1.0.0',issuer);
  expect(()=>catalog({serial:1,releases:[entry.release],revokedKeys:[],revokedVersions:[]})).toThrow(/审核密钥/);
});

it('requires independent approval, exact artifact bytes, matching publisher and source for every update',async()=>{
  const a=tool(),b=tool('bob'),upgrade=tool('alice','1.1.0');
  const first={serial:1,releases:[a.release,b.release],revokedKeys:[],revokedVersions:[]};
  await expect(preview(a)).rejects.toThrow(/目录/);
  expect(()=>signCatalog(first,data=>sign(null,data,bob.privateKey),publicKey)).toThrow();
  approve(first);
  expect((await preview(a)).tool.publisher).toEqual(a.manifest.publisher);
  await install(a);
  await install(b);
  expect(store.verifyPackage(a.release.id,'1.0.0')).toMatchObject({signed:true,publisher:a.manifest.publisher});
  await expect(preview(upgrade)).rejects.toThrow(/目录/);
  const other=tool('alice','2.0.0',bob);
  expect(()=>approve({...first,serial:2,releases:[...first.releases,other.release]})).toThrow();
  const {publisher,...plain}=upgrade.manifest;
  await expect(store.preview(file(buildToolPackage(Buffer.from(JSON.stringify(plain)),code)))).rejects.toThrow();
  const altered=Buffer.from(upgrade.bytes);
  altered.writeUInt16LE(1,altered.length-2);
  const rewrapped=Buffer.concat([altered,Buffer.from('x')]);
  approve({...first,serial:2,releases:[...first.releases,upgrade.release]});
  await expect(store.preview(file(rewrapped))).rejects.toThrow();
  await install(upgrade);
  const current=store.list().find(t=>t.id===a.release.id)!;
  expect(store.extensionFiles(current).code).toEqual(code);
  expect(current.version).toBe('1.1.0');
  expect(store.publisherStatus().serial).toBe(2);
});

it('revokes a version and then one key, including previews, installed copies, restarts and re-import',async()=>{
  const a=tool(),b=tool('bob'),upgrade=tool('alice','1.1.0');
  const first={serial:1,releases:[a.release,b.release,upgrade.release],revokedKeys:[],revokedVersions:[]};
  approve(first);
  await install(a);await install(b);
  const [old,other]=['alice.demo','bob.demo'].map(id=>store.list().find(t=>t.id===id)!);
  const pending=await preview(upgrade);
  const second={...first,serial:2,revokedVersions:[{id:old.id,version:old.version}]};
  approve(second);
  expect(()=>store.install(pending.token)).toThrow();
  expect(()=>store.extensionFiles(old)).toThrow(/撤销/);
  expect(()=>store.setEnabled(old.id,true)).toThrow(/撤销/);
  await expect(preview(a)).rejects.toThrow(/撤销/);
  expect(store.list().find(t=>t.id===old.id)).toMatchObject({enabled:false,publisherBlock:expect.stringMatching(/版本/)});
  await install(upgrade);
  const current=store.list().find(t=>t.id===old.id)!;
  expect(current.enabled).toBe(true);
  const third={...second,serial:3,revokedKeys:[a.release.keyId]};
  approve(third);
  store=new LocalToolStore(dir,publicKey);
  expect(()=>store.extensionFiles(current)).toThrow(/密钥/);
  expect(()=>store.verifyPackage(current.id,current.version)).toThrow(/密钥/);
  expect(store.extensionFiles(other).code).toEqual(code);
  store.uninstall(current.id);
  await expect(preview(upgrade)).rejects.toThrow(/密钥/);
  expect(()=>approve(second)).toThrow();
  expect(()=>approve({...second,serial:4})).toThrow();
  expect(()=>approve({...third,serial:4,revokedVersions:[]})).toThrow();
  expect(()=>approve({...third,serial:4,releases:[b.release]})).toThrow();
});

it('keeps the signed catalog intact on read failures, stale serial numbers and tampered input',()=>{
  const a=tool();
  const first={serial:1,releases:[a.release],revokedKeys:[],revokedVersions:[]};
  approve(first);
  const path=join(dir,'publishers.cbtrust');
  const previous=readFileSync(path);
  const tampered=catalog({...first,serial:2});
  tampered[20]^=1;
  expect(()=>store.applyPublisherCatalog(tampered)).toThrow();
  expect(()=>approve(first)).toThrow();
  expect(readFileSync(path)).toEqual(previous);
  writeFileSync(path,'bad');
  expect(()=>store.publisherStatus()).toThrow();
  expect(()=>approve({...first,serial:2})).toThrow();
  expect(readFileSync(path,'utf8')).toBe('bad');
});
