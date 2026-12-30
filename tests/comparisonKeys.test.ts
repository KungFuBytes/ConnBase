import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqlBoundQuery } from '../sdk/adapter';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { assertAbsent, assertBusinessKey, comparisonKeys } from '../plugins/workbenches/data/src/main/io/comparisonKeys';
import { SqliteAdapter } from '../plugins/connectors/sqlite/adapter';
import { validateBoundSql } from '../plugins/drivers/boundSql';
import { assertReadOnlySql } from '../sdk/readOnlySql';
import type { ColumnMeta } from '../src/shared/types/database';
import type { TransferTable } from '../src/shared/types/transfer';
import { ComparisonError } from '../src/shared/utils/comparisonRows';

const catalogs = vi.hoisted(() => vi.fn());
vi.mock('../plugins/workbenches/data/src/main/io/importKeys', () => ({ tableUniqueKeys: catalogs }));

const left = { connectionId: 'left', database: 'shop', table: 'old_items' };
const right = { connectionId: 'right', database: 'shop', table: 'items' };
type Engine = 'mysql' | 'postgresql' | 'sqlite';
function registryFor(type: Engine, execute?: SqlBoundQuery, other = type) {
  const sessions = [type, other].map(engine => ({
    config: { type: engine }, adapter: { capabilities: { 'sql.bound-query': execute } },
  }));
  const getSession = (id: string) => sessions[id === 'left' ? 0 : 1];
  return { getSession, getSqlAdapter: (id: string) => getSession(id).adapter } as unknown as ConnectionRegistry;
}
const fresh = () => new AbortController().signal;
const check = () => {};
function fields(pk: string, type: string): ColumnMeta[] {
  return [pk, 'sku', 'shop'].map(name => ({
    name, type: name === 'sku' ? type : 'INTEGER', primaryKey: name === pk, nullable: false, defaultValue: null,
  }));
}

describe('certified business keys for full comparisons', () => {
  beforeEach(() => {
    catalogs.mockReset().mockImplementation(async (table: TransferTable) => ({
      stamp: (table.connectionId === 'left' ? 'a' : 'b').repeat(64),
      options: [
        { index: 'pair_' + table.table, fields: ['shop', 'sku'] },
        { index: 'sku_' + table.table, fields: ['sku'] },
      ],
    }));
  });

  it('pairs complete keys by field order despite unrelated index names and different physical PKs', async () => {
    const registry = registryFor('sqlite');
    const columns: [ColumnMeta[], ColumnMeta[]] = [fields('original_id', 'TEXT'), fields('id', 'text')];
    const signal = fresh();
    const result = await comparisonKeys(registry, left, right, columns, signal, check, undefined);
    expect(result.options).toEqual([
      { leftIndex: 'pair_old_items', rightIndex: 'pair_items', fields: ['shop', 'sku'] },
      { leftIndex: 'sku_old_items', rightIndex: 'sku_items', fields: ['sku'] },
    ]);
    expect(result.stamp).toMatch(/^[a-f0-9]{64}$/);
    expect(catalogs).toHaveBeenCalledWith(left, registry, columns[0], signal);
    expect(catalogs).toHaveBeenCalledWith(right, registry, columns[1], signal);
    expect(await comparisonKeys(registry, left, right, columns, signal, check, undefined)).toEqual(result);
    catalogs.mockResolvedValueOnce({ stamp: 'c'.repeat(64),
      options: [{ index: 'pair_old_items', fields: ['shop', 'sku'] }, { index: 'sku_old_items', fields: ['sku'] }] });
    expect((await comparisonKeys(registry, left, right, columns, signal, check, undefined)).stamp).not.toBe(result.stamp);
  });

  it('pairs a reversed composite index only by a complete explicit mapping', async () => {
    const registry = registryFor('sqlite');
    const columns: [ColumnMeta[], ColumnMeta[]] = [fields('original_id', 'TEXT'),
      fields('id', 'TEXT').map((column,i) => ({...column, name:['id','product_code','store'][i]}))];
    const read = (mapping: Map<string,string> | undefined) => {
      catalogs.mockResolvedValueOnce({stamp:'a'.repeat(64), options:[{index:'pair', fields:['shop','sku']}]})
        .mockResolvedValueOnce({stamp:'b'.repeat(64), options:[{index:'reversed', fields:['product_code','store']}]});
      return comparisonKeys(registry, left, right, columns, fresh(), check, mapping);
    };
    expect((await read(undefined)).options).toEqual([]);
    expect((await read(new Map([['shop','store'],['sku','product_code']]))).options).toEqual([
      {leftIndex:'pair', rightIndex:'reversed', fields:['shop','sku']},
    ]);
  });

  it('requires the same engine, field order and exact supported type, without overlapping either PK', async () => {
    const read = (engine: Engine, a: string, b = a) => comparisonKeys(registryFor(engine), left, right,
      [fields('id', a), fields('new_id', b)], fresh(), check, undefined);
    for (const [engine, type] of [
      ['mysql', 'int unsigned'], ['mysql', 'VARCHAR(80)'], ['mysql', 'text'], ['postgresql', 'character varying(60)'],
      ['postgresql', 'bigint'], ['postgresql', 'text'], ['sqlite', 'INTEGER'], ['sqlite', 'TEXT'],
    ] as const) expect((await read(engine, type)).options).toHaveLength(2);
    for (const [engine, type] of [
      ['mysql', 'char(12)'], ['mysql', 'decimal(10,2)'], ['postgresql', 'citext'], ['postgresql', 'character(20)'],
      ['postgresql', 'numeric'], ['sqlite', 'varchar(32)'], ['sqlite', 'REAL'], ['sqlite', 'BLOB'],
    ] as const) expect((await read(engine, type)).options, type).toEqual([]);
    expect((await read('mysql', 'varchar(32)', 'varchar(64)')).options).toEqual([]);
    const both: [ColumnMeta[], ColumnMeta[]] = [fields('id', 'TEXT'), fields('id', 'TEXT')];
    catalogs.mockResolvedValueOnce({ stamp: 'c'.repeat(64), options: [{ index: 'swapped', fields: ['sku', 'shop'] }] });
    expect((await comparisonKeys(registryFor('sqlite'), left, right, both, fresh(), check, undefined)).options).toEqual([]);
    await expect(comparisonKeys(registryFor('sqlite', undefined, 'mysql'), left, right, both, fresh(), check, undefined))
      .rejects.toBeInstanceOf(ComparisonError);
    both[1][1].primaryKey = true;
    expect((await comparisonKeys(registryFor('sqlite'), left, right, both, fresh(), check, undefined)).options).toEqual([]);
    both[0][0].primaryKey = false;
    expect((await comparisonKeys(registryFor('sqlite'), left, right, both, fresh(), check, undefined)).options).toEqual([]);
  });

  it('checks cancellation and ownership after each catalog and sanitizes driver failures', async () => {
    const signal = new AbortController();
    const read = (guard = check) => comparisonKeys(registryFor('sqlite'), left, right,
      [fields('id', 'TEXT'), fields('id', 'TEXT')], signal.signal, guard, undefined);
    catalogs.mockRejectedValueOnce(Error('secret database password'));
    await expect(read()).rejects.toThrow(/^[^a-z]+$/);
    catalogs.mockClear();
    await expect(read(() => { if (catalogs.mock.calls.length) throw new ComparisonError('已关闭'); }))
      .rejects.toThrow('已关闭');
    expect(catalogs).toHaveBeenCalledTimes(1);
    catalogs.mockClear();
    const reason = Error('cancel');
    catalogs.mockImplementationOnce(() => { signal.abort(reason); return { stamp: 'c'.repeat(64), options: [] }; });
    await expect(read()).rejects.toBe(reason);
    expect(catalogs).toHaveBeenCalledTimes(1);
  });
});

it('accepts lossless integer identities and text while rejecting SQLite storage mismatches and imprecise values', () => {
  const verify = (type: string, value: unknown, engine?: Engine) =>
    assertBusinessKey({ sku: value }, ['sku'], fields('id', type), engine);
  for (const value of [0, -1, Number.MAX_SAFE_INTEGER]) verify('INTEGER', value, 'sqlite');
  verify('TEXT', '000123', 'sqlite');
  verify('VARCHAR(32)', '000123', 'mysql');
  verify('bigint', '-9223372036854775808', 'postgresql');
  verify('bigint', '9223372036854775807', 'mysql');
  verify('bigint unsigned', '18446744073709551615', 'mysql');
  for (const value of ['123', true, null, 1.25, 2 ** 53, NaN, 1n, new Date()]) {
    expect(() => verify('INTEGER', value, 'sqlite')).toThrow(ComparisonError);
  }
  for (const value of [null, 123, '', ' \n', Buffer.of(1), 'x\0y', '\ufffd', '\ud800', 'x'.repeat(16385)]) {
    expect(() => verify('TEXT', value, 'sqlite')).toThrow(ComparisonError);
  }
  for (const value of ['+1', '01', '-0', '1e2', '9223372036854775808', '-9223372036854775809']) {
    expect(() => verify('bigint', value, 'postgresql')).toThrow(ComparisonError);
  }
  expect(() => verify('bigint unsigned', '18446744073709551616', 'mysql')).toThrow(ComparisonError);
  expect(() => verify('bigint unsigned', '-1', 'mysql')).toThrow(ComparisonError);
  expect(() => verify('int', '123', 'mysql')).toThrow(ComparisonError);
  expect(() => verify('bigint', '123', 'sqlite')).toThrow(ComparisonError);
  expect(() => verify('bigint', '123')).toThrow(ComparisonError);
  expect(() => verify('real', 123, 'sqlite')).toThrow(ComparisonError);
  expect(() => assertBusinessKey({}, ['sku'], fields('id', 'text'))).toThrow(ComparisonError);
});

it('probes indexed SQLite equality in batches against main only, returning no business data', async () => {
  const db = new SqliteAdapter({ filePath: ':memory:', id: 'local', name: 'local', type: 'sqlite', env: 'local',
    host: '', port: 0, ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
    ssl: { enabled: false, rejectUnauthorized: true }, createdAt: '', updatedAt: '' });
  await db.connect();
  try {
    const result = await db.executeQuery(`CREATE TABLE items(id INTEGER PRIMARY KEY, shop INTEGER,
      sku TEXT COLLATE NOCASE, UNIQUE(shop,sku));
      INSERT INTO items VALUES(1,2,'Sensitive-Key');
      CREATE TEMP TABLE items(shop INTEGER, sku TEXT);
      INSERT INTO temp.items VALUES(1,'other')`);
    expect(result.hasError).toBe(false);
    const execute = vi.fn(db.capabilities['sql.bound-query'] as SqlBoundQuery);
    const registry = registryFor('sqlite', execute);
    const verify = (rows: Record<string, unknown>[]) =>
      assertAbsent(registry, { ...right, database: 'main' }, ['shop', 'sku'], rows, fresh(), check);
    const absent = Array.from({ length: 201 }, (_, i) => ({ shop: 1, sku: i ? 'Sensitive-Key' : 'other' }));
    await verify(absent);
    expect(execute).toHaveBeenCalledTimes(3);
    await expect(verify([...absent.slice(0, 100), { shop: 2, sku: 'sensitive-key' }])).rejects.toThrow(/排序规则/);
    expect(execute).toHaveBeenCalledTimes(5);
    for (const [sql] of execute.mock.calls) {
      expect(sql).not.toMatch(/sensitive-key|other/i);
      expect(sql).toContain('main."items"');
      assertReadOnlySql(sql, 'sqlite');
    }
    for (const result of execute.mock.results) {
      expect(JSON.stringify(await result.value)).not.toMatch(/sensitive-key|other/i);
    }
  } finally { await db.disconnect(); }
});

function response(sql: string, hit: number) {
  return { hasError: false, totalDurationMs: 0, results: [{
    sql, columns: [{ name: 'cb_hit' }], rows: [{ cb_hit: hit }], rowCount: 1, durationMs: 0,
  }] };
}

it('binds only key cells to the selected database in bounded, read-only native batches', async () => {
  for (const engine of ['mysql', 'postgresql'] as const) {
    const signal = fresh();
    const execute = vi.fn<SqlBoundQuery>(async sql => response(sql, 0));
    const registry = registryFor(engine, execute);
    const target = { ...right, schema: engine === 'postgresql' ? 'sales' : undefined };
    const keys = Array.from({ length: 10 }, (_, i) => 'k' + i);
    const cells = keys.map((name, i) => [name, i ? i : "sensitive-'?;--"]);
    const row = { ...Object.fromEntries(cells), note: 'excluded' };
    await assertAbsent(registry, target, keys, Array(181).fill(row), signal, check);
    expect(execute).toHaveBeenCalledTimes(3);
    await assertAbsent(registry, target, ['sku'], Array(100).fill({ sku: '文'.repeat(16384) }), signal, check);
    expect(execute.mock.calls.length).toBeGreaterThan(4);
    for (const [sql, values, database, received] of execute.mock.calls) {
      expect(received).toBe(signal);
      expect(database).toBe('shop');
      expect(sql).toContain(engine === 'postgresql' ? '"sales"."items"' : '`shop`.`items`');
      expect(sql).not.toContain('sensitive');
      expect(values).not.toContain('excluded');
      expect(values.length).toBeLessThanOrEqual(900);
      validateBoundSql(sql, values, engine);
      assertReadOnlySql(sql, engine);
    }
    expect(execute.mock.calls[0][1].slice(0, 3)).toEqual(["sensitive-'?;--", 1, 2]);
  }
});

it('refuses invalid scopes, identifiers, missing or lossy keys before probing', async () => {
  const execute = vi.fn<SqlBoundQuery>(async sql => response(sql, 0));
  const verify = (target: TransferTable, keys = ['sku'], row: Record<string, unknown> = { sku: 'private' }) =>
    assertAbsent(registryFor('postgresql', execute), target, keys, [row], fresh(), check);
  for (const target of [
    { ...right, schema: '' }, { ...right, schema: 'bad; SELECT 1' }, { ...right, database: 'db\0name' },
    { ...right, table: 't'.repeat(64) }, { ...right, schema: '表'.repeat(22) },
  ]) await expect(verify(target)).rejects.toThrow(ComparisonError);
  for (const key of ['', 'x'.repeat(64), 'a/*x*/', 'n\\q']) {
    await expect(verify(right, [key], { [key]: 1 })).rejects.toThrow(ComparisonError);
  }
  await expect(verify(right, ['sku', 'sku'])).rejects.toThrow(ComparisonError);
  await expect(verify(right, ['missing'])).rejects.toThrow(ComparisonError);
  for (const sku of ['', ' ', null, NaN, 2 ** 53, '\ufffd', 'a\0b']) {
    await expect(verify(right, ['sku'], { sku })).rejects.toThrow(ComparisonError);
  }
  await expect(assertAbsent(registryFor('mysql', execute), { ...right, schema: 'other' },
    ['sku'], [{ sku: 1 }], fresh(), check)).rejects.toThrow(ComparisonError);
  expect(execute).not.toHaveBeenCalled();
});

it('never infers absence from a driver error or an empty, invalid, or unrelated result', async () => {
  async function read(execute: SqlBoundQuery) {
    return assertAbsent(registryFor('mysql', execute), right, ['sku'], [{ sku: 'sensitive' }], fresh(), check);
  }
  await expect(read(async sql => response(sql, 1))).rejects.toThrow(/排序规则/);
  await expect(read(async sql => response(sql, 2))).rejects.toThrow(ComparisonError);
  await expect(read(async () => response('other', 0))).rejects.toThrow(ComparisonError);
  await expect(read(async sql => {
    const empty = response(sql, 0);
    empty.results[0].rowCount = 0;
    empty.results[0].rows = [];
    return empty;
  })).rejects.toThrow(ComparisonError);
  await expect(read(async () => { throw Error('sensitive'); })).rejects.toThrow(/^[^a-z]+$/);
  const lost = registryFor('mysql');
  lost.getSqlAdapter = () => { throw Error('sensitive'); };
  await expect(assertAbsent(lost, right, ['sku'], [{ sku: 'sensitive' }], fresh(), check)).rejects.toThrow(/^[^a-z]+$/);
});

it('propagates cancellation before or during a probe, and prevents subsequent batches', async () => {
  const reason = Error('interrupted');
  for (const pause of ['already', 'guard', 'during', 'after']) {
    const controller = new AbortController();
    const execute = vi.fn<SqlBoundQuery>(async sql => {
      if (pause === 'during') { controller.abort(reason); throw Error('private'); }
      if (pause === 'after') controller.abort(reason);
      return response(sql, 0);
    });
    if (pause === 'already') controller.abort(reason);
    let guards = 0;
    const guard = () => { if (pause === 'guard' && ++guards === 2) controller.abort(reason); };
    await expect(assertAbsent(registryFor('mysql', execute), right, ['sku'], Array(150).fill({ sku: 'a' }),
      controller.signal, guard)).rejects.toBe(reason);
    expect(execute).toHaveBeenCalledTimes(pause === 'already' || pause === 'guard' ? 0 : 1);
  }
});
