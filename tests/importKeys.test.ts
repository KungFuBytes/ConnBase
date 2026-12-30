import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../plugins/connectors/sqlite/adapter';
import { validateBoundSql } from '../plugins/drivers/boundSql';
import { assertReadOnlySql } from '../sdk/readOnlySql';
import type { SqlBoundQuery, SqlSchemaSession } from '../sdk/adapter';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import type { ImportTarget } from '../src/shared/types/workspace';
import { importKeys } from '../plugins/workbenches/data/src/main/io/importKeys';
import { businessLookup } from '../plugins/workbenches/data/src/main/io/businessImport';

const target: ImportTarget = {
  connectionId: 'local', dbType: 'sqlite', database: 'main', tableOrCollection: 'products', format: 'xlsx',
};

function registryFor(adapter: unknown, type: ImportTarget['dbType'] = 'sqlite') {
  const session = { config: { type }, adapter };
  return { getSession: () => session, getSqlAdapter: () => adapter } as unknown as ConnectionRegistry;
}

describe('unique business keys for import review', () => {
  let db: SqliteAdapter;
  beforeEach(async () => {
    db = new SqliteAdapter({ filePath: ':memory:', id: 'local', name: 'local', type: 'sqlite', env: 'local',
      host: '', port: 0, ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
      ssl: { enabled: false, rejectUnauthorized: true }, createdAt: '', updatedAt: '' });
    await db.connect();
  });
  afterEach(async () => { await db.disconnect(); });

  async function run(sql: string) {
    const result = await db.executeQuery(sql);
    expect(result.hasError, result.results.find(r => r.error)?.error).toBe(false);
  }
  async function read() {
    const { columns } = await db.getTableStructure('main', 'products');
    return importKeys(target, registryFor(db), columns);
  }

  it('refuses UTF-16 before matching SQLite business keys as UTF-8 bytes',async()=>{
    await run("PRAGMA encoding='UTF-16le';CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT UNIQUE);"+
      "INSERT INTO products VALUES (1,char(27721))");
    await expect(businessLookup(target,registryFor(db),{primary:['id'],keys:['sku'],identities:new Map()},
      ['sku'],[{sku:'汉'}],()=>{})).rejects.toThrow('UTF-8');
  });

  it('offers the whole UNIQUE in index order and excludes aliases of the primary key', async () => {
    await run(`CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT, code TEXT, shop TEXT, UNIQUE(shop,code));
      CREATE UNIQUE INDEX by_sku ON products(sku);
      CREATE UNIQUE INDEX by_id ON products(id);
      CREATE INDEX by_shop ON products(shop)`);
    expect((await read()).options).toEqual([
      { index: 'by_sku', fields: ['sku'] },
      { index: 'sqlite_autoindex_products_1', fields: ['shop', 'code'] },
    ]);
  });

  it('rejects partial, expression, generated, duplicate and collation-changing parts as whole indexes', async () => {
    await run(`CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT COLLATE NOCASE, code TEXT,
        shop TEXT COLLATE RTRIM, virtual_code TEXT GENERATED ALWAYS AS (upper(code)) VIRTUAL);
      CREATE UNIQUE INDEX by_sku ON products(sku);
      CREATE UNIQUE INDEX by_shop ON products(shop,code DESC);
      CREATE UNIQUE INDEX wrong_binary ON products(sku COLLATE BINARY);
      CREATE UNIQUE INDEX wrong_nocase ON products(code COLLATE NOCASE);
      CREATE UNIQUE INDEX wrong_second ON products(code,shop COLLATE NOCASE);
      CREATE UNIQUE INDEX partial ON products(code) WHERE code IS NOT NULL;
      CREATE UNIQUE INDEX expression_only ON products(lower(sku));
      CREATE UNIQUE INDEX expression_tail ON products(shop,lower(code));
      CREATE UNIQUE INDEX generated_tail ON products(sku,virtual_code);
      CREATE UNIQUE INDEX duplicate ON products(sku,sku)`);
    expect((await read()).options).toEqual([
      { index: 'by_shop', fields: ['shop', 'code'] },
      { index: 'by_sku', fields: ['sku'] },
    ]);
  });

  it('requires a real PK and complete column evidence, never a caller-supplied primary flag', async () => {
    await run('CREATE TABLE products(id INTEGER, sku TEXT UNIQUE)');
    const { columns } = await db.getTableStructure('main', 'products');
    columns[0].primaryKey = true;
    expect(await importKeys(target, registryFor(db), columns)).toEqual({ options: [], stamp: '' });
    await run('DROP TABLE products; CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT UNIQUE, price INTEGER)');
    await expect(importKeys(target, registryFor(db), columns)).rejects.toThrow(/无法核实/);
    expect(await importKeys(target, registryFor({}), columns)).toEqual({ options: [], stamp: '' });
    expect(await importKeys({ ...target, dbType: 'mssql' }, registryFor(db, 'mssql'), columns))
      .toEqual({ options: [], stamp: '' });
  });

  it('requires the primary index itself to use column equality and discards reordered PK duplicates', async () => {
    await run(`CREATE TABLE products(shop TEXT COLLATE NOCASE, id INTEGER, sku TEXT UNIQUE,
      PRIMARY KEY(shop COLLATE BINARY, id))`);
    expect((await read()).options).toEqual([]);
    await run(`DROP TABLE products;
      CREATE TABLE products(shop TEXT COLLATE NOCASE, id INTEGER, sku TEXT,
        PRIMARY KEY(shop, id), UNIQUE(id,shop)) WITHOUT ROWID;
      CREATE UNIQUE INDEX by_sku ON products(shop,sku)`);
    expect((await read()).options).toEqual([{ index: 'by_sku', fields: ['shop', 'sku'] }]);
  });

  it('pins the table and definitions across catalog reads, while ordinary data edits do not invalidate proof', async () => {
    await run('CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT UNIQUE, price INTEGER)');
    const proof = await read();
    expect(proof.stamp).toMatch(/^[0-9a-f]{64}$/);
    await run("INSERT INTO products VALUES(1, '001', 10)");
    expect(await read()).toEqual(proof);
    await run('CREATE INDEX by_price ON products(price)');
    const revised = await read();
    expect(revised.options).toEqual(proof.options);
    expect(revised.stamp).not.toBe(proof.stamp);
    const { columns } = await db.getTableStructure('main', 'products');
    const execute = db.capabilities['sql.bound-query'] as SqlBoundQuery;
    let first = true;
    const changing: SqlBoundQuery = async (...args) => {
      const result = await execute(...args);
      if (first) {
        first = false;
        await run('DROP INDEX by_price');
      }
      return result;
    };
    const registry = registryFor({ capabilities: { ...db.capabilities, 'sql.bound-query': changing } });
    await expect(importKeys(target, registry, columns)).rejects.toThrow(/无法核实/);
    const failed = registryFor({ capabilities: { ...db.capabilities, 'sql.bound-query': () => { throw Error('private'); } } });
    await expect(importKeys(target, failed, columns)).rejects.toThrow(/^无法核实[^a-z]+$/);
  });
});

function network(engine: 'mysql' | 'postgresql', results: Record<string, unknown>[]) {
  const pg = engine === 'postgresql';
  const req = { ...target, dbType: engine, database: 'store', schema: pg ? 'sales' : undefined };
  const columns = ['id', 'shop', 'sku', 'code'].map(name => ({
    name, primaryKey: name === 'id', type: 'text', defaultValue: null, nullable: false,
  }));
  const names = { pk: ['id'], by_sku: pg ? ['sku', 'code'] : ['sku'], by_shop: ['shop', 'code'],
    unsafe_tail: ['sku', 'shop'], truncated: ['sku', 'code'], unrelated: ['sku'] };
  const inspect: SqlSchemaSession = async (params, work) => {
    expect(params).toEqual({ database: req.database, schema: req.schema, table: 'products', write: false });
    await work({
      inspect: async () => ({
        identity: 'a'.repeat(64), revision: 'b'.repeat(64), addableColumns: [], addableIndexes: [],
        structure: {
          database: req.database, schema: req.schema, table: 'products', columns, ddl: '', foreignKeys: [],
          indexes: Object.entries(names).map(([name, fields]) =>
            ({ name, columns: fields, primary: name === 'pk', unique: true })),
        },
      }),
      execute: async () => { throw Error('write'); }, statement: () => { throw Error('ddl'); },
    });
  };
  const execute: SqlBoundQuery = async (sql, values, database) => {
    validateBoundSql(sql, values, engine);
    assertReadOnlySql(sql, engine);
    expect(database).toBe('store');
    expect(values).toEqual([pg ? 'sales' : 'store', 'products']);
    expect(sql).toContain(pg ? 'pg_catalog.pg_index' : 'information_schema.STATISTICS');
    return { hasError: false, totalDurationMs: 0,
      results: [{ sql, rows: results, rowCount: results.length, durationMs: 0, columns: [] }] };
  };
  const registry = registryFor({ capabilities: { 'sql.schema-session': inspect, 'sql.bound-query': execute } }, engine);
  return () => importKeys(req, registry, columns);
}

it('takes complete MySQL keys from the catalog, discarding a bad prefix part or a missing tail', async () => {
  const read = network('mysql', [
    { idx: 'pk', is_pk: 1, pos: 1, field_name: 'id', eligible: 1 },
    { idx: 'by_shop', is_pk: 0, pos: 1, field_name: 'shop', eligible: 1 },
    { idx: 'by_shop', is_pk: 0, pos: 2, field_name: 'code', eligible: 1 },
    { idx: 'by_sku', is_pk: 0, pos: 1, field_name: 'sku', eligible: 1 },
    { idx: 'unsafe_tail', is_pk: 0, pos: 1, field_name: 'sku', eligible: 1 },
    { idx: 'unsafe_tail', is_pk: 0, pos: 2, field_name: 'shop', eligible: 0 },
    { idx: 'truncated', is_pk: 0, pos: 1, field_name: 'sku', eligible: 1 },
  ]);
  expect((await read()).options).toEqual([
    { index: 'by_shop', fields: ['shop', 'code'] },
    { index: 'by_sku', fields: ['sku'] },
  ]);
});

it('honours PostgreSQL key arity separately from INCLUDE and requires a valid primary index', async () => {
  const parts = [
    { idx: 'by_shop', is_pk: 0, pos: 1, field_name: 'shop', eligible: 1, nkeys: 2, natts: 2 },
    { idx: 'by_shop', is_pk: 0, pos: 2, field_name: 'code', eligible: 1, nkeys: 2, natts: 2 },
    { idx: 'by_sku', is_pk: 0, pos: 1, field_name: 'sku', eligible: 1, nkeys: 1, natts: 2 },
    { idx: 'unrelated', is_pk: 0, pos: 1, field_name: 'sku', eligible: 0, nkeys: 1, natts: 1 },
    { idx: 'truncated', is_pk: 0, pos: 1, field_name: 'sku', eligible: 1, nkeys: 2, natts: 2 },
  ];
  const pk = { idx: 'pk', is_pk: 1, pos: 1, field_name: 'id', eligible: 1, nkeys: 1, natts: 1 };
  expect((await network('postgresql', [pk, ...parts])()).options).toEqual([
    { index: 'by_shop', fields: ['shop', 'code'] },
    { index: 'by_sku', fields: ['sku'] },
  ]);
  expect((await network('postgresql', [{ ...pk, eligible: 0 }, ...parts])()).options).toEqual([]);
});
