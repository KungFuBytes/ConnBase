import { expect, it } from 'vitest';
import type { ForeignKeyMeta, TableStructure } from '../src/shared/types/database';
import {
  ER_BATCH, erCatalog, erGraph, erLayout, erLine, readErTables, type ErTable,
} from '../plugins/workbenches/data/src/renderer/components/workbench/erDiagram';
import { mermaidEr, svgEr } from '../plugins/workbenches/data/src/renderer/components/workbench/erDiagramExport';

const table = (name: string) => ({ name, type: 'table' as const });
const many = erCatalog({ databases: [{ name: 'db', tables: Array.from({ length: 217 }, (_, i) => table('t' + i)) }] }, 'db');
const structure = (entry: ErTable, foreignKeys: ForeignKeyMeta[] = []): TableStructure => ({
  database: 'db', schema: entry.schema, table: entry.table, indexes: [], ddl: '', foreignKeys,
  columns: [{ name: 'id', type: 'INT', primaryKey: true, defaultValue: null, nullable: false }],
});
const fk = (target: string, schema?: string) => ({
  column: 'id', name: 'fk_id', referencedSchema: schema, referencedTable: target, referencedColumn: 'id',
});
const read = (items: ErTable[], fn: (entry: ErTable) => TableStructure) =>
  readErTables('db', items, async e => fn(e), new AbortController().signal, () => {});
const palette = { canvas: 'white', panel: 'white', heading: 'white', text: 'black', secondary: 'gray', border: 'gray', accent: 'blue' };

it('retains all schemas and tables, rejects missing database and duplicate or conflicting identities', () => {
  expect(many).toHaveLength(217);
  expect(() => erCatalog({ databases: [{ name: 'other' }] }, 'db')).toThrow('找不到指定数据库');
  expect(() => erCatalog({ databases: [{ name: 'db', tables: [table('t'), table('t')] }] }, 'db')).toThrow('重复');
  expect(() => erCatalog({ databases: [{ name: 'db', schemas: [
    { name: 'first', tables: [{ ...table('t'), schema: 'other' }], views: [] },
  ] }] }, 'db')).toThrow('不一致');
});

it('reports all failures, bounds concurrent work and preserves catalog order across batches and retries', async () => {
  const progress: number[] = [];
  let count = 0, peak = 0;
  const first = await readErTables('db', many.slice(0, ER_BATCH), async entry => {
    count++;
    peak = Math.max(peak, count);
    await Promise.resolve();
    count--;
    if (entry.table === 't2') throw new Error('无权读取');
    if (entry.table === 't5') return { ...structure(entry), database: 'other' };
    if (entry.table === 't8') return { ...structure(entry), columns: [] };
    return structure(entry, entry.table === 't0' ? [fk('t216', 'db'), fk('t11', 'other')] : []);
  }, new AbortController().signal, n => progress.push(n));
  expect(peak).toBe(3);
  expect(progress).toEqual(Array.from({ length: ER_BATCH }, (_, i) => i + 1));
  const partial = erGraph('db', many, many, first);
  expect(partial.pending).toHaveLength(117);
  expect(partial.failed).toHaveLength(3);
  expect(partial.failed[0].error).toBe('无权读取');
  expect(partial.unresolved).toHaveLength(2);
  const later = await read([...partial.pending, ...partial.failed.map(f => f.entry)], e => structure(e));
  const graph = erGraph('db', many, many, new Map([...first, ...later]));
  expect(Array.from(graph.nodes.keys())).toEqual(many.map(t => t.id));
  expect(graph.links).toHaveLength(1);
  expect(graph.links[0].to.table).toBe('t216');
  expect(graph.unresolved).toHaveLength(1);
});

it('does not dispatch additional requests after a stop and retains completed responses', async () => {
  const action = new AbortController();
  const calls: string[] = [];
  const result = await readErTables('db', many, async e => {
    calls.push(e.table);
    return structure(e);
  }, action.signal, () => action.abort());
  expect(calls).toEqual(['t0', 't1', 't2']);
  expect(result.size).toBe(calls.length);
});

it('resolves schema-qualified columns and self-references without guessing ambiguous, hidden or missing targets', async () => {
  const catalog = erCatalog({ databases: [{ name: 'db', schemas: ['one', 'two'].map(name => ({
    name, tables: [table('same')], views: [],
  })) }] }, 'db');
  const results = await read(catalog, e => structure(e, e.schema === 'one' ? [
    fk('same', 'one'), fk('same', 'two'), fk('same'), { ...fk('same', 'two'), referencedColumn: 'missing' },
  ] : []));
  const graph = erGraph('db', catalog, catalog, results);
  expect(graph.links.map(link => link.to.label)).toEqual(['one.same', 'two.same']);
  expect(graph.unresolved).toHaveLength(2);
  expect(graph.unresolved[0]).toContain('缺少目标 Schema');
  const filtered = erGraph('db', catalog, catalog.slice(0, 1), results);
  expect(filtered.links).toHaveLength(1);
  expect(filtered.unresolved).toHaveLength(3);
  const layout = erLayout(graph, new Map());
  expect(layout.positions.size).toBe(2);
  const loop = erLine(graph.links[0], layout);
  expect(loop.dx).toBeGreaterThan(loop.x1);
  expect(mermaidEr(graph, 'db')).toContain('T2 ||..o{ T1');
});

it('keeps generated Mermaid IDs distinct and escapes untrusted SVG labels, column types and relation names', async () => {
  const catalog = erCatalog({ databases: [{ name: 'db', tables: [
    table('a-1'), table('a_1'), table('<script>&'), table('__proto__'), table('wait'),
  ] }] }, 'db');
  const results = await read(catalog.slice(0, 4), e => {
    const s = structure(e, e.table === '__proto__' ? [{ ...fk('a-1'), name: '"\n%%{init:<script>}' }] : []);
    s.columns[0].type = 'TEXT</text><script>';
    return s;
  });
  const graph = erGraph('db', catalog, catalog, results);
  const mermaid = mermaidEr(graph, 'db');
  expect(mermaid).toContain('T1["a-1"]');
  expect(mermaid).toContain('T2["a_1"]');
  expect(mermaid).not.toMatch(/%%\{|<script>/);
  const svg = svgEr(graph, 'db', erLayout(graph, new Map()), palette);
  expect(svg).not.toContain('<script>');
  expect(svg).toContain('&lt;script&gt;&amp;');
  expect(svg).toContain('4/5');
  expect(svg).toContain('marker-end=');
  expect(svg).not.toMatch(/NaN|undefined/);
});
