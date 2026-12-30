import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {beforeEach,afterEach,expect,it} from 'vitest';
import {allScope,type S3Destination,type SyncRequest} from '../src/shared/types/sync';
import {AppStore} from '../src/main/storage/appStore';
import {SyncService} from '../src/main/sync/service';
import {makeS3Transport,type S3Call,type S3Exchange} from '../src/main/sync/s3Transport';
import {s3Url} from '../src/main/sync/s3';
import {testCrypto} from './fixtures/testCrypto';

const dest:S3Destination={kind:'s3',endpoint:'https://store.example.test:9443/mount/',region:'auto',
  bucket:'project-backup',objectKey:'测试 数据/收藏%+!.cbsync',forcePathStyle:true,
  accessKeyId:randomUUID(),secret:randomUUID(),sessionToken:randomUUID(),profileId:''};
const password=randomUUID();
const send=(destination=dest):SyncRequest=>({destination,direction:'send',scope:allScope(),password});
const receive=(d=dest):SyncRequest=>({...send(d),direction:'receive'});
const item={id:'item',title:'测试查询',dbType:'mysql',content:'SELECT 78',createdAt:'',updatedAt:'',tags:[]};
const noSecrets=(value:unknown)=>{
  for(const s of [dest.accessKeyId,dest.secret,dest.sessionToken,password,item.content])
    expect(JSON.stringify(value)).not.toContain(s);
};
let dir:string,requests:S3Call[],object:Buffer|undefined,etag:string|undefined;
let mode:''|'denied'|'redirect'|'stale'|'missing-tag'|'wrong-readback'|'error'|'oversize';
const exchange:S3Exchange=async(call,signal)=>{
  requests.push(call);
  signal.throwIfAborted();
  if(mode==='redirect')return {status:301};
  if(mode==='denied')return {status:403,body:Buffer.from(dest.secret)};
  if(mode==='error')throw Error(dest.sessionToken);
  if(call.method==='HEAD')return {status:200};
  if(call.method==='PUT'){
    if(etag)expect(call.headers['if-match']).toBe(etag);
    else expect(call.headers['if-none-match']).toBe('*');
    if(mode==='stale')return {status:412};
    object=Buffer.from(call.body!);
    etag='"'+randomUUID()+'"';
    return {status:200,etag};
  }
  if(mode==='oversize')return {status:200,etag,body:Buffer.alloc(13*1024*1024)};
  if(!object)return {status:404};
  return {status:200,etag:mode==='missing-tag'?undefined:etag,body:mode==='wrong-readback'?Buffer.from('changed'):object};
};
function open(name='a'){
  const path=join(dir,name),store=new AppStore(path,testCrypto(path));
  const service=new SyncService(store,async()=>{throw Error('no picker');},undefined,undefined,makeS3Transport(exchange));
  const sync=async(r:SyncRequest)=>service.apply(r,(await service.preview(r))!.id);
  const disk=()=>readFileSync(join(path,'nexusdb-store.json'),'utf8');
  return {path,service,store,sync,disk};
}
const using=(id:string):S3Destination=>({...dest,profileId:id,accessKeyId:'',secret:'',sessionToken:''});
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'cb-objects-'));requests=[];object=undefined;etag=undefined;mode='';
});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('builds unambiguous HTTPS targets with the correct bucket addressing and single encoding',()=>{
  expect(s3Url(dest)).toBe('https://store.example.test:9443/mount/project-backup/%E6%B5%8B%E8%AF%95%20%E6%95%B0%E6%8D%AE/%E6%94%B6%E8%97%8F%25%2B%21.cbsync');
  const aws={...dest,endpoint:'',forcePathStyle:false,region:'us-west-2',objectKey:'site//test.zip'};
  expect(s3Url(aws)).toBe('https://project-backup.s3.us-west-2.amazonaws.com/site//test.zip');
  expect(s3Url({...aws,bucket:'my.backup'})).toBe('https://s3.us-west-2.amazonaws.com/my.backup/site//test.zip');
  expect(s3Url({...aws,endpoint:'https://127.0.0.1:9443'})).toBe('https://127.0.0.1:9443/project-backup/site//test.zip');
  expect(s3Url({...aws,region:'cn-north-1'},true)).toBe('https://project-backup.s3.cn-north-1.amazonaws.com.cn/');
});

it('rejects invalid service coordinates and mixed credentials before network access',async()=>{
  const {service}=open();
  const bad=[
    ...['http://storage.test','https://key@host','https://host/path?param=1','https://host/#frag',
      'https://host/p/../path','https://host/%2e','https://host/a\\path'].map(endpoint=>({endpoint})),
    ...['a','a..b','other/here','192.168.1.1','t-\nX','-name','invalid name'].map(bucket=>({bucket})),
    ...['/x.cbsync','../bad.cbsync','a/./z.zip','test\\x.zip','a.txt','x'.repeat(1024)+'.zip','a\rb.cbsync'].map(objectKey=>({objectKey})),
    {forcePathStyle:'false'},{region:'us/x'},{secret:''},{accessKeyId:'wrong key'},{sessionToken:'bad\r\nheader'},
    {profileId:randomUUID()},{bucketUrl:'alias'},{endpoint:'',region:'auto'},
  ];
  for(const patch of bad)await expect(service.preview(send({...dest,...patch} as S3Destination))).rejects.toThrow();
  expect(requests).toHaveLength(0);
});

it('signs the correct method, host, content, conditional header and temporary security token without a query',async()=>{
  const c=open();
  await c.service.testS3(dest,false);
  expect(c.store.s3Profiles()).toEqual([]);
  expect(requests.map(r=>r.method)).toEqual(['HEAD']);
  expect(requests[0].url).toBe('https://store.example.test:9443/mount/project-backup');
  await c.sync(send());
  await c.sync(send());
  for(const req of requests){
    const h=req.headers;
    expect(h.host).toBe('store.example.test:9443');
    expect(h.authorization).toContain('AWS4-HMAC-SHA256 Credential='+dest.accessKeyId+'/');
    expect(h.authorization).toContain('/auto/s3/aws4_request');
    expect(h.authorization).toMatch(/Signature=[a-f0-9]{64}$/);
    expect(h['x-amz-content-sha256']).toMatch(/^[a-f0-9]{64}$/);
    expect(h['x-amz-security-token']).toBe(dest.sessionToken);
    expect(h.authorization).toContain('x-amz-security-token');
    expect(req.url).not.toContain('?');
    expect(JSON.stringify(req)).not.toContain(dest.secret);
  }
  const writes=requests.filter(r=>r.method==='PUT');
  expect(writes).toHaveLength(2);
  expect(writes[0].headers.authorization).toContain('if-none-match');
  expect(writes[1].headers.authorization).toContain('if-match');
  noSecrets(object!.toString());
});

it.each(['cloud.cbsync','cloud.zip'])('round trips encrypted %s and protects against stale updates and cross-account reuse',async objectKey=>{
  const d={...dest,objectKey};
  const a=open(),b=open('b');
  a.store.saveSnippet(item);
  const preview=await a.service.preview(send(d));
  noSecrets(preview);
  const before=requests.length;
  await expect(a.service.apply(send({...d,secret:randomUUID()}),preview!.id)).rejects.toThrow();
  expect(requests).toHaveLength(before);
  await a.sync(send(d));
  expect(object!.subarray(0,2).toString()==='PK').toBe(objectKey.endsWith('.zip'));
  noSecrets(object!.toString());
  await expect(b.service.preview(send(d))).rejects.toThrow(/另一台/);
  await b.sync(receive(d));
  expect(b.store.getSnippets()[0].content).toBe(item.content);
  b.store.saveSettings({fontSize:25});
  await b.sync(send(d));
  await expect(a.service.preview(send(d))).rejects.toThrow(/另一台/);
  const current=object;
  mode='stale';
  await expect(b.sync(send(d))).rejects.toThrow(/变化/);
  expect(object).toEqual(current);
  mode='missing-tag';
  await expect(b.service.preview(send(d))).rejects.toThrow(/ETag/);
  mode='';
  await expect(b.service.preview(send({...d,accessKeyId:randomUUID()}))).rejects.toThrow(/另一台/);
},18000);

it('requires verified access before saving, scopes profiles to a bucket and clears linked jobs on removal',async()=>{
  const a=open();
  mode='denied';
  await expect(a.service.testS3(dest,true)).rejects.toThrow(/拒绝/);
  expect(a.store.s3Profiles()).toEqual([]);
  mode='';
  const p=await a.service.testS3(dest,true);
  noSecrets(p);
  const b=open(),known=using(p!.id);
  expect(b.store.s3Profiles()).toEqual([p]);
  const before=requests.length;
  for(const patch of [{endpoint:'https://other.test'},{bucket:'other-bucket'},{region:'other'},
    {forcePathStyle:false},{accessKeyId:'supplied'},{secret:'supplied'}])
    await expect(b.service.preview(send({...known,...patch}))).rejects.toThrow();
  expect(before).toBe(requests.length);
  await b.sync({...send(known),scheduleMinutes:5});
  const c=open(),job=c.service.status()!;
  expect(job.kind).toBe('s3');
  for(const data of [c.store.s3Profiles(),job,c.disk(),testCrypto(c.path).openWorkspace(c.disk())])noSecrets(data);
  c.store.saveSettings({theme:'dark'});
  expect(await c.service.scheduled(undefined,job.id)).toBe('uploaded');
  mode='denied';c.store.saveSettings({fontSize:22});
  expect(await c.service.scheduled(undefined,job.id)).toBe('paused');
  expect(c.service.status()?.paused).toBe('credentials');
  c.service.forgetS3(p!.id);
  expect(c.service.status()).toBeNull();
  expect(open().store.s3Profiles()).toEqual([]);
  await expect(c.service.preview(send(known))).rejects.toThrow();
  mode='';
  await c.service.testS3(dest,true);
  c.store.clearCredentials();
  expect(open().store.s3Profiles()).toEqual([]);
},14000);

it('fails closed on redirect, oversized body, bad ZIP, malformed credentials and unverifiable uploads',async()=>{
  const a=open();
  for(mode of ['redirect','error','denied','oversize'] as const){
    const before=requests.length;
    const error=await a.service.preview(send()).then(()=>'',e=>String(e.message));
    expect(error).toBeTruthy();
    noSecrets(error);
    expect(requests.length).toBe(before+1);
  }
  mode='wrong-readback';
  await expect(a.sync({...send(),scheduleMinutes:1})).rejects.toThrow(/确认/);
  expect(a.service.status()).toBeNull();
  mode='';
  await expect(a.service.preview(send())).rejects.toThrow(/另一台/);
  await expect(a.service.preview(receive({...dest,objectKey:'archive.zip'}))).rejects.toThrow(/ZIP/);
  await a.service.testS3(dest,true);
  const crypto=testCrypto(a.path);
  const state=JSON.parse(crypto.openWorkspace(a.disk()));
  state.s3Profiles[0].credential='invalid';
  const raw=crypto.sealWorkspace(JSON.stringify(state));
  writeFileSync(join(a.path,'nexusdb-store.json'),raw);
  expect(()=>open()).toThrow(/原文件已保留/);
  expect(a.disk()).toBe(raw);
});
