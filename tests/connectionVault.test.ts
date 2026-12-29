import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppStore } from '../src/main/storage/appStore';
import {allScope} from '../src/shared/types/sync';
import { exportConnections } from '../src/main/storage/exportConnection';
import { CONNECTION_SECRETS, type ConnectionConfig } from '../src/shared/types/connection';
import { testCrypto } from './fixtures/testCrypto';
import { driverConfig, sessionConfig, verifyDriverFiles } from '../src/main/drivers/driverCredentials';
import { connectionFailure, safeServerVersion } from '../src/main/drivers/connectionDiagnosis';
import type { DriverProfile } from '../src/shared/types/localTools';

let directory: string;
let store: AppStore;
let crypto: ReturnType<typeof testCrypto>;
const file = () => join(directory, 'nexusdb-store.json');
const disk = () => readFileSync(file(), 'utf8');
const sample: ConnectionConfig = {
  id: 'record-1', name: 'sample-account', type: 'mysql', env: 'prod', connectorId: 'drivers.mysql',
  connectorSource: 'local', host: 'target.invalid', port: 3306, username: 'test-username',
  password: 'db-password', database: 'reporting', createdAt: '', updatedAt: '',
  ssh: {
    enabled: true, host: 'bastion.invalid', username: 'test-jump', port: 22, authMethod: 'password',
    password: 'ssh-password', hostFingerprint: 'first-fingerprint',
  },
  ssl: { enabled: true, rejectUnauthorized: true, caPath: 'ca.crt' },
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cb-vault-'));
  crypto = testCrypto(directory);
  store = new AppStore(directory, crypto);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const profile:DriverProfile={kind:'sql',transport:'tcp',accentColor:'#123456',capabilities:[],fields:[
  {key:'tenant',type:'text',label:'租户',required:true},
  {key:'token',type:'password',label:'访问令牌'},
]};
it('keeps SSH port choices local, drops them from copies and refuses invalid or obsolete forwarding shapes',()=>{
  const sshForward={port:4567,lan:{address:'192.168.14.5',peer:'192.168.14.18'}};
  const saved=store.saveConnection({...sample,sshForward});
  const reopened=new AppStore(directory,crypto).getConnectionById(saved.id)!;
  expect(reopened.sshForward).toEqual(sshForward);
  expect(store.duplicateConnection(saved.id).sshForward).toBeUndefined();
  expect(JSON.stringify(exportConnections([reopened],[]))).not.toContain('sshForward');
  const opened=store.resolveConnection(reopened);
  expect(sessionConfig(opened)).not.toHaveProperty('sshForward');
  expect(driverConfig(opened,{...profile,fields:undefined},true)).not.toHaveProperty('sshForward');
  const scope={...allScope(),connectionSecrets:[]};
  const archive=store.syncSnapshot(scope);
  expect(archive.connections.every(c=>!Object.hasOwn(c,'sshForward'))).toBe(true);
  const before=disk();
  for(const value of [null,{}, {port:'8080'}, {port:0}, {port:65536}, {port:0.1}, {port:80,expose:true},
    {lan:{...sshForward.lan,peer:'10.0.0.01'}},{lan:{...sshForward.lan,peer:'127.0.0.1'}},
    {lan:{...sshForward.lan,address:'8.8.8.8'}},{lan:{...sshForward.lan,open:true}}]){
    expect(()=>store.saveConnection({...saved,sshForward:value} as ConnectionConfig)).toThrow();
  }
  expect(()=>store.saveConnection({...saved,ssh:{...saved.ssh,enabled:false}})).toThrow();
  expect(()=>store.saveConnection({...saved,ssh:{...saved.ssh,localPort:4567}} as ConnectionConfig)).toThrow();
  expect(disk()).toBe(before);
});

it('keeps a connection note local and rejects corrupt edits without touching stored credentials',()=>{
  const note='saved only in this profile';
  const saved=store.saveConnection({...sample,note,color:'#12ad90'});
  const reopened=new AppStore(directory,crypto).getConnectionById(saved.id)!;
  expect(reopened).toMatchObject({note,color:'#12ad90'});
  expect(JSON.stringify(exportConnections([reopened],[]))).not.toContain(note);
  const opened=store.resolveConnection(reopened);
  expect(sessionConfig(opened)).not.toHaveProperty('note');
  expect(driverConfig(opened,{...profile,fields:undefined},false)).not.toHaveProperty('note');
  const before=disk();
  for(const bad of ['a'.repeat(513),'bad\u0000field',{secret:'hidden'}])
    expect(()=>store.saveConnection({...saved,note:bad as string})).toThrow();
  expect(disk()).toBe(before);
  expect(store.resolveConnection(reopened).password).toBe(sample.password);
});

it('stores only encrypted paths and rechecks actual files before giving them to the connector',async()=>{
  const name='local-only-data.crt',path=join(directory,name);
  const files:DriverProfile={...profile,fields:[{key:'cert',type:'file',label:'证书',required:true,accept:['.crt']}]};
  const key='driver.cert';
  writeFileSync(path,'fixture-file-contents');
  const saved=store.saveConnection({...sample,driverSecrets:{cert:path}},undefined,files.fields);
  expect(saved.savedSecrets).toContain(key);
  const workspace=crypto.openWorkspace(disk());
  expect(workspace).not.toMatch(/local-only-data|fixture-file-contents/);
  expect(JSON.parse(workspace).connections[0].credentials[key]).toMatch(/^enc:safe:/);
  expect(JSON.stringify(exportConnections([saved],[]))).not.toMatch(/local-only-data|driver\.cert/);
  const reopened=new AppStore(directory,crypto);
  const opened=reopened.resolveConnection(reopened.getConnectionById(saved.id)!);
  await verifyDriverFiles(opened,files);
  expect(driverConfig(opened,files,false).driverSecrets).toEqual({cert:path});
  expect(JSON.stringify(sessionConfig(opened))).not.toContain(name);
  expect(()=>reopened.saveConnection({...saved,host:'different.invalid'},undefined,files.fields)).toThrow();
  rmSync(path);
  const error=await verifyDriverFiles(opened,files).then(()=>null,(e:unknown)=>e);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain(name);
  expect(connectionFailure(error,'plugin',opened).diagnostic.code).toBe('DRIVER_FILE');
  await expect(verifyDriverFiles({...opened,driverSecrets:{cert:directory}},files)).rejects.toThrow();
  expect(crypto.openWorkspace(disk())).toEqual(workspace);
});

it('keeps custom credentials out of disk, views, exports, session metadata and server banners',()=>{
  const cfg={...sample,driverOptions:{tenant:'demo'},driverSecrets:{token:'sensitiveValue'}};
  const saved=store.saveConnection(cfg,undefined,profile.fields);
  expect(saved.savedSecrets).toContain('driver.token');
  expect(saved.driverSecrets).toBeUndefined();
  const requiresPlaintext={...profile,fields:profile.fields!.map(f=>({...f,required:true}))};
  expect(()=>driverConfig(saved,requiresPlaintext,false)).toThrow(/访问令牌/);
  const workspace=crypto.openWorkspace(disk());
  expect(workspace).not.toContain('sensitiveValue');
  expect(JSON.parse(workspace).connections[0].credentials['driver.token']).toMatch(/^enc:safe:/);
  expect(JSON.stringify(exportConnections([saved],[]))).not.toMatch(/driverOptions|driverSecrets|driver.token/);
  const reopened=new AppStore(directory,crypto);
  const view=reopened.getConnectionById(saved.id)!;
  const opened=reopened.resolveConnection(view);
  expect(driverConfig(opened,requiresPlaintext,false).driverSecrets).toEqual(cfg.driverSecrets);
  expect(driverConfig(opened,profile,false)).toMatchObject({driverOptions:cfg.driverOptions,driverSecrets:cfg.driverSecrets});
  expect(()=>driverConfig(opened,{...profile,fields:undefined},false)).toThrow();
  expect(JSON.stringify(sessionConfig(opened))).not.toMatch(/demo|sensitiveValue|driverSecrets/);
  expect(safeServerVersion('v2 sensitiveValue',opened)).toBeUndefined();
  const edited=reopened.saveConnection({...view,name:'edited'},undefined,profile.fields);
  const next=reopened.saveConnection({...edited,driverSecrets:{token:'replacedValue'}},undefined,profile.fields);
  expect(reopened.resolveConnection(next).driverSecrets).toEqual({token:'replacedValue'});
  const cleared=reopened.saveConnection({...next,savedSecrets:['password']},undefined,profile.fields);
  expect(reopened.resolveConnection(cleared).driverSecrets).toBeUndefined();
  expect(crypto.openWorkspace(disk())).not.toContain('driver.token');
});
it('rejects forged, misplaced and stale driver fields and preserves the original record',()=>{
  const cfg={...sample,driverOptions:{tenant:'demo'},driverSecrets:{token:'sensitiveValue'}};
  expect(()=>store.saveConnection(cfg)).toThrow();
  const saved=store.saveConnection(cfg,undefined,profile.fields);
  const before=disk();
  const changed={...saved,driverOptions:{tenant:'other'}};
  expect(()=>store.resolveConnection(changed)).toThrow();
  for(const patch of [{driverOptions:{tenant:'demo',token:'mistake'}},{driverOptions:{}},
    {driverSecrets:{tenant:'mistake'}},{driverSecrets:{token:42}},{driverSecrets:{other:'bad'}},
    {driverOptions:{tenant:'other'}},{connectorId:'driver.other'},{connectorSource:'other'},
    {driverOptions:{tenant:'demo',constructor:'x'}},{savedSecrets:['driver.other']}]) {
    expect(()=>store.saveConnection({...saved,...patch} as ConnectionConfig,undefined,profile.fields)).toThrow();
  }
  expect(disk()).toBe(before);
  const tampered=JSON.parse(crypto.openWorkspace(before));
  tampered.connections[0].config.driverSecrets={token:'bad'};
  const invalid=crypto.sealWorkspace(JSON.stringify(tampered));
  writeFileSync(file(),invalid);
  expect(()=>new AppStore(directory,crypto).getConnections()).toThrow();
  expect(disk()).toBe(invalid);
});

it('keeps the on-demand catalog preference without accepting additional configuration types',()=>{
  const saved=store.saveConnection({...sample,deferCatalog:true});
  expect(saved.deferCatalog).toBe(true);
  expect(new AppStore(directory,crypto).getConnections().find(c=>c.id===saved.id)?.deferCatalog).toBe(true);
  const exported=exportConnections(store.getConnections(),[]);
  expect(exported.connections[0].deferCatalog).toBe(true);
  expect(JSON.stringify(exported)).not.toContain('db-password');
  for (const invalid of [{...sample,deferCatalog:'false'},{...sample,type:'redis',deferCatalog:true}]) {
    expect(()=>store.saveConnection(invalid as ConnectionConfig)).toThrow();
  }
  expect(store.getConnections()[0].deferCatalog).toBe(true);
});

it('shares a pinned jump by reference only, without opening the owner database credentials', () => {
  const owner = store.saveConnection({ ...sample, ssh: { ...sample.ssh, share: true, hostFingerprint: 'SHA256:'+'A'.repeat(43) } });
  const config = { ...sample, id:'second', host:'second.invalid', password: 'independent',
    ssh: { ...owner.ssh, share:undefined, sharedFrom:owner.id } };
  const child = store.saveConnection(config);
  expect(child.savedSecrets).toEqual(['password']);
  const spy = vi.spyOn(crypto,'decrypt');
  expect(store.resolveConnection(child)).toMatchObject({password:'independent',ssh:{password:sample.ssh.password}});
  expect(spy).toHaveBeenCalledTimes(2);
  const exported = JSON.stringify(exportConnections(store.getConnections(),[]));
  expect(exported).not.toMatch(/share|Fingerprint|independent/);
  for (const invalid of [
    {...child, env:'dev' as const}, {...child, ssh:{...child.ssh,host:'other.invalid'}},
    {...child, ssh:{...child.ssh,sharedFrom:child.id}}, {...child,ssh:{...child.ssh,share:true}},
    {...child, ssh:{...child.ssh,password:'extra'}}, {...child, ssh:{...child.ssh,enabled:false}},
    {...child, ssh:{...child.ssh,hostFingerprint:undefined}},
  ]) {
    expect(()=>store.saveConnection(invalid)).toThrow();
    expect(()=>store.resolveConnection(invalid)).toThrow();
  }
  store.saveConnection({...owner,ssh:{...owner.ssh,share:undefined}});
  expect(()=>store.resolveConnection(child)).toThrow(/共享/);
  const renewed=store.saveConnection(owner);
  expect(renewed.ssh.shareId).not.toBe(owner.ssh.shareId);
  expect(()=>store.resolveConnection(child)).toThrow(/共享/);
  const restored=store.saveConnection({...child,ssh:{...child.ssh,shareId:renewed.ssh.shareId}});
  expect(store.resolveConnection(restored).ssh.password).toBe(sample.ssh.password);
  expect(()=>store.deleteConnection(owner.id)).toThrow(/共享/);
  store.deleteConnection(child.id);
  store.deleteConnection(owner.id);
});

it('encrypts the entire workspace and opens individual credentials only for use', () => {
  const saved = store.saveConnection({
    ...sample, uri: 'mongo-uri', apiKey: 'db-token', sshPrivateKey: 'key-body', sshPassphrase: 'key-pass',
    ssh: { ...sample.ssh, privateKey: 'jump-body', passphrase: 'jump-pass' },
  }, 'sample-group');
  const raw = disk();
  for (const text of ['sample-account', 'sample-group', 'target.invalid', 'bastion.invalid', 'test-username',
    'test-jump', 'first-fingerprint', 'db-password', 'ssh-password']) expect(raw).not.toContain(text);
  const inner = crypto.openWorkspace(raw);
  const secrets = ['mongo-uri', 'db-token', 'key-body', 'key-pass', 'jump-body', 'jump-pass', 'db-password', 'ssh-password'];
  for (const value of secrets) expect(inner).not.toContain(value);
  const spy = vi.spyOn(crypto, 'decrypt');
  store = new AppStore(directory, crypto);
  const publicData = store.getConnections();
  expect(publicData).toEqual([saved]);
  expect(saved.savedSecrets).toEqual(CONNECTION_SECRETS);
  expect(saved).not.toHaveProperty('password');
  expect(saved.ssh).not.toHaveProperty('password');
  const duplicate = store.duplicateConnection(saved.id);
  expect(duplicate.id).not.toBe(saved.id);
  expect(duplicate.savedSecrets).toEqual(CONNECTION_SECRETS);
  const updated = store.saveConnection({ ...duplicate, name: 'renamed' });
  expect(store.getConnectionById(duplicate.id)).toEqual(updated);
  expect(spy).not.toHaveBeenCalled();
  const meta = JSON.stringify([publicData, duplicate, updated, exportConnections(publicData, store.getGroups())]);
  expect(meta).not.toContain('enc:safe:');
  const opened = JSON.stringify(store.resolveConnection(updated));
  for (const value of secrets) {
    expect(meta).not.toContain(value);
    expect(opened).toContain(value);
  }
});

it.each([
  { host: 'other.invalid' }, { port: 3307 }, { username: 'other' },
  { connectorId: 'other.driver' }, { type: 'other' },
  { uri: 'new-uri' }, { authSource: 'other' },
  { ssl: { ...sample.ssl, enabled: false } }, { ssl: { ...sample.ssl, rejectUnauthorized: false } },
  { ssl: { ...sample.ssl, caPath: 'changed-ca.crt' } },
  { ssh: { ...sample.ssh, password: '', host: 'other-jump.invalid' } },
  { ssh: { ...sample.ssh, password: '', enabled: false } },
  { ssh: { ...sample.ssh, password: '', hostFingerprint: 'other' } },
])('rejects reuse before decrypting or writing on target change %#', patch => {
  const saved = store.saveConnection(sample);
  const changed = { ...saved, ...patch };
  const initial = disk();
  const spy = vi.spyOn(crypto, 'decrypt');
  expect(() => store.resolveConnection(changed)).toThrow(/连接目标/);
  expect(() => store.saveConnection(changed)).toThrow(/连接目标/);
  expect(spy).not.toHaveBeenCalled();
  expect(initial).toBe(disk());
});

it('rejects nonlocal connectors before decrypting or writing new and saved connections', () => {
  const saved = store.saveConnection(sample);
  const initial = disk();
  const spy = vi.spyOn(crypto, 'decrypt');
  for (const input of [{ ...sample, id: 'new-record' }, saved]) {
    const changed = { ...input, connectorSource: 'other-origin' };
    expect(() => store.resolveConnection(changed)).toThrow(/仅支持本地连接器/);
    expect(() => store.saveConnection(changed)).toThrow(/仅支持本地连接器/);
  }
  expect(spy).not.toHaveBeenCalled();
  expect(disk()).toBe(initial);
});

it('permits a replacement password while reusing the independently pinned tunnel', () => {
  const saved = store.saveConnection(sample);
  const next = store.saveConnection({ ...saved, password: 'next', host: 'other.invalid' });
  expect(store.resolveConnection(next)).toMatchObject({ password: 'next', ssh: { password: 'ssh-password' } });
  const unlinked = store.saveConnection({ ...next, savedSecrets: ['ssh.password'] });
  expect(store.resolveConnection(unlinked).password).toBeUndefined();
  expect(() => store.resolveConnection(saved)).toThrow(/原凭据/);
  expect(() => store.resolveConnection({ ...unlinked, id: 'unknown' })).toThrow(/原凭据/);
});

it('rejects forwarding client key paths and clears all credential references in a single operation', () => {
  const saved = store.saveConnection({
    ...sample, sshPrivateKeyPath: 'client.key', ssl: { ...sample.ssl, certPath: 'cert.pem', keyPath: 'tls.key' },
    ssh: { ...sample.ssh, privateKeyPath: 'jump.key' },
  }, 'sample-group');
  expect(() => store.resolveConnection({ ...saved, savedSecrets: [], port: 9999 })).toThrow(/路径/);
  expect(() => store.saveConnection({ ...saved, savedSecrets: [], ssh: { ...saved.ssh, port: 9999 } })).toThrow(/路径/);
  store.clearCredentials();
  const reopened = new AppStore(directory, testCrypto(directory));
  const [clean] = reopened.getConnections();
  expect(clean.savedSecrets).toBeUndefined();
  expect(clean.sshPrivateKeyPath).toBeUndefined();
  expect(clean.ssh.privateKeyPath).toBeUndefined();
  expect(clean.ssl.certPath).toBeUndefined();
  expect(clean.ssl.keyPath).toBeUndefined();
  expect(clean.groupId).toBe(saved.groupId);
  expect(clean.ssh.hostFingerprint).toBe('first-fingerprint');
  expect(clean.ssl.caPath).toBe('ca.crt');
  expect(() => reopened.resolveConnection(saved)).toThrow(/原凭据/);
});

it('rejects extra fields and object values before they can enter the list or export', () => {
  const before = disk();
  for (const injected of [
    { unrecognized: { secret: 'data' } }, { username: { secret: 'data' } }, { password: { nested: 1 } },
    { ssl: { ...sample.ssl, apiKey: 'secret' } }, { ssh: { ...sample.ssh, token: 'secret' } },
    { host: 'https://example.invalid?apiKey=token' }, { host: 'test:secret@example.invalid' }, { savedSecrets: ['bad'] }, { savedSecrets: ['password', 'password'] },
  ]) {
    const input = { ...sample, ...injected } as ConnectionConfig;
    expect(() => store.saveConnection(input)).toThrow();
    expect(() => store.resolveConnection(input)).toThrow();
  }
  expect(disk()).toBe(before);
  expect(store.getConnections()).toEqual([]);
});

it('rejects nested plaintext and unexpected credential keys on load without replacing the file', () => {
  store.saveConnection(sample);
  const state = JSON.parse(crypto.openWorkspace(disk()));
  const [record] = state.connections;
  for (const altered of [
    { ...record, config: { ...record.config, password: 'plaintext' } },
    { ...record, credentials: { token: 'enc:safe:QQ==' } },
    { ...record, credentials: { password: 'plaintext' } },
    { ...record, config: { ...record.config, ssl: { ...record.config.ssl, privateKey: 'plaintext' } } },
  ]) {
    const invalid = crypto.sealWorkspace(JSON.stringify({ ...state, connections: [altered] }));
    writeFileSync(file(), invalid);
    expect(() => new AppStore(directory, testCrypto(directory))).toThrow(/原文件已保留/);
    expect(disk()).toBe(invalid);
  }
});

it('encrypts history, snippets, groups, tags and settings and commits only after sealing succeeds', () => {
  const saved = store.saveConnection({ ...sample, tags: ['hidden-tag'] }, 'hidden-group');
  const history = store.addHistory({
    connectionId: saved.id, connectionName: saved.name, dbType: saved.type, statement: 'SELECT hidden_statement',
    status: 'success', durationMs: 1,
  });
  const snippet = store.saveSnippet({
    id: '', title: 'hidden-title', content: 'SELECT private_snippet', tags: [], dbType: saved.type,
    createdAt: '', updatedAt: '',
  });
  store.saveSettings({ theme: 'dark' });
  const raw = disk();
  expect(raw).not.toMatch(/hidden-|hidden_statement|private_snippet|"dark"/);
  expect(() => store.saveSettings({ fontSize: NaN })).toThrow(/设置/);
  expect(() => store.saveGroup({ ...store.getGroups()[0], password: 'secret' } as never)).toThrow(/分组/);
  const seal = vi.spyOn(crypto, 'sealWorkspace').mockImplementation(() => { throw new Error('seal failed'); });
  expect(() => store.clearHistory()).toThrow(/seal failed/);
  expect(() => store.deleteSnippet(snippet.id)).toThrow(/seal failed/);
  expect(() => store.clearCredentials()).toThrow(/seal failed/);
  expect(() => store.saveSettings({ theme: 'light' })).toThrow(/seal failed/);
  seal.mockRestore();
  expect(disk()).toBe(raw);
  for (const current of [store, new AppStore(directory, testCrypto(directory))]) {
    expect(current.resolveConnection(saved).password).toBe(sample.password);
    expect(current.getHistory()).toEqual([history]);
    expect(current.getSnippets()).toEqual([snippet]);
    expect(current.getSettings().theme).toBe('dark');
  }
});

it('rejects obsolete or unexpected fields inside an otherwise valid sealed workspace', () => {
  const state = JSON.parse(crypto.openWorkspace(disk()));
  for (const change of [{ version: 1 }, { tagNames: undefined }, { credentials: {} }]) {
    const raw = crypto.sealWorkspace(JSON.stringify({ ...state, ...change }));
    writeFileSync(file(), raw);
    expect(() => new AppStore(directory, testCrypto(directory))).toThrow(/原文件已保留/);
    expect(disk()).toBe(raw);
  }
});

it('cannot open an existing connection if a background task outlives the application lock', async () => {
  const saved = store.saveConnection(sample);
  await crypto.configure('', 'test-vault-key', 15, true, () => store.reseal());
  crypto.lock();
  expect(() => store.getConnections()).toThrow(/锁定/);
  expect(() => store.resolveConnection(saved)).toThrow(/锁定/);
  await crypto.unlock('test-vault-key');
  expect(store.resolveConnection(saved).password).toBe(sample.password);
});
