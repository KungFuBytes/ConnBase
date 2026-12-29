import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {AppStore} from '../src/main/storage/appStore';
import {SyncService} from '../src/main/sync/service';
import {SyncRefusal} from '../src/main/sync/transport';
import {decodeSnapshot} from '../src/main/sync/envelope';
import type {RemoteFile,SyncTransport} from '../src/main/sync/transport';
import {allScope,initialScope,type SyncRequest} from '../src/shared/types/sync';
import {testCrypto} from './fixtures/testCrypto';

const dest={kind:'webdav' as const,url:'https://sync.example.test/group/work.cbsync',
  username:'schedule-test-user',secret:randomUUID()};
const send:SyncRequest={direction:'send',destination:dest,password:randomUUID(),
  scope:initialScope(true),scheduleMinutes:1};
const manual:SyncRequest={...send,scheduleMinutes:undefined};
const receive:SyncRequest={...manual,direction:'receive',scope:allScope()};
const item={id:'one',title:'标题',tags:[],content:'SELECT 729',createdAt:'',updatedAt:'',dbType:'mysql'};
let dir:string,store:AppStore,service:SyncService,remote:RemoteFile|undefined,writes:number,reads:number;
let dav:SyncTransport;
const load=()=>{
  store=new AppStore(dir,testCrypto(dir));
  service=new SyncService(store,async()=>{throw Error('no picker');},dav);
};
const disk=()=>readFileSync(join(dir,'nexusdb-store.json'),'utf8');
const sync=async (req:SyncRequest)=>service.apply(req,(await service.preview(req))!.id);
const later=()=>vi.setSystemTime(Date.now()+60001);
beforeEach(()=>{
  vi.useFakeTimers({toFake:['Date']});
  dir=mkdtempSync(join(tmpdir(),'cb-dav-timer-'));
  remote=undefined;writes=0;reads=0;
  dav={
    async read(d){reads++;expect(d).toEqual(dest);return remote&&{...remote};},
    async write(d,signal,raw,tag){
      expect(d).toEqual(dest);signal.throwIfAborted();
      if(tag!==remote?.etag)throw Error('stale write');
      remote={raw,etag:'"'+(++writes)+'"'};
    }
  };
  load();
});
afterEach(()=>{vi.useRealTimers();rmSync(dir,{recursive:true,force:true});});

it('only enables an approved WebDAV schedule after readback, binding interval, SQL scope and both secrets to preview',async()=>{
  for(const req of [{...send,direction:'receive'}, {...send,destination:{kind:'file'}},
    ...[0,0.5,-1,'60',null,999999].map(scheduleMinutes=>({...send,scheduleMinutes}))]){
    await expect(service.preview(req as SyncRequest)).rejects.toThrow();
  }
  expect(reads).toBe(0);
  for(const change of [{scheduleMinutes:5 as const},{scope:allScope()},{password:randomUUID()},
    {destination:{...dest,secret:randomUUID()}}]){
    const preview=await service.preview(send);
    expect(service.status()).toBeNull();
    await expect(service.apply({...send,...change},preview!.id)).rejects.toThrow();
  }
  const read=dav.read;
  dav.read=async(d,s)=>writes?undefined:read(d,s);
  await expect(sync(send)).rejects.toThrow(/确认/);
  load();
  expect(service.status()).toBeNull();
  expect(writes).toBe(1);
},12000);

it('resumes on restart, skips unchanged snapshots, limits SQL, retains encrypted credentials locally only',async()=>{
  await sync(send);
  const status=service.status()!;
  expect(status).toMatchObject({location:dest.url,minutes:1,scope:initialScope(true),running:false});
  const stored=JSON.parse(testCrypto(dir).openWorkspace(disk()));
  for(const s of [dest.secret,send.password,dest.username]){
    for(const value of [disk(),JSON.stringify(stored),JSON.stringify(status),remote!.raw])expect(value).not.toContain(s);
  }
  expect(stored.syncSchedule.credential).toMatch(/^enc:safe:/);
  load();
  store.saveSnippet(item);
  const originalReads=reads;
  later();
  expect(await service.scheduled()).toBe('unchanged');
  expect(reads).toBe(originalReads);
  store.saveSettings({theme:'dark'});
  expect(await service.scheduled()).toBe('deferred');
  later();
  expect(await service.scheduled()).toBe('uploaded');
  expect(writes).toBe(2);
  const downloaded=await decodeSnapshot(remote!.raw,send.password);
  expect(downloaded.settings.theme).toBe('dark');
  expect(downloaded.snippets).toEqual([]);
  for(const avoid of [dest.url,dest.username,dest.secret,send.password,'syncSchedule','syncReceipts'])
    expect(JSON.stringify(downloaded)).not.toContain(avoid);
  expect(service.status()!.lastUpload).toBeGreaterThan(status.lastUpload);
  load();later();
  expect(await service.scheduled()).toBe('unchanged');
  expect(writes).toBe(2);
},12000);

it('refuses changed, deleted and weakly versioned files and preserves a pause across restarts',async()=>{
  await sync(send);
  const original=remote!;
  const before=disk();
  for(const value of [undefined,{...original,raw:'other'},{...original,etag:'W/"v1"'}]){
    writeFileSync(join(dir,'nexusdb-store.json'),before);
    load();remote=value;
    store.saveSettings({theme:'dark'});later();
    expect(await service.scheduled()).toBe('paused');
    load();later();
    expect(service.status()?.paused).toBe('remote');
    expect(await service.scheduled()).toBe('deferred');
    expect(remote).toEqual(value);
    expect(writes).toBe(1);
  }
},12000);

it('delays for manual previews, aborts on lock or removal, and never starts a second job',async()=>{
  await sync(send);
  const id=service.status()!.id;
  store.saveSettings({theme:'dark'});later();
  const preview=await service.preview(manual);
  expect(await service.scheduled()).toBe('deferred');
  service.cancel();
  await expect(service.apply(manual,preview!.id)).rejects.toThrow();
  const controller=new AbortController();
  let pending!:AbortSignal;
  dav.read=async(_d,s)=>new Promise((_,reject)=>{
    pending=s;
    s.addEventListener('abort',()=>reject(Error('stopped')),{once:true});
  });
  const check=service.scheduled(controller.signal);
  expect(service.status()?.running).toBe(true);
  expect(await service.scheduled()).toBe('deferred');
  service.cancel();
  expect(pending.aborted).toBe(false);
  controller.abort();
  expect(await check).toBe('deferred');
  expect(writes).toBe(1);
  later();
  const again=service.scheduled();
  expect(()=>service.removeSchedule(randomUUID())).toThrow();
  expect(pending.aborted).toBe(false);
  service.removeSchedule(id);
  expect(pending.aborted).toBe(true);
  expect(await again).toBe('deferred');
  load();expect(service.status()).toBeNull();
  expect(JSON.parse(testCrypto(dir).openWorkspace(disk())).syncSchedule).toBeUndefined();
},12000);

it('retries a failed read, never retries an uncertain PUT, and ignores changes during preparation',async()=>{
  await sync(send);
  store.saveSettings({theme:'dark'});later();
  const read=dav.read;
  dav.read=async()=>{throw Error(dest.secret);};
  expect(await service.scheduled()).toBe('retry');
  expect(service.status()?.retry).toBe(true);
  expect(JSON.stringify(service.status())).not.toContain(dest.secret);
  expect(await service.scheduled()).toBe('deferred');
  dav.read=async(d,s)=>{store.saveSettings({fontSize:21});return read(d,s);};
  later();expect(await service.scheduled()).toBe('deferred');
  expect(writes).toBe(1);
  dav.read=read;
  const write=dav.write;
  dav.write=async(...args)=>{await write(...args);throw Error(dest.secret);};
  later();expect(await service.scheduled()).toBe('paused');
  expect(service.status()?.paused).toBe('verify');
  load();later();
  expect(await service.scheduled()).toBe('deferred');
  expect(writes).toBe(2);
},12000);

it('stops after a server refuses the saved credentials instead of repeatedly sending them',async()=>{
  await sync(send);
  store.saveSettings({theme:'dark'});later();
  let attempts=0;
  dav.read=async()=>{attempts++;throw new SyncRefusal('credentials',dest.secret);};
  expect(await service.scheduled()).toBe('paused');
  load();later();
  expect(service.status()?.paused).toBe('credentials');
  expect(JSON.stringify(service.status())).not.toContain(dest.secret);
  expect(await service.scheduled()).toBe('deferred');
  expect(attempts).toBe(1);
  expect(writes).toBe(1);
});

it('protects against forwarding restored data, allows explicit replacement and clears with local credentials',async()=>{
  await sync({...send,scope:allScope()});
  const old=service.status()!;
  store.saveSnippet(item);
  expect(await service.scheduled(undefined,old.id)).toBe('uploaded');
  expect((await decodeSnapshot(remote!.raw,send.password)).snippets[0].content).toBe(item.content);
  await sync(receive);
  expect(service.status()?.paused).toBe('restored');
  later();expect(await service.scheduled()).toBe('deferred');
  await sync({...send,scope:allScope(),scheduleMinutes:60});
  expect(service.status()?.id).not.toBe(old.id);
  await expect(service.scheduled(undefined,old.id)).rejects.toThrow();
  await sync({...manual,scope:allScope()});
  expect(service.status()).toBeNull();
  await sync({...send,scope:allScope()});
  store.clearCredentials();
  load();expect(service.status()).toBeNull();
},20000);

it('rejects corrupted schedules on disk without overwriting the original workspace',async()=>{
  await sync(send);
  const crypto=testCrypto(dir);
  const state=JSON.parse(crypto.openWorkspace(disk()));
  for(const patch of [{minutes:2},{credential:'plaintext'},{password:'invalid'},{location:'http://test.invalid/a.cbsync'},
    {paused:'unknown'},{lastUpload:-1},{scope:{...allScope(),settings:['invalid']}}]){
    const bad=crypto.sealWorkspace(JSON.stringify({...state,syncSchedule:{...state.syncSchedule,...patch}}));
    writeFileSync(join(dir,'nexusdb-store.json'),bad);
    expect(load).toThrow(/原文件已保留/);
    expect(disk()).toBe(bad);
  }
},10000);
