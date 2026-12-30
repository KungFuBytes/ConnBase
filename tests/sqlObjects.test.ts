import { describe, expect, it } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { attachTestDriver } from './fixtures/connector';
import type { DatabaseTree, ForeignKeyMeta, TableStructure } from '../src/shared/types/database';
import { catalogFor, filterObjects, objectId, printableDdl, readIncoming, resolveForeignKey, validateStructure,
  type CatalogEntry } from '../plugins/workbenches/data/src/renderer/components/layout/sqlObjects';

const table = (name: string) => ({ type:'table' as const, name });
const catalog = catalogFor({databases:[
  {name:'db', schemas:['one','two'].map(name => ({
    name, tables:[table('items'),table('refs')], views:[{type:'view',name:'public_list'}],
  }))},
  {name:'other', schemas:[{name:'one',tables:[table('items')],views:[]}]},
]});
const target = catalog.items[0];
const key: ForeignKeyMeta = {
  name:'items_id_fk', column:'id', referencedTable:'items', referencedColumn:'id', referencedSchema:'one',
};
function structure(item: CatalogEntry, keys:ForeignKeyMeta[] = []): TableStructure {
  return {database:item.database, schema:item.schema, table:item.name, indexes:[], foreignKeys:keys,
    columns:[{name:'id',primaryKey:true,nullable:false,defaultValue:null,type:'int'}],ddl:'CREATE TABLE items (id INT)'};
}

describe('SQL object catalog', () => {
  it('reads view DDL and resolves both directions using a signed in-memory SQLite connector', async () => {
    const registry = new ConnectionRegistry();
    try {
      const binding = attachTestDriver(registry,'sqlite');
      const status = await registry.connect({
        ...binding,id:'objects',type:'sqlite',name:'Test',env:'local',host:'',port:0,filePath:':memory:',
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:'',updatedAt:'',
      });
      expect(status.status).toBe('connected');
      const db = registry.getSqlAdapter('objects');
      for (const sql of [
        'CREATE TABLE products(id INTEGER PRIMARY KEY)',
        'CREATE TABLE orders(id INTEGER PRIMARY KEY, product INTEGER REFERENCES products(id))',
        'CREATE VIEW order_ids AS SELECT id FROM orders',
      ]) expect((await db.executeQuery(sql)).hasError).toBe(false);
      const directory = catalogFor(await db.getSchemaTree());
      const entry = (name:string) => directory.items.find(t=>t.name===name)!;
      const parent = entry('products'), child = entry('orders'), view = entry('order_ids');
      const read = (item: CatalogEntry) => db.getTableStructure(item.database,item.name,item.schema);
      const fk = validateStructure(child,await read(child)).foreignKeys[0];
      expect(resolveForeignKey(directory, child, fk, 'sqlite')).toBe(parent);
      const reverse = await readIncoming(directory,parent,await read(parent),'sqlite',[child],read,
        new AbortController().signal,()=>{});
      expect(reverse.get(child.id)?.keys).toEqual([fk]);
      expect(printableDdl(view,validateStructure(view,await read(view)).ddl)).toContain('CREATE VIEW order_ids');
    } finally { await registry.disconnectAll(); }
  });
  it('filters qualified paths, types and pinned items without reading table structures', () => {
    expect(filterObjects(catalog.items,{query:'db.TWO.',type:'view'}).map(t=>t.label)).toEqual(['db.two.public_list']);
    expect(filterObjects(catalog.items,{database:'other',schema:'one',query:'表'})).toHaveLength(1);
    expect(filterObjects(catalog.items,{query:'ITEMS',pinned:new Set([target.id])})).toEqual([target]);
    expect(objectId('d','s::x','n','table')).not.toBe(objectId('d::s','x','n','table'));
    expect(objectId('d',undefined,'s','table')).not.toBe(objectId('d',undefined,'s','view'));
  });
  it('excludes duplicate, conflicting and incomplete catalog entries', () => {
    const tree: DatabaseTree = {databases:[{name:'db',schemas:[
      {name:'public',tables:[table('x'),table('x'),{...table('wrong'),schema:'other'}],views:[]},
    ]},{name:'hidden',schemas:[]}]};
    expect(catalogFor(tree)).toMatchObject({items:[],unknown:3});
    expect(() => validateStructure(target,structure(catalog.items[3]))).toThrow(/不一致/);
    expect(() => validateStructure(target,{...structure(target),columns:[]})).toThrow(/不完整/);
    expect(printableDdl(catalog.items[2],structure(catalog.items[2]).ddl)).toBeUndefined();
    expect(printableDdl(target,'-- No DDL available for items')).toBeUndefined();
    expect(printableDdl(target,'CREATE VIEW items AS SELECT 1')).toBeUndefined();
    expect(printableDdl(catalog.items[2],'CREATE ALGORITHM=UNDEFINED DEFINER=demo SQL SECURITY DEFINER VIEW public_list AS SELECT 1')).toContain('VIEW public_list');
  });
  it('does not infer missing schema and resolves cross-database MySQL references exactly', () => {
    expect(resolveForeignKey(catalog,catalog.items[4],key,'postgresql')?.id).toBe(target.id);
    expect(resolveForeignKey(catalog,catalog.items[4],{...key,referencedSchema:undefined},'postgresql')).toBeUndefined();
    const flat=catalogFor({databases:['one','two'].map(name=>({name,tables:[table('items')],views:[]}))});
    expect(resolveForeignKey(flat,flat.items[1],key,'mysql')).toBe(flat.items[0]);
    expect(resolveForeignKey(flat,flat.items[1],{...key,referencedSchema:'elsewhere'},'mysql')).toBeUndefined();
  });
  it('scans only a batch and reports missing metadata separately from verified references',async () => {
    const directory = catalogFor({databases:[{name:'db',tables:[table('items'),...Array.from({length:60},(_,i)=>table('t'+i))]}]});
    const abort = new AbortController();
    let calls = 0;
    const result = await readIncoming(directory,directory.items[0],structure(directory.items[0]),'mysql',
      directory.items.slice(1),async item=>{
        calls++;
        if (item.name==='t1') throw Error('denied');
        return structure(item,[{...key,referencedSchema:'db',referencedColumn:item.name==='t2'?'absent':'id'}]);
      },abort.signal,()=>{});
    expect(calls).toBe(25);
    expect(result.size).toBe(25);
    expect(result.get(directory.items[2].id)?.error).toBe('denied');
    expect(result.get(directory.items[3].id)?.unknown).toBe(1);
    expect(result.get(directory.items[1].id)?.keys).toHaveLength(1);
    calls = 0;
    await readIncoming(directory,directory.items[0],structure(directory.items[0]),'mysql',
      directory.items.slice(1),async item=>{ calls++; abort.abort(); return structure(item); },abort.signal,()=>{});
    expect(calls).toBe(1);
  });
});
