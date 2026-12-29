import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {allScope,initialScope,type SyncRequest} from '../src/shared/types/sync';
import {SyncService} from '../src/main/sync/service';
import {davUrl,requireTag,type RemoteFile,type SyncTransport} from '../src/main/sync/transport';
import {AppStore} from '../src/main/storage/appStore';
import {testCrypto} from './fixtures/testCrypto';

const destination={kind:'webdav' as const,url:'https://example.invalid/snapshots/work.cbsync',username:'fixture-admin',secret:randomUUID()};
const send:SyncRequest={direction:'send',destination,password:randomUUID(),scope:allScope()};
const receive:SyncRequest={...send,direction:'receive'};
const item={id:'one',title:'report',tags:[],content:'SELECT 29',createdAt:'',updatedAt:'',dbType:'mysql'};
let dir:string,remote:RemoteFile|undefined,uploads:number;
const open=(name:string)=>{
  const path=join(dir,name),store=new AppStore(path,testCrypto(path));
  const service=new SyncService(store,async()=>{throw Error('unexpected dialog');},dav);
  const run=async (r:SyncRequest)=>service.apply(r,(await service.preview(r))!.id);
  return {store,path,service,run};
};
const dav:SyncTransport={
  async read(){return remote&&{...remote};},
  async write(_dest,_signal,raw,etag){
    if(etag!==remote?.etag)throw Error('etag mismatch');
    uploads++;
    remote={raw,etag:'"'+uploads+'"'};
  }
};
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'cb-dav-'));
  remote=undefined;
  uploads=0;
});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('requires HTTPS, application credentials and an unambiguous file without redirects or URL credentials',()=>{
  const embedded=new URL(destination.url);
  embedded.username=destination.username;
  embedded.password=randomUUID();
  for(const url of ['http://example.org/test.cbsync',embedded.href,'https://example.org/a?q=1',
    'https://example.org/test.cbsync?key=123','https://example.org/test.cbsync#file',
    'https://example.org/%0D%0Afile.cbsync','https://example.org/test.zip.exe','file:///path.cbsync'])
    expect(()=>davUrl({...destination,url})).toThrow();
  const zip='https://example.org/test.zip';
  expect(davUrl({...destination,url:zip})).toBe(zip);
  expect(davUrl(destination)).toBe(destination.url);
  expect(()=>davUrl({...destination,username:'bad:account'})).toThrow();
  expect(()=>requireTag({raw:'',etag:'W/"foo"'})).toThrow(/ETag/);
  expect(()=>requireTag({raw:'',etag:'*'})).toThrow(/ETag/);
});

it('two workspaces require confirmed restore, remember only successful syncs and detect stale writers even after restart',async()=>{
  const first=open('a'),second=open('b');
  first.store.saveSnippet(item);
  await first.run(send);
  expect(uploads).toBe(1);
  for(const value of [send.password,destination.username,destination.secret,item.content]){
    expect(remote!.raw).not.toContain(value);
    expect(readFileSync(join(first.path,'nexusdb-store.json'),'utf8')).not.toContain(value);
  }
  await expect(second.service.preview(send)).rejects.toThrow(/另一台/);
  const dry=await second.service.preview(receive);
  expect(JSON.stringify(dry)).not.toContain(destination.secret);
  expect(second.store.getSnippets()).toHaveLength(0);
  await expect(second.service.preview(send)).rejects.toThrow(/另一台/);
  await second.run(receive);
  expect(second.store.getSnippets()[0].content).toBe(item.content);
  const stale=await first.service.preview(send);
  const next=open('b');
  await expect(next.service.preview({...send,scope:initialScope(true)})).rejects.toThrow(/SQL/);
  next.store.saveSnippet({...item,id:'two',content:'SELECT 31'});
  await next.run(send);
  const latest=remote!.raw;
  await expect(first.service.apply(send,stale!.id)).rejects.toThrow(/变化/);
  await expect(open('a').service.preview(send)).rejects.toThrow(/另一台/);
  expect(remote!.raw).toEqual(latest);
  expect(uploads).toBe(2);
  await first.run(receive);
  expect(first.store.getSnippets().map(s=>s.content)).toEqual(['SELECT 29','SELECT 31']);
  await first.run(send);
  expect(uploads).toBe(3);
},23000);

it('a different endpoint, a weak etag, server changes after preview or missing content cannot overwrite an existing snapshot',async()=>{
  const c=open('a');
  await c.run(send);
  const original=remote!;
  const draft=await c.service.preview(send);
  await expect(c.service.apply({...send,destination:{...destination,url:'https://another.invalid/d.cbsync'}},draft!.id)).rejects.toThrow();
  remote={...original,etag:'W/"abc"'};
  await expect(c.service.preview(send)).rejects.toThrow(/ETag/);
  remote=undefined;
  await expect(c.service.preview(send)).rejects.toThrow();
  expect(uploads).toBe(1);
},10000);

it('cancels a request on lock, checks revision after decryption, and consumes one preview once',async()=>{
  const first=open('a'),second=open('b');
  first.store.saveSnippet(item);
  await first.run(send);
  const session=new AbortController();
  const p=await second.service.preview(receive,session.signal);
  const op=second.service.apply(receive,p!.id,session.signal);
  session.abort();
  await expect(op).rejects.toThrow();
  expect(second.store.getSnippets()).toHaveLength(0);
  await expect(second.service.apply(receive,p!.id)).rejects.toThrow();
  const draft=await second.service.preview(receive);
  const pending=second.service.apply(receive,draft!.id);
  await new Promise(done=>setTimeout(done,20));
  second.store.saveSettings({fontSize:19});
  await expect(pending).rejects.toThrow(/变化/);
  expect(open('b').store.getSettings().fontSize).toBe(19);
  expect(second.store.getSnippets()).toHaveLength(0);
},12000);
