import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {AppStore} from '../src/main/storage/appStore';
import {SyncService} from '../src/main/sync/service';
import {sensitiveReview} from '../src/main/sync/review';
import {decodeSnapshot,encodeSnapshot} from '../src/main/sync/envelope';
import {allScope,initialScope,type SyncRequest,type SyncScope} from '../src/shared/types/sync';
import type {ConnectionConfig} from '../src/shared/types/connection';
import type {RemoteFile,SyncTransport} from '../src/main/sync/transport';
import {testCrypto} from './fixtures/testCrypto';

const password=randomUUID(),phrase=randomUUID(),dbKey=randomUUID(),proxyKey=randomUUID(),jumpKey=randomUUID();
const proxy={name:'入口',env:'dev' as const,kind:'http-connect' as const,host:'gate.test',port:8080,
  auth:'password' as const,username:'proxy-login',password:proxyKey};
const jump={name:'中转',env:'dev' as const,kind:'ssh' as const,host:'ssh.test',port:22,username:'ops',
  fingerprint:'SHA256:'+'a'.repeat(43),auth:'privateKey' as const,privateKey:jumpKey,passphrase:phrase};
const config:ConnectionConfig={id:'db-a',env:'dev',type:'mysql',name:'库存',host:'inventory.test',port:3306,
  username:'tester',password:dbKey,readOnly:true,createdAt:'',updatedAt:'',
  ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:true,rejectUnauthorized:true}};
const request=(scope:SyncScope,direction:'send'|'receive'='send'):SyncRequest=>({
  direction,scope,password,destination:{kind:'webdav',url:'https://dav.example.test/work.cbsync',username:'qa',secret:phrase}
});
let dir:string,source:AppStore,target:AppStore,scope:SyncScope,remote:RemoteFile|undefined,writes:number,reads:number;
const open=(name:string)=>new AppStore(join(dir,name),testCrypto(join(dir,name)));
const disk=()=>readFileSync(join(dir,'target','nexusdb-store.json'));
const ref=({id,revision}:{id:string;revision:string})=>({id,revision});
const transport:SyncTransport={
  async read(){reads++;return remote&&{...remote};},
  async write(_,signal,raw,etag){
    signal.throwIfAborted();expect(etag).toBe(remote?.etag);remote={raw,etag:'"'+(++writes)+'"'};
  }
};
const accept: string[]=[];
function service(s:AppStore,approved=true){
  return new SyncService(s,async()=>null,transport,undefined,undefined,async review=>{
    accept.push(JSON.stringify(review));return approved;
  });
}
const apply=async(s:SyncService,r:SyncRequest)=>s.apply(r,(await s.preview(r))!.id);
function clean(value:unknown){
  for(const item of [password,phrase,dbKey,proxyKey,jumpKey,'enc:safe:'])expect(JSON.stringify(value)).not.toContain(item);
}
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'cb-route-sync-'));
  source=open('source');target=open('target');remote=undefined;writes=reads=accept.length=0;
  const exit=source.saveNetworkProfile(jump),entry=source.saveNetworkProfile(proxy);
  source.saveNetworkProfile({...proxy,name:'未选',host:'excluded.test',env:'prod'});
  const route=[ref(entry),ref(exit)];
  source.saveConnection({...config,route});
  source.saveConnection({...config,id:'db-b',name:'另一目标',host:'other.test',route});
  scope={...initialScope(true),connections:[config.id],profiles:[entry.id,exit.id],profileSecrets:[exit.id,entry.id],
    connectionSecrets:[config.id],settings:[]};
});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('keeps all logins and network profiles out by default and preserves ordered scoped metadata on request',()=>{
  const safe=source.syncSnapshot(initialScope(true));
  expect(safe.profiles).toEqual([]);
  expect(safe.connections[0].route).toBe('unbound');
  expect(JSON.stringify(safe)).not.toContain(proxy.host);
  const data=source.syncSnapshot({...scope,connectionSecrets:[],profileSecrets:[]});
  expect(data.profiles.map(p=>p.id)).toEqual(['n0','n1']);
  expect(data.routes).toEqual({c0:['n1','n0']});
  expect(data.connections).toHaveLength(1);
  clean(data);clean(source.syncCatalog());
  for(const value of [config.id,'excluded.test','other.test',...source.listNetworkProfiles().flatMap(p=>[p.id,p.revision])])
    expect(JSON.stringify(data)).not.toContain(value);
  const before=disk();
  expect(target.previewSnapshot(data)).toMatchObject({profiles:2,connections:1});
  expect(disk()).toEqual(before);
  target.mergeSnapshot(data);
  const again=open('target');
  expect(again.listNetworkProfiles().map(p=>p.ready)).toEqual([false,false]);
  expect(again.getConnections()[0].route).toEqual(again.listNetworkProfiles().reverse().map(ref));
  expect(()=>again.resolveConnection(again.getConnections()[0])).toThrow(/路由/);
  expect(again.mergeSnapshot(data)).toMatchObject({profiles:0,connections:0});
});

it('can save standalone profiles, and never shortens a partial or stale chain or forwards its database password',()=>{
  const single={...scope,profiles:[scope.profileSecrets[0]],connectionSecrets:[],profileSecrets:[]};
  const data=source.syncSnapshot(single);
  expect(data.routes).toEqual({});
  target.mergeSnapshot(data);
  expect(target.getConnections()[0].route).toBe('unbound');
  expect(()=>source.syncSnapshot({...single,connectionSecrets:[config.id]})).toThrow();
  expect(()=>source.syncSnapshot({...scope,profileSecrets:[]})).toThrow();
  const only=source.syncSnapshot({...single,connections:[],profileSecrets:single.profiles});
  expect(only.connections).toEqual([]);
  expect(only.profiles[0].name).toBe(jump.name);
  source.saveNetworkProfile({...jump,replace:ref(source.listNetworkProfiles()[0])});
  expect(()=>source.syncSnapshot(scope)).toThrow();
  expect(source.syncSnapshot(allScope()).routes).toEqual({});
});

it('re-protects only approved logins on the other device, handles collisions once and never borrows local secrets',async()=>{
  const old=target.saveNetworkProfile({...jump,name:'中转',privateKey:randomUUID()});
  const oldDb=target.saveConnection({...config,route:[ref(old)],password:randomUUID()});
  const data=source.syncSnapshot(scope);
  const raw=await encodeSnapshot(data,password);
  clean(raw);
  expect(JSON.parse(raw).version).toBe(5);
  const decoded=await decodeSnapshot(raw,password);
  const plan=target.mergeSnapshot(decoded);
  expect(plan.conflicts.map(c=>c.kind)).toEqual(['profile','connection']);
  expect(target.resolveConnection(oldDb).password).not.toBe(dbKey);
  const again=open('target');
  const incoming=again.getConnections()[1];
  expect(again.resolveConnection(incoming).password).toBe(dbKey);
  expect(again.openNetworkRoute(incoming.route,'dev')).toMatchObject([{password:proxyKey},{privateKey:jumpKey,passphrase:phrase}]);
  for(const value of [again.getConnections(),again.listNetworkProfiles(),again.syncCatalog()])clean(value);
  for(const secret of [dbKey,phrase,jumpKey,proxyKey])expect(disk().toString()).not.toContain(secret);
  expect(again.mergeSnapshot(data)).toMatchObject({profiles:0,connections:0});
  expect(again.getConnections()).toHaveLength(2);
  expect(again.listNetworkProfiles()).toHaveLength(3);
  expect(again.openNetworkRoute([ref(old)],'dev')[0].privateKey).not.toBe(jumpKey);
});

it('rejects nonportable input, previous schemas, orphan secrets, crossed environments and route tampering atomically',()=>{
  const data=source.syncSnapshot(scope),before=disk();
  const [a,b]=data.profiles;
  for(const change of [{version:4},{profiles:undefined},{profiles:[{...a,credential:'value'},b]},
    {profiles:[{...a,fingerprint:'fake'},b]},{profiles:[a,{...b,env:'prod'}]},
    {profiles:[a,{...b,name:a.name}]},{routes:{c0:['n0','n0']}},{routes:{c0:['n2']}},{routes:{c1:['n0']}},
    {routes:{}},{profileSecrets:{}},{profileSecrets:{n0:{...data.profileSecrets.n0,other:'x'},n1:data.profileSecrets.n1}},
    {connectionSecrets:{c0:{'driver.path':'forbidden'}}},{connectionSecrets:{c2:{password:dbKey}}},
    {connectionSecrets:{c0:{password:''}}},{connectionSecrets:{c0:{password:1234}}}]){
    expect(()=>target.mergeSnapshot({...data,...change} as typeof data)).toThrow();
  }
  for(const patch of [{profiles:undefined},{profiles:['gone']},{profileSecrets:'all'},{connectionSecrets:['db-b']},
    {connectionSecrets:['db-a','db-a']},{profileSecrets:['gone']}]){
    expect(()=>source.syncSnapshot({...scope,...patch} as SyncScope)).toThrow();
  }
  expect(disk()).toEqual(before);
});

const selected:SyncScope={...allScope(),profileSecrets:['n0','n1'],connectionSecrets:['c0']};
it('requires native confirmation before sending or restoring sensitive records, and releases no logins in previews',async()=>{
  const denied=service(source,false),send=request(scope);
  await expect(apply(denied,send)).rejects.toThrow(/取消/);
  expect(writes).toBe(0);
  const writer=service(source);
  const preview=await writer.preview(send);
  expect(preview!.counts).toMatchObject({profiles:2,connections:1,connectionSecrets:1,profileSecrets:2});
  expect(preview!.unbound).toBe(0);
  clean(preview);
  await writer.apply(send,preview!.id);
  expect(writes).toBe(1);
  clean(remote);clean(accept);
  const reader=service(target);
  const initial=request(allScope(),'receive'),restore=request(selected,'receive');
  const first=await reader.preview(initial);
  expect(first!.partial).toBe(true);
  expect(first!.catalog!.profiles.map(p=>p.id)).toEqual(['n0','n1']);
  clean(first);
  const second=await reader.preview(restore,undefined,first!.id);
  expect(second!.partial).toBe(false);
  clean(second);
  await expect(reader.apply(initial,second!.id)).rejects.toThrow(/预览/);
  const before=disk();
  await expect(apply(service(target,false),initial)).rejects.toThrow(/取消/);
  expect(disk()).toEqual(before);
  await apply(reader,restore);
  expect(accept.at(-1)).toContain(jump.fingerprint);
  clean(accept);
  expect(target.resolveConnection(target.getConnections()[0]).password).toBe(dbKey);
  const id=target.getConnections()[0].id;
  const local=target.listNetworkProfiles().map(p=>p.id);
  const update=request({...scope,connections:[id],profiles:local,connectionSecrets:[id],profileSecrets:local});
  await expect(reader.preview({...update,scope:{...update.scope,connectionSecrets:[]}})).rejects.toThrow(/范围/);
  await apply(reader,update);
  expect(writes).toBe(2);
},20000);

it('renumbers partial restores, retains the full ordered route only when complete and withholds overwrite rights',async()=>{
  await apply(service(source),request(scope));
  const b=service(target);
  const partial=request({...allScope(),profiles:['n1'],profileSecrets:['n1']},'receive');
  const preview=await b.preview(partial);
  expect(preview).toMatchObject({partial:true,unbound:1,counts:{profiles:1,profileSecrets:1,connectionSecrets:0}});
  clean(preview);
  await b.apply(partial,preview!.id);
  expect(target.getConnections()[0].route).toBe('unbound');
  expect(target.listNetworkProfiles()[0]).toMatchObject({name:proxy.name,ready:true});
  await expect(b.preview(request(allScope()))).rejects.toThrow(/完整恢复/);
},14000);

it('keeps schedules bound to reviewed logins and pauses on a changed credential before contacting the service',async()=>{
  const scheduled={...request(scope),scheduleMinutes:1 as const};
  await apply(service(source),scheduled);
  const again=open('source'),b=service(again),job=b.status()!;
  clean(job);
  again.saveConnection({...config,route:again.getConnections()[0].route,password:randomUUID()});
  const before=reads;
  expect(await b.scheduled(undefined,job.id)).toBe('paused');
  expect(b.status()?.paused).toBe('scope');
  expect(writes).toBe(1);
  expect(reads).toBe(before);
},10000);

it('keeps URI, API, SSH key and single-jump credentials opt-in and excludes local trust, shares and file references',()=>{
  const uri='mongodb://tester:'+dbKey+'@db.test';
  const a=source.saveConnection({...config,id:'local-uri',name:'Mongo',type:'mongodb',uri,password:undefined});
  const b=source.saveConnection({...config,id:'local-api',name:'Search',type:'elasticsearch',password:undefined,apiKey:dbKey});
  const c=source.saveConnection({...config,id:'local-ssh',name:'SFTP',type:'ssh',password:undefined,sshAuthMethod:'privateKey',
    sshPrivateKey:jumpKey,sshPassphrase:phrase});
  const ssh={...config.ssh,enabled:true,host:jump.host,username:jump.username,password:jumpKey,share:true,
    hostFingerprint:jump.fingerprint};
  const d=source.saveConnection({...config,id:'owner',name:'Owner',ssh});
  const e=source.saveConnection({...config,id:'borrowed',name:'Borrowed',ssh:{...d.ssh,share:undefined,sharedFrom:d.id}});
  const f=source.saveConnection({...config,id:'with-cert',name:'File',ssl:{...config.ssl,caPath:'local.pem'}});
  const g=source.saveConnection({...config,id:'driver-secret',name:'Driver',connectorId:'drivers.demo',connectorSource:'local',
    driverSecrets:{token:randomUUID()}},undefined,[{key:'token',type:'password',label:'令牌'}]);
  const ids=[a.id,b.id,c.id,d.id];
  const summary=source.syncCatalog();
  clean(summary);
  expect(summary.connections.filter(c=>[e.id,f.id,g.id].includes(c.id)).every(c=>!c.login)).toBe(true);
  for(const id of [e.id,f.id,g.id])expect(()=>source.syncSnapshot({...initialScope(true),connectionSecrets:[id]})).toThrow();
  const safe=source.syncSnapshot(initialScope(true));
  clean(safe);
  expect(JSON.stringify(safe)).not.toContain(jump.fingerprint);
  const snap=source.syncSnapshot({...initialScope(true),connections:ids,connectionSecrets:ids});
  expect(JSON.stringify(snap)).not.toContain(d.ssh.shareId!);
  target.mergeSnapshot(snap);
  const again=open('target'),items=again.getConnections().map(c=>again.resolveConnection(c));
  expect(items[0].uri).toBe(uri);
  expect(items[1].apiKey).toBe(dbKey);
  expect(items[2]).toMatchObject({sshPrivateKey:jumpKey,sshPassphrase:phrase});
  expect(items[3].ssh).toMatchObject({hostFingerprint:jump.fingerprint,password:jumpKey});
  expect(items[3].ssh.share).toBeUndefined();
  expect(items[3].ssh.shareId).toBeUndefined();
  expect(again.mergeSnapshot(snap).connections).toBe(0);
});

it('requires approval even if the caller can read the catalog and rechecks state after a native prompt',async()=>{
  const send=request(scope);
  const noConsent=new SyncService(source,async()=>null,transport);
  await expect(apply(noConsent,send)).rejects.toThrow(/取消/);
  const changed=new SyncService(source,async()=>null,transport,undefined,undefined,async()=>{
    source.saveSettings({fontSize:15});
    return true;
  });
  await expect(apply(changed,send)).rejects.toThrow(/变化/);
  expect(writes).toBe(0);
  expect(remote).toBeUndefined();
});

it('preserves separate accounts at identical endpoints, and never silently reuses a credential on a metadata-only restore',()=>{
  const old=target.saveConnection({...config,password:randomUUID()});
  source.saveConnection({...config,route:undefined});
  const data=source.syncSnapshot({...initialScope(true),connections:[config.id],connectionSecrets:[config.id]});
  expect(target.mergeSnapshot(data).connections).toBe(1);
  expect(target.mergeSnapshot(data).connections).toBe(0);
  expect(target.resolveConnection(old).password).not.toBe(dbKey);
  const metadata=source.syncSnapshot({...initialScope(true),connections:[config.id]});
  expect(target.mergeSnapshot(metadata).connections).toBe(1);
  expect(target.mergeSnapshot(metadata).connections).toBe(0);
  expect(target.resolveConnection(target.getConnections()[2]).password).toBeUndefined();
});

it('follows non-sensitive changes on a schedule without opting newly created accounts into credential sync',async()=>{
  const scheduler=service(source);
  const send={...request({...scope,profiles:'all' as const,connections:'all' as const}),scheduleMinutes:1 as const};
  await apply(scheduler,send);
  const id=scheduler.status()!.id;
  const added=source.saveNetworkProfile({...proxy,name:'新配置',password:randomUUID()});
  source.saveConnection({...config,id:'new',route:[ref(added)],password:randomUUID(),name:'新账号'});
  expect(await scheduler.scheduled(undefined,id)).toBe('uploaded');
  const data=await decodeSnapshot(remote!.raw,password);
  expect(data.profiles).toHaveLength(4);
  expect(data.connections).toHaveLength(3);
  expect(Object.keys(data.connectionSecrets)).toEqual(['c0']);
  expect(Object.keys(data.profileSecrets).sort()).toEqual(['n0','n1']);
  expect(accept).toHaveLength(1);
  expect(writes).toBe(2);
},15000);

it('keeps HTTP tunnel tokens separate, encrypted, and restricted to the first hop',()=>{
  const token=randomBytes(32).toString('hex');
  const gateway={kind:'http-tunnel' as const,auth:'token' as const,username:'',name:'隧道',env:'dev' as const,
    host:'db-access.test',port:443,token};
  for(const patch of [{token:undefined},{token:token+'\n'},{token:'1234'},{username:'user'},{auth:'none' as const},
    {host:'https://user@db-access.test'},{host:'db-access.test/path'},{password:'other'},{privateKey:'other'}])
    expect(()=>source.saveNetworkProfile({...gateway,...patch})).toThrow();
  expect(()=>source.saveNetworkProfile({...proxy,token})).toThrow();
  const entry=source.saveNetworkProfile(gateway);
  const exit=source.listNetworkProfiles().find(p=>p.name===jump.name)!;
  const route=[ref(entry),ref(exit)];
  expect(()=>source.saveConnection({...config,id:'reversed',route:route.slice().reverse()})).toThrow(/第一跳/);
  const saved=source.saveConnection({...config,id:'tunnel',name:'隧道内连接',route});
  const copy={...scope,connections:[saved.id],profiles:[entry.id,exit.id],connectionSecrets:[saved.id],
    profileSecrets:[entry.id,exit.id]};
  const metadata=source.syncSnapshot({...copy,connectionSecrets:[],profileSecrets:[]});
  for(const value of [entry,saved,source.syncCatalog(),metadata,source.resolveConnection(saved),
    readFileSync(join(dir,'source','nexusdb-store.json'),'utf8')])expect(JSON.stringify(value)).not.toContain(token);
  expect(source.syncCatalog().profiles.find(p=>p.id===entry.id)?.login).toBe('隧道令牌');
  const data=source.syncSnapshot(copy);
  expect(data.profileSecrets[data.routes.c0[0]]).toEqual({token});
  for(const direction of ['send','receive'] as const){
    const review=sensitiveReview(data,request(copy,direction),'local');
    expect(review.logins.filter(line=>line.endsWith(' · 隧道令牌'))).toHaveLength(1);
    expect(review.tunnelCount).toBe(1);
    expect(JSON.stringify(review)).not.toContain(token);
  }
  expect(sensitiveReview(metadata,request(copy),'local').tunnelCount).toBe(0);
  const bad=structuredClone(data);
  bad.routes.c0.reverse();
  const before=disk();
  expect(()=>target.mergeSnapshot(bad)).toThrow();
  expect(disk()).toEqual(before);
  target.mergeSnapshot(data);
  const again=open('target');
  expect(again.openNetworkRoute(again.getConnections()[0].route,'dev')).toMatchObject([gateway,jump]);
  expect(disk().toString()).not.toContain(token);
  again.clearCredentials();
  expect(()=>again.openNetworkRoute(again.getConnections()[0].route,'dev')).toThrow();
});
