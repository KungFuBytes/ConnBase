import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {AppStore} from '../src/main/storage/appStore';
import {exportConnections} from '../src/main/storage/exportConnection';
import {driverConfig, sessionConfig} from '../src/main/drivers/driverCredentials';
import type {ConnectionConfig} from '../src/shared/types/connection';
import {testCrypto} from './fixtures/testCrypto';

let dir:string, store:AppStore;
const proxy={name:'办公室',env:'dev' as const,kind:'socks5' as const,host:'intranet.invalid',port:1080,
  username:'proxy_user',auth:'password' as const,password:'local-proxy-fixture'};
const db:ConnectionConfig={id:'one',name:'inventory',host:'inventory.internal',port:3306,env:'dev',type:'mysql',
  password:'local-db-fixture',ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
  ssl:{enabled:false,rejectUnauthorized:true},createdAt:'',updatedAt:''};
const reload=()=>new AppStore(dir,testCrypto(dir));

beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'cb-network-'));
  store=reload();
});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('shares only revision-bound network settings, never proxy credentials or an implicit direct route',()=>{
  const {id,revision}=store.saveNetworkProfile(proxy);
  const route=[{id,revision}];
  const saved=store.saveConnection({...db,route});
  const again=reload();
  const resolved=again.resolveConnection(saved);
  expect(again.openNetworkRoute(route,'dev')).toMatchObject([proxy]);
  for(const value of [saved,resolved,again.listNetworkProfiles(),sessionConfig(resolved),
    driverConfig(resolved,{kind:'sql',transport:'tcp',accentColor:'#123456',capabilities:[]},true),
    readFileSync(join(dir,'nexusdb-store.json'),'utf8')]){
    expect(JSON.stringify(value)).not.toContain(proxy.password);
  }
  expect(sessionConfig(resolved)).not.toHaveProperty('route');
  const file=JSON.stringify(exportConnections([saved],[]));
  expect(file).not.toContain(proxy.host);
  expect(file).not.toContain(id);
  expect(file).not.toContain(revision);
  expect(again.importConnections(file)).toBe(1);
  const imported=again.getConnections()[1];
  expect(imported.route).toEqual('unbound');
  expect(()=>again.resolveConnection(imported)).toThrow(/路由/);
  expect(()=>again.resolveConnection({...saved,route:undefined})).toThrow(/凭据/);
  expect(()=>again.deleteNetworkProfile(route[0])).toThrow(/引用/);
  const next=again.saveNetworkProfile({...proxy,replace:route[0],host:'other.invalid'});
  expect(next.revision).not.toBe(revision);
  expect(()=>again.resolveConnection(saved)).toThrow(/路由/);
  expect(()=>again.saveNetworkProfile({...proxy,replace:route[0]})).toThrow(/变化/);
  expect(()=>again.resolveConnection({...saved,route:[{id,revision:next.revision}]})).toThrow(/凭据/);
  expect(()=>again.openNetworkRoute([{id,revision:next.revision}],'prod')).toThrow(/路由/);
  again.clearCredentials();
  expect(reload().listNetworkProfiles()[0].ready).toBe(false);
  expect(()=>again.openNetworkRoute([{id,revision:next.revision}],'dev')).toThrow(/路由/);
});

it('keeps shared profile secrets out of saved records and disallows a changed upstream for a borrowed jump',()=>{
  const {id,revision}=store.saveNetworkProfile(proxy);
  const route=[{id,revision}];
  const ssh={enabled:true,host:'ssh.private.test',username:'login',authMethod:'password' as const,
    password:'test-only',port:22,share:true,hostFingerprint:'SHA256:'+'B'.repeat(43)};
  const owner=store.saveConnection({...db,ssh,route});
  const borrowed={...db,id:'borrower',ssh:{...owner.ssh,share:undefined,sharedFrom:owner.id}};
  expect(()=>store.saveConnection(borrowed)).toThrow(/共享跳板机/);
  const normal=store.saveConnection({...borrowed,route});
  expect(store.resolveConnection(normal).ssh.password).toBe(ssh.password);
  expect(()=>store.saveConnection({...db,id:'uri',type:'mongodb',uri:'mongodb://example.invalid',route})).toThrow(/URI/);
  const test=store.saveNetworkProfile({name:'公开代理',env:'dev',kind:'http-connect',auth:'none',
    host:'localhost',port:8888,username:''});
  const {id:other,revision:grant}=test;
  store.deleteNetworkProfile({id:other,revision:grant});
  expect(store.listNetworkProfiles()).toHaveLength(1);
  expect(()=>store.openNetworkRoute([{id:other,revision:grant}],'dev')).toThrow(/路由/);
});

it('verifies each field of a saved SSH profile and excludes the key and passphrase from the public view',()=>{
  const fingerprint='SHA256:'+'X'.repeat(43);
  const privateKey='fixture-'+Math.random();
  const passphrase='local-test-only';
  const input={name:'验证',env:'dev' as const,kind:'ssh' as const,host:'example.invalid',port:22,
    username:'fixture',auth:'privateKey' as const,privateKey,passphrase,fingerprint};
  const {id,revision}=store.saveNetworkProfile(input);
  expect(reload().openNetworkRoute([{id,revision}],'dev')).toMatchObject([input]);
  const metadata=JSON.stringify(reload().listNetworkProfiles());
  expect(metadata).not.toContain(privateKey);
  expect(metadata).not.toContain(passphrase);
  for(const patch of [{username:''},{fingerprint:'bad'},{password:'wrong'},{auth:'none'},{privateKey:''}]){
    expect(()=>store.saveNetworkProfile({...input,name:'another',...patch} as typeof input)).toThrow();
  }
});

it('rejects unknown fields, duplicate layers, unverified SSH, credentials in metadata and damaged workspaces',()=>{
  for(const patch of [{kind:'http'},{port:0},{auth:'none'},{username:'bad:name'},{auth:'privateKey'},
    {kind:'ssh'},{host:'login@example.com'},{host:'x\nHost: changed'},{credentials:'invalid'},{username:''}]){
    expect(()=>store.saveNetworkProfile({...proxy,...patch} as typeof proxy)).toThrow();
  }
  const {id,revision}=store.saveNetworkProfile(proxy);
  for(const route of [[],[id],[{id,revision,password:proxy.password}],[{id,revision},{id,revision}]]){
    expect(()=>store.saveConnection({...db,route} as ConnectionConfig)).toThrow();
  }
  const crypto=testCrypto(dir);
  const path=join(dir,'nexusdb-store.json');
  const data=JSON.parse(crypto.openWorkspace(readFileSync(path,'utf8')));
  data.networkProfiles[0].password='corrupt';
  const damaged=crypto.sealWorkspace(JSON.stringify(data));
  writeFileSync(path,damaged);
  expect(reload).toThrow();
  expect(readFileSync(path,'utf8')).toBe(damaged);
});
