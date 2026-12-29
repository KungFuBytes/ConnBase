import {createRequire} from 'node:module';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it,vi,afterEach} from 'vitest';
import {ConnectionRegistry} from '../src/main/drivers/registry';
import {AppStore} from '../src/main/storage/appStore';
import {testCrypto} from './fixtures/testCrypto';
import {attachTestDriver} from './fixtures/connector';
import type {ConnectionConfig,NetworkRef} from '../src/shared/types/connection';
import type {NetworkDraft} from '../src/shared/types/network';
// @ts-ignore Shared with the packaged Windows check.
import {startJumpHost} from './fixtures/jumpHost.mjs';
// @ts-ignore Local network test doubles.
import {startProxy} from './fixtures/networkProxy.mjs';

const {startBinlogServer}=createRequire(import.meta.url)('./fixtures/mysql-binlog.cjs');
const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{while(cleanup.length)await cleanup.pop()!();});
async function own<T extends {close:()=>Promise<void>}>(resource:Promise<T>):Promise<T>{
  const result=await resource;
  cleanup.push(()=>result.close());
  return result;
}
const reference=({id,revision}:NetworkRef)=>({id,revision});
const profile=(name:string,server:Awaited<ReturnType<typeof startJumpHost>>):NetworkDraft=>({
  name,kind:'ssh',env:'dev',auth:'password',username:server.config.username,
  host:server.config.host,port:server.config.port,password:server.config.password,fingerprint:server.fingerprint,
});

function setup(withSSH:boolean){
  const dir=mkdtempSync(join(tmpdir(),'cb-route-'));
  cleanup.push(async()=>rmSync(dir,{recursive:true,force:true}));
  const store=new AppStore(dir,testCrypto(dir));
  const registry=new ConnectionRegistry();
  registry.network=store;
  cleanup.push(()=>registry.disconnectAll());
  const base:ConnectionConfig={...attachTestDriver(registry,'mysql',withSSH),id:'one',name:'First',type:'mysql',env:'dev',
    host:'mysql.internal.test',port:3306,connectionTimeoutMs:3500,ssl:{enabled:false,rejectUnauthorized:true},
    ssh:{enabled:false,host:'',username:'',port:22,authMethod:'password'},createdAt:'',updatedAt:''};
  const save=(draft:NetworkDraft)=>reference(store.saveNetworkProfile(draft));
  return {store,registry,base,save};
}

it('routes a real signed connector through a proxy without SSH and refuses a stale or absent route',async()=>{
  const db=await own<any>(startBinlogServer());
  const proxy=await own<any>(startProxy('socks5',db.port,{host:'mysql.internal.test',port:3306}));
  const {store,registry,base,save}=setup(false);
  const ref=save(proxy.draft);
  const c=store.saveConnection({...base,route:[ref]});
  const login=store.resolveConnection(c);
  expect(await registry.connect(login)).toMatchObject({status:'connected',sshActive:false,networkLayers:1});
  expect(proxy.attempts).toEqual([['mysql.internal.test',3306]]);
  expect(JSON.stringify(registry.getSession(c.id).config)).not.toContain(ref.id);
  expect(()=>registry.requireNetworkIdle(ref.id)).toThrow();
  const lost=registry.onTunnelLost=vi.fn();
  proxy.drop();
  await vi.waitFor(()=>expect(lost).toHaveBeenCalledTimes(1));
  expect(registry.getStatuses()).toEqual({});
  expect((await registry.connect(login)).status).toBe('connected');
  await registry.disconnect(c.id);
  registry.requireNetworkIdle(ref.id);
  save({...proxy.draft,replace:ref,password:'changed'});
  expect((await registry.testConnection(login)).success).toBe(false);
  expect((await registry.testConnection({...login,route:'unbound'})).success).toBe(false);
  expect(proxy.attempts).toHaveLength(2);
  const next=reference(store.listNetworkProfiles()[0]);
  const bad=await registry.testConnection({...login,route:[next]});
  expect(bad.diagnostic?.code).toBe('PROXY_AUTH');
  expect(JSON.stringify(bad)).not.toContain(proxy.draft.username);
});

it('cancels a pending proxy test on workspace close and never falls back to a direct connection',async()=>{
  const proxy=await own<any>(startProxy('http-connect',1,{behavior:'stall'}));
  const {registry,base,save}=setup(false);
  const ref=save(proxy.draft);
  const controller=new AbortController();
  const probe=registry.probeNetwork({draft:proxy.draft,target:{host:base.host,port:base.port}},controller);
  await vi.waitFor(()=>expect(proxy.count()).toBe(1));
  await registry.disconnectAll();
  expect((await probe).success).toBe(false);
  await vi.waitFor(()=>expect(proxy.count()).toBe(0));
  const test=registry.testConnection({...base,route:[ref]},{requestId:'local'});
  await vi.waitFor(()=>expect(proxy.count()).toBe(1));
  expect(()=>registry.requireNetworkIdle(ref.id)).toThrow();
  registry.cancelTest('local');
  expect((await test).success).toBe(false);
  await vi.waitFor(()=>expect(proxy.count()).toBe(0));
  expect(proxy.attempts).toHaveLength(0);
});

it.runIf(process.env.CONNBASE_TEST_DEV_CBP_DIR)('supports an explicit final SSH jump and blocks wrong credentials without affecting the shared path',async()=>{
  const db=await own<any>(startBinlogServer());
  const final=await own<any>(startJumpHost(db.port));
  const first=await own<any>(startJumpHost(final.config.port,{destination:final.config}));
  const {registry,base,save}=setup(true);
  const prefix=save(profile('First',first));
  const login={...base,route:[prefix],ssh:{...final.config,hostFingerprint:final.fingerprint}};
  const active=await registry.connect(login);
  expect(active).toMatchObject({status:'connected',sshActive:true,networkLayers:2});
  const wrong=await registry.testConnection({...login,id:'wrong',ssh:{...login.ssh,password:'wrong'}});
  expect(wrong.diagnostic?.code).toBe('SSH_AUTH');
  expect(first.observations.logins).toBe(1);
  expect(final.observations.logins).toBe(1);
  await registry.getSqlAdapter(base.id).ping();
  await registry.disconnectAll();
});

it.runIf(process.env.CONNBASE_TEST_DEV_CBP_DIR)('reuses HTTP CONNECT → SSH → SOCKS5 → SSH for two targets, revokes lost sessions and rechecks on reconnect',async()=>{
  const db=await own<any>(startBinlogServer());
  const last=await own<any>(startJumpHost(db.port));
  const proxy=await own<any>(startProxy('socks5',last.config.port));
  const first=await own<any>(startJumpHost(proxy.draft.port,{destination:proxy.draft}));
  const outer=await own<any>(startProxy('http-connect',first.config.port));
  const {store,registry,base,save}=setup(true);
  const route=[save(outer.draft),save(profile('First',first)),save(proxy.draft),save(profile('Last',last))];
  const a=store.saveConnection({...base,route});
  const b=store.saveConnection({...base,route,id:'two',host:'second.internal.test'});
  const connect=(c:ConnectionConfig)=>registry.connect(store.resolveConnection(c));
  const start=()=>Promise.all([connect(a),connect(b)]);
  expect((await start()).map(s=>s.status)).toEqual(['connected','connected']);
  expect(first.observations).toMatchObject({logins:1,forwards:1});
  expect(last.observations).toMatchObject({logins:1,forwards:2});
  expect(outer.attempts).toHaveLength(1);
  expect(proxy.attempts).toHaveLength(1);
  await registry.disconnect(a.id);
  await registry.getSqlAdapter(b.id).ping();
  expect((await connect(a)).status).toBe('connected');
  expect(last.observations.logins).toBe(1);
  const lost=registry.onTunnelLost=vi.fn();
  outer.drop();
  await vi.waitFor(()=>expect(lost).toHaveBeenCalledTimes(2),{timeout:5000});
  expect(registry.getStatuses()).toEqual({});
  expect((await start()).map(s=>s.status)).toEqual(['connected','connected']);
  expect(first.observations.logins).toBe(2);
  expect(last.observations.logins).toBe(2);
  await registry.disconnectAll();
  await vi.waitFor(()=>expect(outer.count()+proxy.count()).toEqual(0));
  const revised=save({...profile('Last',last),fingerprint:'SHA256:'+'A'.repeat(43),replace:route[3]});
  const changed=await registry.testConnection({...base,route:[...route.slice(0,3),revised]});
  expect(changed.diagnostic?.code).toBe('SSH_HOST_CHANGED');
  expect(last.observations.logins).toBe(2);
  await vi.waitFor(()=>expect(outer.count()+proxy.count()).toEqual(0));
},21000);
