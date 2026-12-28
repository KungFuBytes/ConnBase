import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { manageObjectPins } from '../src/main/ipc/objectPins';
import { AppStore } from '../src/main/storage/appStore';
import { exportConnections } from '../src/main/storage/exportConnection';
import { uniqueObject, type ObjectPinAction } from '../src/shared/types/objectPins';
import { attachTestDriver } from './fixtures/connector';
import { testCrypto } from './fixtures/testCrypto';
import { createDemoSqliteFile } from './fixtures/demoSqlite';

let dir: string;
let store: AppStore;
let registry: ConnectionRegistry;
const file = () => join(dir,'nexusdb-store.json');
const disk = () => readFileSync(file(),'utf8');
const pin = { database:'demo.sqlite',name:'orders',type:'table' as const };
const save = { kind:'save' as const,object:pin };

beforeEach(async()=>{
  dir = mkdtempSync(join(tmpdir(),'connbase-pinned-'));
  store = new AppStore(dir,testCrypto(dir));
  registry = new ConnectionRegistry();
  const filePath = await createDemoSqliteFile(join(dir,'demo.sqlite'));
  const c = store.saveConnection({id:'first',name:'同名',type:'sqlite',env:'local',
    ...attachTestDriver(registry,'sqlite'),filePath,createdAt:'',updatedAt:'',host:'',port:0,
    ssl:{enabled:false,rejectUnauthorized:true},
    ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'}});
  expect((await registry.connect(c)).status).toBe('connected');
  pin.database = (await registry.getSqlAdapter('first').getSchemaTree()).databases[0].name;
});

afterEach(async()=>{
  vi.restoreAllMocks();
  await registry.disconnectAll();
  rmSync(dir,{recursive:true,force:true});
});

function request(action: ObjectPinAction, guard = () => {}) {
  return manageObjectPins(store,registry,{connectionId:'first',
    connectionRevision:store.getConnectionById('first')!.updatedAt,
    connectedAt:registry.getStatuses().first?.connectedAt!,action},guard);
}

it('keeps a single encrypted pin through a SQLite restart without exporting names, logging or copying pins',async()=>{
  const [saved] = await request(save);
  expect(saved.object).toEqual(pin);
  expect(await request(save)).toEqual([saved]);
  expect(disk()).not.toContain('orders');
  expect(disk()).not.toContain(saved.id);
  expect(JSON.stringify(exportConnections(store.getConnections(),[]))).not.toMatch(/orders|objectPins/);
  expect(store.getHistory()).toEqual([]);
  await registry.disconnectAll();
  await expect(request({kind:'open',id:saved.id})).rejects.toThrow();
  store.suspend();
  expect(()=>store.getObjectPins('first')).toThrow(/锁定/);
  store = new AppStore(dir,testCrypto(dir));
  await registry.connect(store.getConnectionById('first')!);
  expect(await request({kind:'list'})).toEqual([saved]);
  expect(await request({kind:'open',id:saved.id})).toEqual([saved]);
  const duplicate = store.duplicateConnection('first');
  expect(store.getObjectPins(duplicate.id)).toEqual([]);
  expect(()=>store.removeObjectPin(duplicate.id,saved.id)).toThrow();
  const original = store.getConnectionById('first')!;
  store.deleteConnection('first');
  store.saveConnection(original);
  expect(new AppStore(dir,testCrypto(dir)).getObjectPins('first')).toEqual([]);
});

it('isolates configuration changes even when two files contain the same object',async()=>{
  const [saved] = await request(save);
  const filePath = await createDemoSqliteFile(join(dir,'copy.sqlite'));
  await registry.disconnectAll();
  const replacement = store.saveConnection({...store.getConnectionById('first')!,filePath});
  await registry.connect(replacement);
  expect(await request({kind:'list'})).toEqual([{id:saved.id}]);
  await expect(request({kind:'open',id:saved.id})).rejects.toThrow();
  expect(await request({kind:'remove',id:saved.id})).toEqual([]);
  expect(new AppStore(dir,testCrypto(dir)).getObjectPins('first')).toEqual([]);
});

it('checks the live catalog and access before saving or opening, never replacing data on validation failure',async()=>{
  const [saved] = await request(save);
  const before = disk();
  const adapter=registry.getSqlAdapter('first');
  const tree=await adapter.getSchemaTree();
  const read=vi.spyOn(adapter,'getSchemaTree');
  read.mockResolvedValueOnce({databases:[]});
  await expect(request({kind:'open',id:saved.id})).rejects.toThrow(/唯一/);
  read.mockResolvedValueOnce({databases:[...tree.databases,...tree.databases]});
  await expect(request(save)).rejects.toThrow(/唯一/);
  await expect(request({kind:'save',object:{...pin,type:'view'}})).rejects.toThrow();
  await expect(request({kind:'save',object:{...pin,name:'Orders'}})).rejects.toThrow();
  await expect(request({kind:'save',object:{...pin,sql:'never'} as typeof pin})).rejects.toThrow();
  let checks=0;
  await expect(request(save,()=>{ if (++checks===2) throw Error('已锁定'); })).rejects.toThrow(/锁定/);
  read.mockImplementationOnce(async()=>{await registry.disconnectAll();return tree;});
  await expect(request({kind:'open',id:saved.id})).rejects.toThrow(/断开/);
  expect(disk()).toBe(before);
});

it('rejects malformed and duplicate encrypted records without rewriting the original workspace',async()=>{
  await request(save);
  const vault=testCrypto(dir);
  const data=JSON.parse(vault.openWorkspace(disk()));
  const stored=data.objectPins[0];
  for(const objectPins of [null,[stored,stored],[{...stored,connectionId:'missing'}],
    [{...stored,object:{...stored.object,ddl:'not allowed'}}], [{...stored,revision:''}]]) {
    const invalid=vault.sealWorkspace(JSON.stringify({...data,objectPins}));
    writeFileSync(file(),invalid);
    expect(()=>new AppStore(dir,testCrypto(dir))).toThrow(/保留/);
    expect(disk()).toBe(invalid);
  }
});

it('requires the exact database, schema, name and type and rejects same-address collisions',()=>{
  const item={name:'a.b',type:'table' as const};
  const object={...item,database:'d',schema:'s'};
  const schema={name:'s',tables:[item],views:[]};
  const db={name:'d',schemas:[schema,{...schema,name:'other'}]};
  expect(uniqueObject({databases:[db]},object)).toBe(true);
  expect(uniqueObject({databases:[db]},{...object,schema:undefined})).toBe(false);
  expect(uniqueObject({databases:[db]},{...object,schema:'S'})).toBe(false);
  expect(uniqueObject({databases:[db]},{...object,database:'D'})).toBe(false);
  expect(uniqueObject({databases:[{...db,schemas:[{...schema,views:[{...item,type:'view'}]}]}]},object)).toBe(false);
});
