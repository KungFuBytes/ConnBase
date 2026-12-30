import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {AppStore} from '../src/main/storage/appStore';
import {SyncService} from '../src/main/sync/service';
import {encodeSnapshot,decodeSnapshot} from '../src/main/sync/envelope';
import {snippetKey} from '../src/main/sync/snippetProfiles';
import {allScope,initialScope,type SyncRequest,type SyncScope,type S3Destination,type SnippetDestination} from '../src/shared/types/sync';
import type {RemoteFile,SyncTransport} from '../src/main/sync/transport';
import {testCrypto} from './fixtures/testCrypto';

const dav={kind:'webdav' as const,url:'https://dav.example.test/private.cbsync',username:'alice',secret:randomUUID()};
const s3:S3Destination={kind:'s3',endpoint:'https://objects.example.test',region:'auto',bucket:'archive',
  objectKey:'资料.zip',forcePathStyle:true,accessKeyId:randomUUID(),secret:randomUUID(),sessionToken:randomUUID(),profileId:''};
const snippets:SnippetDestination[]=(['github','gitee','gitlab'] as const).map((provider,i)=>({
  kind:'snippet',provider,instance:i===2?'https://code.example.test/gitlab':'',id:['abcdef','my-test','23'][i],
  token:randomUUID(),remember:true,
}));
const job={...dav,url:'https://jobs.example.test/team.cbsync',secret:randomUUID()};
const phrase=randomUUID(),jobPhrase=randomUUID();
const request=(scope:SyncScope,direction:'send'|'receive'='send'):SyncRequest=>
  ({direction,scope,destination:{kind:'file'},password:phrase});
const only=(serviceSecrets:string[]):SyncScope=>({...initialScope(true),connections:[],settings:[],serviceSecrets});
const all=(s:AppStore)=>only(s.syncCatalog().services.map(c=>c.id));
let folder:string,archive:string,remote:RemoteFile|undefined,calls:number,allowed:boolean;
const transport:SyncTransport={
  async read(){calls++;return remote;},
  async write(_,signal,raw,etag){
    signal.throwIfAborted();expect(etag).toBe(remote?.etag);
    remote={raw,etag:'"'+randomUUID()+'"'};
  },
};
function open(name:string){
  const dir=join(folder,name),crypto=testCrypto(dir);
  const store=new AppStore(dir,crypto);
  const disk=()=>fs.readFileSync(join(dir,'nexusdb-store.json'),'utf8');
  const state=()=>JSON.parse(crypto.openWorkspace(disk()));
  const reviews:unknown[]=[];
  const sync=new SyncService(store,async()=>archive,transport,undefined,undefined,async prompt=>{
    reviews.push(prompt);return allowed;
  });
  const apply=async(r:SyncRequest)=>sync.apply(r,(await sync.preview(r))!.id);
  return {store,sync,apply,state,disk,reviews};
}
type Desktop=ReturnType<typeof open>;
function remember(d:Desktop,s:SnippetDestination){
  d.store.recordSync({target:snippetKey(s),digest:'1'.repeat(64)},{snippet:d.store.prepareSnippet(s)});
}
function populate(d:Desktop){
  d.store.saveDav(dav);d.store.saveS3(s3);
  for(const s of snippets)remember(d,s);
}
function redacted(...items:unknown[]){
  const text=JSON.stringify(items);
  for(const v of [dav.secret,s3.secret,s3.sessionToken,s3.accessKeyId,...snippets.map(s=>s.token),phrase,jobPhrase,job.secret])
    expect(text).not.toContain(v);
}
let a:Desktop,b:Desktop;
beforeEach(()=>{
  folder=fs.mkdtempSync(join(tmpdir(),'cb-sync-service-'));
  archive=join(folder,'backup.cbsync');calls=0;allowed=true;remote=undefined;
  a=open('a');b=open('b');
});
afterEach(()=>fs.rmSync(folder,{recursive:true,force:true}));

it('rewraps only explicitly chosen accounts on both sides, with no session, timer, receipts or archive password',async()=>{
  populate(a);
  await a.apply({direction:'send',destination:job,scope:initialScope(true),password:jobPhrase,scheduleMinutes:1});
  const plain=a.store.syncSnapshot(allScope());
  expect(plain.serviceSecrets).toEqual([]);
  redacted(plain,a.store.syncCatalog(),a.store.davProfiles(),a.sync.status());
  const scope=all(a.store);
  expect(scope.serviceSecrets).toHaveLength(6);
  const data=a.store.syncSnapshot(scope);
  expect(data.serviceSecrets).toHaveLength(6);
  for(const avoid of [jobPhrase,phrase,'syncSchedule','syncReceipts','profileId','enc:safe:',...scope.serviceSecrets])
    expect(JSON.stringify(data)).not.toContain(avoid);
  const raw=await encodeSnapshot(data,phrase);
  expect(JSON.parse(raw).version).toBe(5);
  redacted(raw);
  await expect(decodeSnapshot(JSON.stringify({...JSON.parse(raw),version:4}),phrase)).rejects.toThrow();
  const reads=calls;
  allowed=false;
  await expect(a.apply(request(scope))).rejects.toThrow(/取消/);
  expect(fs.existsSync(archive)).toBe(false);
  allowed=true;
  await a.apply(request(scope));
  const start=request(allScope(),'receive');
  const first=(await b.sync.preview(start))!;
  redacted(first,a.reviews,fs.readFileSync(archive,'utf8'));
  expect(first.selectionRequired).toBe(true);
  expect(first.catalog!.services).toHaveLength(6);
  await expect(b.sync.apply(start,first.id)).rejects.toThrow();
  const restore=request(only(first.catalog!.services.map(s=>s.id)),'receive');
  const before=b.disk();
  allowed=false;
  await expect(b.apply(restore)).rejects.toThrow(/取消/);
  expect(b.disk()).toBe(before);
  allowed=true;
  const review=(await b.sync.preview(restore))!;
  expect(review.partial).toBe(false);
  expect(review.logins).toHaveLength(6);
  redacted(review,b.reviews);
  await b.sync.apply(restore,review.id);
  expect(calls).toBe(reads);
  const c=open('b');
  redacted(c.disk(),c.state(),c.store.syncCatalog(),c.store.davProfiles());
  expect(c.sync.status()).toBeNull();
  expect(c.state().syncReceipts).toBeUndefined();
  for(const d of [dav,job]){
    const p=c.store.davProfiles().find(p=>p.url===d.url)!;
    expect(c.store.resolveDav({kind:'savedDav',profileId:p.id,url:p.url})).toEqual(d);
  }
  const [{id}]=c.store.s3Profiles();
  expect(id).not.toBe(a.store.s3Profiles()[0].id);
  expect(c.store.resolveS3({...s3,accessKeyId:'',secret:'',sessionToken:'',profileId:id})).toMatchObject({...s3,profileId:id});
  for(const s of snippets)expect(c.store.resolveSnippet({...s,token:''},false)).toEqual(s);
  expect(c.state().snippetProfiles[0].credential).not.toBe(a.state().snippetProfiles[0].credential);
  const again=(await c.sync.preview(restore))!;
  expect(again.counts).toMatchObject({serviceSecrets:0,skipped:6});
  await c.sync.apply(restore,again.id);
  expect(c.store.syncCatalog().services).toHaveLength(6);
},18000);

it('prevents account substitution, extra fields, duplicate accounts, bad URLs and stale contracts',()=>{
  populate(a);
  const data=a.store.syncSnapshot(all(a.store));
  const items=data.serviceSecrets;
  const embedded=new URL(dav.url);
  embedded.username=dav.username;
  embedded.password=randomUUID();
  const d=items.find(p=>p.kind==='webdav')!,s=items.find(p=>p.kind==='s3')!,t=items.find(p=>p.kind==='snippet'&&p.provider==='github')!;
  const before=b.disk();
  for(const serviceSecrets of [null,undefined,{},'all',[d,d],[s,s],[t,t],[{...d,secret:''}],[{...d,password:phrase}],
    [{...d,url:'http://127.0.0.1/file.cbsync'}],[{...d,url:embedded.href}],
    [{...d,username:'ab:c'}],[{...s,profileId:'local'}],[{...s,endpoint:'https://x.test?secret'}],[{...s,sessionToken:'bad value'}],
    [{...t,instance:'https://misdirect.example.test'}],[{...t,token:'bad value'}],[{...t,id:''}],[{...t,remember:false}]]){
    expect(()=>b.store.mergeSnapshot({...data,serviceSecrets} as typeof data)).toThrow();
  }
  expect(()=>b.store.mergeSnapshot({...data,version:4} as unknown as typeof data)).toThrow();
  expect(b.disk()).toBe(before);
  for(const serviceSecrets of [undefined,'all',['bad'],['r0','r0']])
    expect(()=>a.store.syncSnapshot({...allScope(),serviceSecrets} as SyncScope)).toThrow();
  const [p]=a.store.davProfiles();
  const req={kind:'savedDav' as const,url:p.url,profileId:p.id};
  for(const patch of [{url:job.url},{profileId:randomUUID()},{username:'other'},{secret:dav.secret}])
    expect(()=>a.store.resolveDav({...req,...patch})).toThrow();
});

it('preserves mismatched local accounts and allows unrelated credentials to be restored separately',async()=>{
  populate(a);
  const next={...snippets[0],token:randomUUID()};
  remember(b,next);
  b.store.saveDav({...dav,secret:randomUUID()});
  b.store.saveS3({...s3,secret:randomUUID()});
  await a.apply(request(all(a.store)));
  const before=b.disk();
  const preview=(await b.sync.preview(request(allScope(),'receive')))!;
  const rows=preview.catalog!.services;
  expect(rows.filter(row=>row.blocked)).toHaveLength(3);
  for(const row of rows.filter(row=>row.blocked))
    await expect(b.sync.preview(request(only([row.id]),'receive'))).rejects.toThrow(/已有/);
  expect(b.disk()).toBe(before);
  const r=request(only(rows.filter(x=>!x.blocked).map(x=>x.id)),'receive');
  const selection=(await b.sync.preview(r))!;
  expect(selection.partial).toBe(true);
  await b.sync.apply(r,selection.id);
  expect(b.store.resolveSnippet({...next,token:''},false).token).toBe(next.token);
  expect(b.store.s3Profiles()).toHaveLength(1);
  expect(b.store.snippetProfiles()).toHaveLength(3);
},12000);

it('ties the receipt to the restored local IDs and pauses before network access after account removal or rotation',async()=>{
  populate(a);
  const send:SyncRequest={...request(all(a.store)),destination:job};
  await a.apply(send);
  const start={...send,direction:'receive' as const,scope:allScope()};
  const first=(await b.sync.preview(start))!;
  const ids=first.catalog!.services.map(item=>item.id);
  await b.apply({...start,scope:only(ids.slice(0,1))});
  await expect(b.sync.preview({...send,scope:all(b.store)})).rejects.toThrow(/远端/);
  await b.apply({...start,scope:only(ids)});
  const scope=all(b.store);
  await b.apply({...send,scope,scheduleMinutes:1});
  const c=open('b'),active=c.sync.status()!;
  redacted(active);
  const reads=calls;
  remember(c,{...snippets[1],token:randomUUID()});
  expect(await c.sync.scheduled(undefined,active.id)).toBe('paused');
  expect(calls).toBe(reads);
  const draft=await a.sync.preview(request(all(a.store)));
  a.store.forgetDav(a.store.davProfiles()[0].id);
  await expect(a.sync.apply(request(send.scope),draft!.id)).rejects.toThrow(/变化/);
  expect(fs.existsSync(archive)).toBe(false);
},15000);

it('binds a saved WebDAV profile to one file and closes only its own scheduled job on removal',async()=>{
  const saved=a.sync.saveDav(dav);
  expect(a.sync.saveDav(dav)).toEqual(saved);
  expect(()=>a.sync.saveDav({...dav,secret:randomUUID()})).toThrow(/已有/);
  const other=a.sync.saveDav(job);
  const send:SyncRequest={...request(initialScope(true)),scheduleMinutes:5,
    destination:{kind:'savedDav',profileId:saved.id,url:saved.url}};
  for(const patch of [{url:job.url},{secret:''},{profileId:other.id}]){
    await expect(a.sync.preview({...send,destination:{...send.destination,...patch}} as SyncRequest)).rejects.toThrow();
  }
  expect(calls).toBe(0);
  await a.apply(send);
  const again=open('a'),current=again.sync.status()!;
  expect(again.store.syncCatalog().services).toHaveLength(2);
  again.sync.forgetDav(other.id);
  expect(again.sync.status()!.id).toBe(current.id);
  const reads=calls;
  again.sync.forgetDav(saved.id);
  expect(open('a').sync.status()).toBeNull();
  await expect(again.sync.preview(send)).rejects.toThrow(/不符/);
  expect(calls).toBe(reads);
});

it('leaves a snippet token in use untouched, refuses unknown destinations and detects lost device protection',async()=>{
  remember(a,snippets[2]);
  const data=a.store.syncSnapshot(all(a.store));
  const current={...snippets[2],token:randomUUID()};
  const reading=b.store.prepareSnippet(current);
  const before=b.disk();
  const matched=b.store.prepareSnippet(snippets[2]);
  expect(b.store.archiveCatalog(data,matched).services[0].blocked).toBeUndefined();
  expect(b.store.previewSnapshot(data,matched).skipped).toBe(1);
  expect(b.store.archiveCatalog(data,reading).services[0].blocked).toContain('正在使用');
  expect(()=>b.store.mergeSnapshot(data,undefined,reading)).toThrow(/正在使用/);
  const [item]=data.serviceSecrets;
  expect(()=>b.store.mergeSnapshot({...data,serviceSecrets:[{...item,provider:'custom'}]} as unknown as typeof data)).toThrow();
  expect(b.disk()).toBe(before);
  const copied=a.state().snippetProfiles;
  const file=join(folder,'b','nexusdb-store.json');
  fs.writeFileSync(file,testCrypto(join(folder,'b')).sealWorkspace(JSON.stringify({...b.state(),snippetProfiles:copied})));
  const invalid=b.disk();
  const broken=open('b');
  expect(()=>broken.store.syncSnapshot(all(broken.store))).toThrow(/无法读取/);
  expect(()=>broken.store.mergeSnapshot(data)).toThrow(/无法读取/);
  expect(b.disk()).toBe(invalid);
});

it('rejects an over-quota restore as a whole and removes all protected logins on clear',()=>{
  populate(a);
  for(let i=0;i<32;i++)b.store.saveDav({...dav,url:'https://dav.example.test/'+i+'.cbsync'});
  const before=b.disk();
  expect(()=>b.store.mergeSnapshot(a.store.syncSnapshot(all(a.store)))).toThrow(/32/);
  expect(b.disk()).toBe(before);
  expect(b.store.s3Profiles()).toEqual([]);
  expect(b.store.snippetProfiles()).toEqual([]);
  a.store.clearCredentials();
  const after=open('a');
  expect(after.store.syncCatalog().services).toEqual([]);
  expect(after.store.davProfiles()).toEqual([]);
  expect(after.store.s3Profiles()).toEqual([]);
  expect(after.store.snippetProfiles().every(p=>!p.hasToken)).toBe(true);
});

it('extracts a one-off S3 job login without the archive password, rejects recurring self-replacement and stale job IDs',async()=>{
  const scope=initialScope(true);
  const stage=a.store.prepareSchedule(s3,jobPhrase,1,scope,a.store.syncSnapshot(scope));
  a.store.recordSync({target:stage.target,digest:'3'.repeat(64)},{schedule:stage});
  const jobOnly=all(a.store);
  expect(jobOnly.serviceSecrets).toHaveLength(1);
  const exported=a.store.syncSnapshot(jobOnly);
  expect(JSON.stringify(exported)).not.toContain(jobPhrase);
  expect(exported.serviceSecrets[0]).toMatchObject({kind:'s3',accessKeyId:s3.accessKeyId,secret:s3.secret,sessionToken:s3.sessionToken});
  b.store.mergeSnapshot(exported);
  expect(b.store.s3Profiles()).toHaveLength(1);
  expect(b.sync.status()).toBeNull();
  await expect(a.sync.preview({...request(jobOnly),destination:dav,scheduleMinutes:1})).rejects.toThrow(/定时任务/);
  expect(calls).toBe(0);
  a.sync.removeSchedule(stage.id);
  expect(()=>a.store.syncSnapshot(jobOnly)).toThrow(/范围/);
});
