import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {AppStore} from '../src/main/storage/appStore';
import {SyncService} from '../src/main/sync/service';
import {decodeSnapshot,encodeSnapshot} from '../src/main/sync/envelope';
import {allScope,initialScope,type SyncRequest} from '../src/shared/types/sync';
import type {ConnectionConfig} from '../src/shared/types/connection';
import {testCrypto} from './fixtures/testCrypto';

let dir:string,source:AppStore,target:AppStore,path:string;
const load=(name:string)=>new AppStore(join(dir,name),testCrypto(join(dir,name)));
const vault=(name:string)=>readFileSync(join(dir,name,'nexusdb-store.json'));
const db:ConnectionConfig={id:'old-host-id',name:'订单',type:'mysql',env:'dev',groupId:'grp-local',
  host:'db.test',port:3306,username:'analyst',password:'fixture-db-local',note:'excluded-local-note',
  tags:['订货'],readOnly:true,createdAt:'',updatedAt:'',
  ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
  ssl:{enabled:true,rejectUnauthorized:true,caPath:'private-ca.pem'}};
const snippet={id:'old-sql-id',title:'每月',content:'SELECT 177',tags:[],dbType:'mysql',
  createdAt:'',updatedAt:'',connectionId:db.id,database:'orders'};
const pin={type:'table' as const,name:'monthly_orders',database:'orders'};
const send:SyncRequest={direction:'send',destination:{kind:'file'},password:'sample passphrase',scope:allScope()};
const receive:SyncRequest={...send,direction:'receive'};
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'connbase-sync-'));
  path=join(dir,'sample.cbsync');
  source=load('first');target=load('second');
  source.saveConnection(db);source.saveSnippet(snippet);
  source.saveObjectPin(db.id,pin);
  source.saveSettings({theme:'dark',sidebarWidth:312,confirmBeforeDestructive:false});
});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('exports only approved fields with per-archive ids, no stale pins, no automatic route or trust transfer',async()=>{
  const {id,revision}=source.saveNetworkProfile({name:'proxy-label',kind:'http-connect',host:'internal-proxy.test',
    port:3128,env:'dev',auth:'password',username:'proxy-login',password:'fixture-proxy-secret'});
  const routed=source.saveConnection({...db,id:'two',name:'route',route:[{id,revision}]});
  source.saveObjectPin(routed.id,{...pin,name:'previous_name'});
  source.saveConnection({...routed,name:'renamed route'});
  source.addHistory({sql:'not-saved-query'} as never);
  const snapshot=source.syncSnapshot({...allScope(),profiles:[]}),text=JSON.stringify(snapshot);
  expect(snapshot.pins).toHaveLength(1);
  expect(snapshot.connections[1].route).toBe('unbound');
  for(const avoid of ['previous_name',db.password!,db.id,snippet.id,db.note!,'fixture-proxy-secret',id,revision,
    'internal-proxy.test','private-ca.pem','proxy-label','proxy-login','confirmBeforeDestructive','not-saved-query'])
    expect(text).not.toContain(avoid);
  expect(source.syncSnapshot(initialScope(true)).snippets).toEqual([]);
  const raw=await encodeSnapshot(snapshot,send.password);
  for(const value of [send.password,db.host,pin.name,snippet.content])expect(raw).not.toContain(value);
  expect(await decodeSnapshot(raw,send.password)).toEqual(snapshot);
  await expect(decodeSnapshot(raw,'another test phrase')).rejects.toThrow(/口令/);
  await expect(decodeSnapshot(raw.slice(0,-5)+'AAAA"}',send.password)).rejects.toThrow();
  await expect(decodeSnapshot('{"version":0}',send.password)).rejects.toThrow();
},12000);

it('invalid snapshots, embedded secrets, unfamiliar formats and dangling references cannot overwrite the vault',()=>{
  const snap=source.syncSnapshot(allScope());
  const before=vault('second');
  for(const bad of [{...snap,version:0},{...snap,extensions:[]},{...snap,connections:[{...snap.connections[0],uri:'secret'}]},
    {...snap,settings:{...snap.settings,confirmBeforeDestructive:false}},
    {...snap,groups:[{...snap.groups[0],secret:'other'}]}, {...snap,connections:[]},
    {...snap,snippets:[{...snap.snippets[0],content:{}}]}, {...snap,tagNames:['bad\nname']},
    {...snap,pins:[{...snap.pins[0],revision:'local'}]}])
    expect(()=>target.mergeSnapshot(bad as typeof snap)).toThrow();
  expect(vault('second')).toEqual(before);
  expect(target.getConnections()).toHaveLength(0);
});

it('copies conflicts only once with fresh ids, never reuses grants or secrets, preserves security settings',()=>{
  target.saveConnection({...db,id:'present',host:'kept.test',password:'kept-secret'});
  target.saveSnippet({...snippet,id:'local',connectionId:'present',content:'SELECT 123'});
  const snapshot=source.syncSnapshot(allScope());
  const first=target.mergeSnapshot(snapshot);
  expect(first.conflicts).toHaveLength(2);
  expect(first).toMatchObject({connections:1,snippets:1,pins:1});
  const again=load('second');
  const [old,copy]=again.getConnections();
  expect(again.resolveConnection(old).password).toBe('kept-secret');
  expect(copy.id).not.toBe(db.id);
  expect(copy.name).not.toBe(db.name);
  expect(copy.savedSecrets).toBeUndefined();
  expect(again.getObjectPins(copy.id)[0].object).toEqual(pin);
  expect(again.getSnippets().find(s=>s.content===snippet.content)?.connectionId).toBe(copy.id);
  expect(again.getSettings()).toMatchObject({sidebarWidth:312,theme:'dark',confirmBeforeDestructive:true});
  expect(again.mergeSnapshot(snapshot)).toMatchObject({connections:0,snippets:0,pins:0});
  expect(again.getSnippets()).toHaveLength(2);
  expect(again.getConnections()).toHaveLength(2);
});

it('keeps distinct source connections after credential stripping and rebinds each saved query once',()=>{
  source.saveConnection({...db,id:'second-source',password:'another-local-only'});
  source.saveSnippet({...snippet,id:'second-sql',connectionId:'second-source'});
  const snap=source.syncSnapshot(allScope());
  expect(target.mergeSnapshot(snap)).toMatchObject({connections:2,snippets:2});
  expect(target.mergeSnapshot(snap)).toMatchObject({connections:0,snippets:0});
  const rows=target.getConnections();
  expect(rows.every(c=>!c.savedSecrets)).toBe(true);
  expect(new Set(target.getSnippets().map(s=>s.connectionId))).toEqual(new Set(rows.map(c=>c.id)));
});

it('previews without writing, validates both versions on apply and refuses overwrite, stale and cancelled previews',async()=>{
  const a=new SyncService(source,async()=>path),b=new SyncService(target,async()=>path);
  const preview=await a.preview(send);
  expect(JSON.stringify(preview)).not.toContain(snippet.content);
  expect(()=>readFileSync(path)).toThrow();
  await a.apply(send,preview!.id);
  const original=readFileSync(path);
  await expect(a.preview(send)).rejects.toThrow(/新文件/);
  const before=vault('second');
  const pending=await b.preview(receive);
  target.saveSettings({theme:'dark'});
  await expect(b.apply(receive,pending!.id)).rejects.toThrow(/变化/);
  const later=await b.preview(receive);
  writeFileSync(path,'damaged');
  await expect(b.apply(receive,later!.id)).rejects.toThrow();
  expect(target.getConnections()).toHaveLength(0);
  expect(readFileSync(path,'utf8')).toBe('damaged');
  writeFileSync(path,original);
  const cancel=await b.preview(receive);
  b.cancel();
  await expect(b.apply(receive,cancel!.id)).rejects.toThrow();
  const ok=await b.preview(receive);
  expect(ok!.counts).toMatchObject({connections:1,pins:1,snippets:1});
  await b.apply(receive,ok!.id);
  await expect(b.apply(receive,ok!.id)).rejects.toThrow();
  expect(load('second').getConnections()[0].name).toBe(db.name);
  expect(vault('second')).not.toEqual(before);
},18000);
