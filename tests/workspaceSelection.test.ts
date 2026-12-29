import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {AppStore} from '../src/main/storage/appStore';
import {SyncService} from '../src/main/sync/service';
import {decodeSnapshot,encodeSnapshot} from '../src/main/sync/envelope';
import {allScope,type SyncRequest,type SyncScope} from '../src/shared/types/sync';
import type {ConnectionConfig} from '../src/shared/types/connection';
import type {RemoteFile,SyncTransport} from '../src/main/sync/transport';
import {testCrypto} from './fixtures/testCrypto';

const password=randomUUID();
const destination={kind:'webdav' as const,url:'https://dav.example.test/range.cbsync',username:'tester',secret:randomUUID()};
const subset:SyncScope={...allScope(),models:[],profiles:[],connections:['second'],snippets:['chosen'],settings:['theme'],pins:true};
const request=(scope:SyncScope,direction:'send'|'receive'='send'):SyncRequest=>({direction,destination,password,scope});
const db:ConnectionConfig={id:'first',name:'未选环境',type:'mysql',env:'dev',host:'omitted.example.test',
  port:3306,tags:['内部'],groupId:'grp-local',createdAt:'',updatedAt:'',readOnly:true,password:randomUUID(),
  ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true}};
const sql={id:'chosen',title:'看板',content:'SELECT 42',dbType:'mysql',tags:[],createdAt:'',updatedAt:'',
  database:'inventory',connectionId:'second'};
const object={type:'table' as const,database:'inventory',name:'products'};
let dir:string,remote:RemoteFile|undefined,writes:number,reads:number;
const transport:SyncTransport={
  async read(){reads++;return remote&&{...remote};},
  async write(_,signal,raw,etag){
    signal.throwIfAborted();expect(etag).toBe(remote?.etag);remote={raw,etag:'"'+(++writes)+'"'};
  }
};
function open(name:string){
  const path=join(dir,name),store=new AppStore(path,testCrypto(path));
  const service=new SyncService(store,async()=>join(dir,'selected.cbsync'),transport);
  const sync=async(req:SyncRequest)=>service.apply(req,(await service.preview(req))!.id);
  return {store,service,sync,path};
}
let source:ReturnType<typeof open>;
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'cb-scope-'));
  remote=undefined;writes=reads=0;
  source=open('local');
  const {store}=source;
  store.saveConnection(db);
  store.saveConnection({...db,id:'second',name:'测试连接',host:'qa.example.test',tags:['测试'],groupId:undefined},'所选组');
  store.saveObjectPin('first',{...object,name:'omitted_pin'});
  store.saveObjectPin('second',object);
  store.saveSnippet(sql);
  store.saveSnippet({...sql,id:'omitted',title:'未选查询',content:'SELECT 88',connectionId:db.id});
  store.saveSettings({theme:'dark',fontSize:23,sidebarWidth:327});
});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('projects dependencies before encryption, hides SQL bodies in the picker and excludes nonselected metadata',async()=>{
  const {store}=source;
  const catalog=store.syncCatalog();
  expect(catalog.connections.map(c=>c.id)).toEqual(['first','second']);
  expect(catalog.snippets).toHaveLength(2);
  for(const s of [sql.content,'SELECT 88',db.password!])expect(JSON.stringify(catalog)).not.toContain(s);
  const data=store.syncSnapshot(subset);
  expect(data.settings).toEqual({theme:'dark'});
  expect(data.groups.map(g=>g.name)).toEqual(['所选组']);
  expect(data.tagNames).toEqual(['测试']);
  expect(data.connections).toMatchObject([{id:'c0',name:'测试连接',groupId:'g0'}]);
  expect(data.snippets).toMatchObject([{id:'s0',connectionId:'c0',database:'inventory',content:'SELECT 42'}]);
  expect(data.pins).toEqual([{connectionId:'c0',object}]);
  for(const s of ['未选','omitted','内部','first','second','chosen',db.password!])expect(JSON.stringify(data)).not.toContain(s);
  expect(await decodeSnapshot(await encodeSnapshot(data,password),password)).toEqual(data);
  const onlySql=store.syncSnapshot({...subset,connections:[],settings:[]});
  expect(onlySql).toMatchObject({connections:[],groups:[],tagNames:[],pins:[],settings:{}});
  expect(onlySql.snippets[0]).not.toHaveProperty('connectionId');
  expect(onlySql.snippets[0]).not.toHaveProperty('database');
  expect(store.syncSnapshot({...subset,pins:false}).pins).toEqual([]);
  store.saveSnippet({...sql,id:'large',content:'x'.repeat(8*1024*1024)});
  expect(()=>store.syncSnapshot(allScope())).toThrow(/8 MiB/);
  expect(store.syncSnapshot(subset).snippets).toHaveLength(1);
},16000);

it('rejects old requests, invalid or missing selections, unsupported files and malformed settings without side effects',async()=>{
  const {store,service}=source;
  const old={...request(subset),scope:undefined,includeSql:true,applySettings:true};
  await expect(service.preview(old as unknown as SyncRequest)).rejects.toThrow();
  for(const patch of [{pins:1},{settings:['confirmBeforeDestructive']},{settings:['theme','theme']},
    {snippets:['gone']},{connections:['first','first']},{connections:['missing']},{snippets:[12]},
    {connections:[],settings:[],snippets:[]},{includeSecrets:true}]){
    await expect(service.preview(request({...subset,...patch} as SyncScope))).rejects.toThrow();
  }
  const data=store.syncSnapshot(subset);
  const next=open('other');
  for(const change of [{version:1},{coverage:undefined},{settings:{theme:'unknown'}},{settings:{fontSize:0}},
    {settings:{pluginLocale:'@@'}},{settings:{sidebarWidth:999}},{settings:{defaultPageSize:-2}},
    {coverage:{...data.coverage,pins:false}},{settings:{confirmBeforeDestructive:false}}]){
    expect(()=>next.store.mergeSnapshot({...data,...change} as typeof data)).toThrow();
  }
  expect(next.store.getConnections()).toHaveLength(0);
  expect(writes).toBe(0);
  const preview=await service.preview(request(subset));
  await expect(service.apply(request({...subset,settings:'all'}),preview!.id)).rejects.toThrow(/预览/);
  expect(writes).toBe(0);
});

it('re-previews only the same source, applies selected settings and rows, and never grants overwrite on partial restore',async()=>{
  await source.sync(request(allScope()));
  const b=open('b');
  const receive=request(allScope(),'receive');
  const first=await b.service.preview(receive);
  expect(first!.catalog!.snippets).toHaveLength(2);
  expect(JSON.stringify(first)).not.toContain(sql.content);
  const chosen={...receive,scope:{...subset,connections:['c1'],snippets:['s1']}};
  const narrowed=await b.service.preview(chosen,undefined,first!.id);
  expect(narrowed!.counts).toMatchObject({connections:1,snippets:1,pins:1,tags:1,groups:1});
  expect(narrowed!.partial).toBe(true);
  expect(narrowed!.settings).toEqual({theme:'dark'});
  expect(b.store.getSnippets()).toEqual([]);
  await b.service.apply(chosen,narrowed!.id);
  const dbs=b.store.getConnections();
  expect(dbs.map(c=>c.name)).toEqual(['测试连接']);
  expect(b.store.getSnippets()).toMatchObject([{content:sql.content,connectionId:dbs[0].id}]);
  expect(b.store.getSettings()).toMatchObject({theme:'dark',fontSize:13});
  expect(b.store.getObjectPins(dbs[0].id)).toHaveLength(1);
  await expect(b.service.preview(request(allScope()))).rejects.toThrow(/另一台|完整恢复/);
  await b.sync(receive);
  await b.sync(request(allScope()));
  expect(writes).toBe(2);
  const c=open('c');
  const draft=await c.service.preview(receive);
  remote={raw:'changed',etag:'"3"'};
  await expect(c.service.preview(chosen,undefined,draft!.id)).rejects.toThrow(/变化/);
  expect(c.store.getConnections()).toHaveLength(0);
},20000);

it('uses the same local file for changed restore options and unbinds SQL without its original connection',async()=>{
  const file={kind:'file' as const};
  await source.sync({...request(allScope()),destination:file});
  const b=open('b');
  let picks=0;
  const service=new SyncService(b.store,async()=>{picks++;return join(dir,'selected.cbsync');});
  const initial={...request(allScope(),'receive'),destination:file};
  const first=await service.preview(initial);
  const only={...initial,scope:{...subset,connections:[],snippets:['s1'],settings:[]}};
  const draft=await service.preview(only,undefined,first!.id);
  expect(draft!.detached).toBe(1);
  await service.apply(only,draft!.id);
  expect(picks).toBe(1);
  expect(b.store.getConnections()).toEqual([]);
  expect(b.store.getSnippets()[0].connectionId).toBeUndefined();
  expect(b.store.getSnippets()[0].database).toBeUndefined();
  expect(b.store.getSettings().theme).toBe('light');
},14000);

it('binds an existing remote to the selected IDs including remapping after a full restore',async()=>{
  await source.sync(request(subset));
  for(const changed of [allScope(),{...subset,connections:['first']},{...subset,snippets:['omitted']},
    {...subset,pins:false},{...subset,settings:['fontSize'] as const}]){
    await expect(source.service.preview(request(changed as SyncScope))).rejects.toThrow(/范围/);
  }
  expect(writes).toBe(1);
  const b=open('other');
  await b.sync(request(allScope(),'receive'));
  const scope={...subset,connections:[b.store.getConnections()[0].id],snippets:[b.store.getSnippets()[0].id]};
  await b.sync(request(scope));
  expect(writes).toBe(2);
  await expect(source.service.preview(request(subset))).rejects.toThrow(/另一台/);
},20000);

it('keeps scheduled lists stable through restart, ignores unrelated edits and pauses before any write on removal',async()=>{
  await source.sync({...request(subset),scheduleMinutes:1});
  const b=open('local');
  const status=b.service.status()!;
  expect(status.scope).toEqual(subset);
  const before=reads;
  b.store.saveSnippet({...sql,id:'later',title:'后来',content:'SELECT 29'});
  b.store.saveSettings({fontSize:16});
  expect(await b.service.scheduled(undefined,status.id)).toBe('unchanged');
  expect(reads).toBe(before);
  b.store.saveSnippet({...sql,content:'SELECT 47'});
  expect(await b.service.scheduled(undefined,status.id)).toBe('uploaded');
  expect((await decodeSnapshot(remote!.raw,password)).snippets.map(s=>s.content)).toEqual(['SELECT 47']);
  const after=reads;
  b.store.deleteSnippet(sql.id);
  expect(await b.service.scheduled(undefined,status.id)).toBe('paused');
  expect(open('local').service.status()!.paused).toBe('scope');
  expect(writes).toBe(2);
  expect(reads).toBe(after);
  const file=join(b.path,'nexusdb-store.json'),crypto=testCrypto(b.path);
  const state=JSON.parse(crypto.openWorkspace(readFileSync(file,'utf8')));
  delete state.syncSchedule.scope;
  state.syncSchedule.includeSql=true;
  const bad=crypto.sealWorkspace(JSON.stringify(state));
  writeFileSync(file,bad);
  expect(()=>open('local')).toThrow(/原文件已保留/);
  expect(readFileSync(file,'utf8')).toBe(bad);
},15000);

it('checks the original endpoint before any re-preview request, including account changes',async()=>{
  await source.sync(request(subset));
  const b=open('reader');
  const receive=request(allScope(),'receive');
  for(const changed of [{url:'https://other.example.test/changed.cbsync'},{username:'other'}]){
    const original=await b.service.preview(receive);
    const before=reads;
    await expect(b.service.preview({...receive,destination:{...destination,...changed}},undefined,original!.id))
      .rejects.toThrow(/变化|预览/);
    expect(reads).toBe(before);
    expect(b.store.getConnections()).toEqual([]);
  }
},10000);

it('does not accept data hidden by a selection or an envelope from the previous contract',async()=>{
  const data=source.store.syncSnapshot(subset);
  const raw=await encodeSnapshot(data,password);
  expect(JSON.parse(raw).version).toBe(4);
  await expect(decodeSnapshot(JSON.stringify({...JSON.parse(raw),version:3}),password)).rejects.toThrow();
  const bad=[{...data,tagNames:[...data.tagNames,'stray']},
    {...data,groups:[...data.groups,{...data.groups[0],id:'g1',name:'stray'}]},
    {...data,coverage:{...data.coverage,allSettings:true}}];
  for(const snapshot of bad)await expect(encodeSnapshot(snapshot,password)).rejects.toThrow();
});
