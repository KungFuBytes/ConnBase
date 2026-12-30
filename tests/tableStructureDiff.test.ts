import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { availableTables, diffStructures, reviewScript, sameTable, validateStructure } from '../plugins/workbenches/data/src/renderer/components/workbench/tableStructureDiff';
import type { ColumnMeta, TableStructure } from '../src/shared/types/database';

const column = (name: string, values: Partial<ColumnMeta> = {}): ColumnMeta =>
  ({ name, type: 'TEXT', nullable: true, defaultValue: null, primaryKey: false, ...values });
const table = (...extra: ColumnMeta[]): TableStructure => ({
  table: 'items', database: 'sample', columns: [column('id', { primaryKey: true, type: 'INTEGER' }), ...extra],
  indexes: [], foreignKeys: [], ddl: '',
});

it('preserves schema identity, ignores views and rejects stale metadata', () => {
  const list = availableTables({ databases: [{ name: 'sample', schemas: ['public', 'other'].map(name => ({
    name, tables: [{ name: 'items', type: 'table' }, { name: 'summary', type: 'view' }], views: [],
  })) }] }, 'conn');
  expect(list).toHaveLength(2);
  expect(sameTable(list[0], list[1])).toBe(false);
  expect(() => validateStructure(list[0], { ...table(), schema: 'other' })).toThrow('不符');
  expect(() => validateStructure(list[0], { ...table(column('id')), schema: 'public' })).toThrow('重复');
  expect(() => validateStructure(list[0], { ...table(), schema: 'public', columns: [] })).toThrow('不完整');
});

it('compares nullability, defaults, order, primary and named index keys in order, without inferring renames', () => {
  const source = table(column('a', { defaultValue: 'NULL' }), column('b', { nullable: false }), column('newName'));
  const target = table(column('b'), column('a'), column('oldName'));
  source.indexes = [
    { name: 'PRIMARY', columns: ['id', 'a'], primary: true, unique: true },
    { name: 'order', columns: ['a', 'b'], unique: false },
    { name: 'unique', columns: ['newName'], unique: true },
  ];
  target.indexes = [
    { name: 'PRIMARY', columns: ['a', 'id'], primary: true, unique: true },
    { name: 'order', columns: ['b', 'a'], unique: false },
  ];
  const differences = diffStructures('mysql', source, target);
  expect(differences.map(d => d.object)).toEqual([
    '共同列顺序', '列 · a', '列 · b', '列 · newName', '列 · oldName', '主键', '索引 · order', '索引 · unique',
  ]);
  expect(differences.some(d => d.sql)).toBe(false);
  expect(diffStructures('mysql', source, structuredClone(source))).toEqual([]);
});

it('emits only selected supported target additions, verifies SQLite syntax in memory and preserves existing rows', () => {
  const source = table(column('note'), column('amount', { type: 'INTEGER' }));
  const changes = diffStructures('sqlite', source, table());
  expect(reviewScript(changes, new Set())).toBe('');
  expect(reviewScript(changes,new Set([1]))).toBe('');
  const script = reviewScript(changes, new Set([0,1]));
  expect(script).toContain('ALTER TABLE main."items" ADD COLUMN "note" TEXT');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);');
    db.exec('CREATE TEMP TABLE items (id INTEGER PRIMARY KEY); INSERT INTO temp.items VALUES (2)');
    db.exec(script);
    expect(db.prepare('SELECT * FROM main.items').get()).toEqual({ id: 1, note:null, amount: null });
    expect(db.prepare('SELECT * FROM temp.items').get()).toEqual({ id: 2 });
  } finally { db.close(); }
  expect(diffStructures('mysql', source, table())[0].sql).toBe('ALTER TABLE `sample`.`items` ADD COLUMN `note` TEXT;');
  expect(diffStructures('postgresql', source, { ...table(), schema: 'audit' })[0].sql)
    .toBe('ALTER TABLE "audit"."items" ADD COLUMN "note" TEXT;');
});

it('never sends untrusted type strings, expressions, names, constrained columns or unsupported dialects to SQL', () => {
  const plain = table(column('note'));
  const target = table();
  for (const value of [
    column('n', { type: 'TEXT; DROP TABLE items;' }), column('unsafe;column'),
    column('n', { defaultValue: 'now()' }), column('n', { nullable: false }),
    column('n', { autoIncrement: true }), column('n', { primaryKey: true }),
    column('n', { type: 'TEXT CHECK (1)' }), column('ID'),
  ]) expect(diffStructures('mysql', table(value), target).some(c => c.sql)).toBe(false);
  expect(diffStructures('mssql', plain, target)[0].sql).toBeUndefined();
  expect(diffStructures('postgresql', plain, target)[0].sql).toBeUndefined();
  expect(diffStructures('mysql', plain, { ...target, table: 'x;DROP' })[0].sql).toBeUndefined();
  expect(diffStructures('mysql', { ...plain, ddl: 'n INT GENERATED ALWAYS AS (1)' }, target)[0].sql).toBeUndefined();
  expect(diffStructures('mysql', { ...plain, indexes: [{ name: 'idx', columns: ['note'], unique: false }] }, target)[0].sql).toBeUndefined();
});
