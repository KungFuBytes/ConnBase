import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {AppStore} from '../src/main/storage/appStore';
import {AgentStore} from '../src/main/agent/agentStore';
import {ExtensionGrants,identity} from '../src/main/plugins/extensionGrants';
import {PanelStorage} from '../src/main/plugins/panelStorage';
import {parsePublishManifest} from '../src/main/tools/localTools';
import {SyncService} from '../src/main/sync/service';
import {decodeSnapshot,encodeSnapshot} from '../src/main/sync/envelope';
import {allScope,initialScope,type SyncRequest,type SyncScope} from '../src/shared/types/sync';
import type {RemoteFile,SyncTransport} from '../src/main/sync/transport';
import {code,extensionBase,runtimes} from './fixtures/toolPackage';
import {testCrypto} from './fixtures/testCrypto';

const spec={...extensionBase,kind:'tool',permissions:['ui:panel','storage:local'],
  extension:{runtime:{...runtimes.quickjs,services:['storage:local']},ui:true,ai:false}};
const tool=parsePublishManifest(spec,code,Buffer.from('<p>Example</p>'),'a'.repeat(64));
const host='https://model.example.test/v1',apiKey=randomUUID(),value=randomUUID(),phrase=randomUUID();
const model={id:'model-local',name:'分析服务',kind:'openai-compatible' as const,baseUrl:host,
  model:'qa-only',temperature:0.6,maxTokens:1024,apiKey};
const panelId=identity(tool)+':indent';
const destination={kind:'webdav' as const,url:'https://dav.example.test/sync.cbsync',username:'qa',secret:randomUUID()};
const selected:SyncScope={...initialScope(true),connections:[],settings:[],models:[model.id],modelSecrets:[model.id],panels:[panelId]};
const receive:SyncScope={...allScope(),modelSecrets:['m0'],panels:[panelId]};
const request=(scope:SyncScope,direction:'send'|'receive'='send'):SyncRequest=>({scope,direction,password:phrase,destination});
let dir:string,remote:RemoteFile|undefined,reads:number,writes:number;
const transport:SyncTransport={
  async read(){reads++;return remote&&{...remote};},
  async write(_,signal,raw,etag){
    signal.throwIfAborted();expect(etag).toBe(remote?.etag);
    remote={raw,etag:'"'+(++writes)+'"'};
  },
};
function open(name:string){
  const folder=join(dir,name),vault=testCrypto(folder);
  const store=new AppStore(folder,vault),agent=new AgentStore(folder,vault);
  const grants=new ExtensionGrants(folder),storage=new PanelStorage(folder,vault,grants);
  const installed=[tool];
  store.attachSyncSources({agent,storage,list:()=>installed});
  const get=(key='indent')=>storage.request(tool,{op:'get',key});
  const set=(text:string,key='indent')=>storage.request(tool,{op:'set',key,value:text});
  const panel=join(folder,'panel-state',identity(tool)+'.json');
  const workspace=join(folder,'nexusdb-store.json'),models=join(folder,'nexusdb-agent.json');
  const disk=()=>[workspace,models,panel].map(p=>fs.existsSync(p)?fs.readFileSync(p,'utf8'):null);
  const reviews:unknown[]=[];
  const service=new SyncService(store,async()=>null,transport,undefined,undefined,async review=>{
    reviews.push(review);return true;
  });
  const sync=async(r:SyncRequest)=>service.apply(r,(await service.preview(r))!.id);
  return {store,agent,grants,get,set,panel,workspace,models,folder,disk,service,sync,reviews,installed};
}
let a:ReturnType<typeof open>,b:ReturnType<typeof open>;
beforeEach(()=>{
  dir=fs.mkdtempSync(join(tmpdir(),'cb-sync-extras-'));remote=undefined;reads=writes=0;
  a=open('a');b=open('b');
  a.agent.saveProfile(model);
  a.agent.saveConfig({activeProfileId:model.id,permissionMode:'auto'});
  b.agent.saveConfig({offlineMode:true,schemaOnlyPrivacy:true,permissionMode:'ask'});
  a.grants.grant(tool,'storage:local',true);
  a.set(value);a.set('excluded-text','exclude');
});
afterEach(()=>{vi.restoreAllMocks();fs.rmSync(dir,{recursive:true,force:true});});

function clean(data:unknown){
  const text=JSON.stringify(data);
  for(const avoid of [apiKey,value,phrase,'excluded-text',a.agent.getConfig().mcpBridge.cliToken])expect(text).not.toContain(avoid);
}

it('selects model and key separately, omits panels by default and never includes IDs, grants or AI policy',async()=>{
  const safe=a.store.syncSnapshot(initialScope(true));
  expect(safe.models).toEqual([]);expect(safe.panels).toEqual([]);clean(safe);
  const catalog=a.store.syncCatalog();
  expect(catalog.models.find(p=>p.id===model.id)).toMatchObject({name:model.name,hasKey:true});
  expect(catalog.panels.map(p=>p.id)).toContain(panelId);
  clean(catalog);
  const meta=a.store.syncSnapshot({...selected,modelSecrets:[],panels:[]});
  expect(meta.models).toEqual([{...model,id:'m0',apiKey:undefined}]);
  expect(meta.modelSecrets).toEqual({});
  clean(meta);
  const data=a.store.syncSnapshot(selected);
  expect(data.panels).toHaveLength(1);
  expect(data.modelSecrets).toEqual({m0:apiKey});
  for(const key of [model.id,'mcpBridge','activeProfileId','permissionMode','excluded-text','storage:local','savedApiKey','isBuiltin'])
    expect(JSON.stringify(data)).not.toContain(key);
  const raw=await encodeSnapshot(data,phrase);
  clean(raw);expect(JSON.parse(raw).version).toBe(5);
  expect(await decodeSnapshot(raw,phrase)).toEqual(data);
  await expect(decodeSnapshot(JSON.stringify({...JSON.parse(raw),version:4}),phrase)).rejects.toThrow();
});

it('restores selected settings, preserves other values, never activates a model or transfers MCP access and is repeatable',async()=>{
  b.grants.grant(tool,'storage:local',true);
  b.set('local');b.set('preserved','other');
  b.agent.saveProfile({...model,id:'already-local',apiKey:randomUUID()});
  const original=b.agent.getConfig();
  const before=b.disk();
  await a.sync(request(selected));
  const first=await b.service.preview(request(allScope(),'receive'));
  clean(first);expect(first!.partial).toBe(true);
  expect(first!.catalog!.panels[0]).toMatchObject({available:true,key:'indent'});
  const restore=request(receive,'receive');
  const review=await b.service.preview(restore,undefined,first!.id);
  expect(review!.partial).toBe(false);
  expect(review!.counts).toMatchObject({models:1,modelSecrets:1,panels:1});
  expect(review!.counts.conflicts.map(c=>c.kind)).toEqual(['model','panel']);
  clean(review);expect(b.disk()).toEqual(before);
  await b.service.apply(restore,review!.id);
  clean(a.reviews);clean(b.reviews);clean(b.disk());clean(b.agent.publicConfig());
  const again=open('b');
  const cfg=again.agent.getConfig();
  expect({...cfg,profiles:original.profiles}).toEqual(original);
  expect(cfg.profiles.slice(0,-1)).toEqual(original.profiles);
  const copy=cfg.profiles.at(-1)!;
  expect(copy).toMatchObject({apiKey,baseUrl:host,model:model.model});
  expect(copy.id).not.toBe(model.id);
  expect(copy.name).not.toBe(model.name);
  expect(again.get()).toBe(value);expect(again.get('other')).toBe('preserved');
  expect(again.get('exclude')).toBeNull();
  const preview=await again.service.preview(restore);
  expect(preview!.counts).toMatchObject({models:0,panels:0,conflicts:[]});
  await again.service.apply(restore,preview!.id);
  expect(again.agent.getConfig().profiles).toHaveLength(cfg.profiles.length);
  await again.sync(request({...selected,models:[copy.id],modelSecrets:[copy.id]}));
  expect(writes).toBe(2);
},18000);

it('shows an unavailable panel in a panels-only archive without applying or granting it, then requires exact consent',async()=>{
  await a.sync(request({...selected,models:[],modelSecrets:[]}));
  const start=request(allScope(),'receive'),restore=request({...allScope(),panels:[panelId]},'receive');
  const before=b.disk();
  const summary=await b.service.preview(start);
  expect(summary!.selectionRequired).toBe(true);
  expect(summary!.catalog!.panels[0].available).toBe(false);
  await expect(b.service.apply(start,summary!.id)).rejects.toThrow();
  await expect(b.service.preview(restore)).rejects.toThrow(/面板/);
  expect(b.grants.state(tool)['storage:local']).toBe(false);
  b.grants.grant(tool,'storage:local',true);
  b.installed[0]={...tool,scriptHash:'b'.repeat(64)};
  await expect(b.service.preview(restore)).rejects.toThrow(/面板/);
  b.installed[0]=tool;
  const preview=await b.service.preview(restore);
  b.grants.grant(tool,'storage:local',false);
  await expect(b.service.apply(restore,preview!.id)).rejects.toThrow(/变化|面板/);
  expect(b.disk()).toEqual(before);
  b.grants.grant(tool,'storage:local',true);
  await b.sync(restore);
  expect(b.get()).toBe(value);
},18000);

it('invalidates previews when a model, key or panel changes and stops automatic reads on loss of access',async()=>{
  const r={...request(selected),scheduleMinutes:1 as const};
  const first=await a.service.preview(r);
  a.set('another');
  await expect(a.service.apply(r,first!.id)).rejects.toThrow(/变化/);
  const next=await a.service.preview(r);
  a.agent.saveProfile({...model,apiKey:randomUUID()});
  await expect(a.service.apply(r,next!.id)).rejects.toThrow(/变化/);
  await a.sync(r);
  const again=open('a'),job=again.service.status()!;
  clean(job);
  again.set('revised');
  expect(await again.service.scheduled(undefined,job.id)).toBe('uploaded');
  const calls=reads;
  again.grants.grant(tool,'storage:local',false);
  expect(await again.service.scheduled(undefined,job.id)).toBe('paused');
  expect(reads).toBe(calls);expect(writes).toBe(2);
},12000);

it('rejects forged settings, privileged model attributes, invalid key selections and oversize payloads',()=>{
  const data=a.store.syncSnapshot(selected);
  const before=b.disk(),[p]=data.panels,[m]=data.models;
  b.grants.grant(tool,'storage:local',true);
  for(const patch of [{version:4},{models:undefined},{models:[{...m,isBuiltin:true}]},{models:[{...m,apiKey}]},
    {models:[{...m,baseUrl:'https://user@example.test'}]},{models:[{...m,temperature:5}]},
    {modelSecrets:{m1:apiKey}},{modelSecrets:{m0:42}},{modelSecrets:{m0:''}},
    {panels:[p,p]},{panels:[{...p,scope:'../../hidden'}]},{panels:[{...p,key:'../other'}]},
    {panels:[{...p,value:'x'.repeat(4097)}]},{panels:[{...p,grant:true}]},{panels:[{...p,pluginId:'other.tool'}]}]){
    expect(()=>b.store.mergeSnapshot({...data,...patch} as typeof data)).toThrow();
  }
  for(const patch of [{models:[]},{modelSecrets:'all'},{modelSecrets:[model.id,model.id]},
    {panels:'all'},{panels:['fake']},{panels:[panelId,panelId]}]){
    expect(()=>a.store.syncSnapshot({...selected,...patch} as SyncScope)).toThrow();
  }
  expect(b.disk()).toEqual(before);
});

it('preflights local data, rejects corruption and rolls back both side stores if the last rename fails',()=>{
  b.grants.grant(tool,'storage:local',true);
  b.set('old');
  const data=a.store.syncSnapshot({...selected,settings:['theme']});
  const before=b.disk(),models=b.agent.getConfig();
  const rename=fs.renameSync;
  const spy=vi.spyOn(fs,'renameSync').mockImplementation((from,to)=>{
    if(to===b.workspace)throw Error('simulated I/O failure');
    return rename(from,to);
  });
  expect(()=>b.store.mergeSnapshot(data)).toThrow();
  expect(spy.mock.calls.some(([,to])=>to===b.workspace)).toBe(true);
  spy.mockRestore();
  expect(b.disk()).toEqual(before);
  expect(b.agent.getConfig()).toEqual(models);
  expect(b.get()).toBe('old');
  fs.writeFileSync(b.panel,'unreadable');
  const broken=b.disk();
  expect(()=>b.store.mergeSnapshot(data)).toThrow();
  expect(b.disk()).toEqual(broken);
  fs.writeFileSync(b.panel,before[2]!);
  fs.writeFileSync(b.models,'corrupt');
  const invalid=b.disk();
  expect(()=>b.store.mergeSnapshot(data)).toThrow();
  expect(b.disk()).toEqual(invalid);
});

const journal=()=>join(b.folder,'nexusdb-sync-pending.json');

it('pauses before contacting the destination if an approved model key changes after restart',async()=>{
  await a.sync({...request(selected),scheduleMinutes:1});
  const again=open('a'),job=again.service.status()!,calls=reads;
  again.agent.saveProfile({...model,apiKey:randomUUID()});
  expect(await again.service.scheduled(undefined,job.id)).toBe('paused');
  expect(reads).toBe(calls);
  expect(writes).toBe(1);
});

it('rejects an external edit to a panel after preview without overwriting the edit',async()=>{
  await a.sync(request(selected));
  b.grants.grant(tool,'storage:local',true);
  b.set('old');
  const r=request(receive,'receive'),preview=await b.service.preview(r);
  expect(preview!.panels[0].available).toBe(true);
  open('b').set('external');
  const changed=b.disk();
  await expect(b.service.apply(r,preview!.id)).rejects.toThrow(/变化/);
  expect(b.disk()).toEqual(changed);
  expect(b.get()).toBe('external');
});

it('resumes rollback on startup, preserving externally changed files until the journal can be verified',()=>{
  b.grants.grant(tool,'storage:local',true);
  b.set('old');
  const before=b.disk(),data=a.store.syncSnapshot(selected);
  const rename=fs.renameSync;
  let rollingBack=false;
  const spy=vi.spyOn(fs,'renameSync').mockImplementation((from,to)=>{
    if(to===b.workspace)rollingBack=true;
    if(rollingBack)throw Error('interrupted');
    return rename(from,to);
  });
  expect(()=>b.store.mergeSnapshot(data)).toThrow();
  spy.mockRestore();
  expect(rollingBack).toBe(true);
  const pending=fs.readFileSync(journal(),'utf8');
  clean(pending);
  expect(pending).not.toContain('panel-state');
  const interrupted=b.disk();
  expect(interrupted[0]).toEqual(before[0]);
  expect(interrupted[1]).not.toEqual(before[1]);
  expect(interrupted[2]).not.toEqual(before[2]);
  fs.writeFileSync(b.panel,'external');
  const changed=b.disk();
  expect(()=>open('b')).toThrow(/恢复记录/);
  expect(b.disk()).toEqual(changed);
  expect(fs.readFileSync(journal(),'utf8')).toBe(pending);
  fs.writeFileSync(b.panel,interrupted[2]!);
  const recovered=open('b');
  expect(recovered.disk()).toEqual(before);
  expect(recovered.get()).toBe('old');
  expect(fs.existsSync(journal())).toBe(false);
});

it('keeps the committed batch on restart if cleanup was interrupted after the final rename',()=>{
  b.grants.grant(tool,'storage:local',true);
  const unlink=fs.unlinkSync;
  const spy=vi.spyOn(fs,'unlinkSync').mockImplementation(path=>{
    if(path===journal())throw Error('interrupted');
    return unlink(path);
  });
  b.store.mergeSnapshot(a.store.syncSnapshot(selected));
  spy.mockRestore();
  expect(fs.existsSync(journal())).toBe(true);
  const committed=b.disk(),again=open('b');
  expect(again.disk()).toEqual(committed);
  expect(again.get()).toBe(value);
  expect(again.agent.getConfig().profiles.at(-1)?.apiKey).toBe(apiKey);
  expect(fs.existsSync(journal())).toBe(false);
});
