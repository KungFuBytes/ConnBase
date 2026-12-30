import { describe, expect, it, vi } from 'vitest';
import type { ColumnMeta, TableStructure } from '../src/shared/types/database';
import type { NexusApi } from '../src/shared/types/ipc';
import { compareTableRows, comparisonExport, type CompareTable } from '../plugins/workbenches/data/src/renderer/components/workbench/rowComparison';

const left: CompareTable = { connectionId: 'a', connectionName: 'A', database: 'main', table: 'orders', dialect: 'postgresql' };
const right: CompareTable = { ...left, connectionId: 'b', connectionName: 'B' };
const col = (name: string, primaryKey: boolean): ColumnMeta =>
  ({ name, primaryKey, type: 'TEXT', nullable: !primaryKey, defaultValue: null });
const columns = [col('tenant', true), col('id', true), col('name', false), col('note', false)];
const row = (id: number, name = 'item', tenant = 'x') => ({ id, name, tenant, note: null });

type Row = Record<string, unknown>;
function fixture(a: Row[], b: Row[], other = [...columns].reverse()) {
  const controller = new AbortController();
  const progress = vi.fn();
  const checkSession = vi.fn(() => true);
  const cancelQuery = vi.fn(async () => {});
  const getTableStructure = vi.fn(async (id: string, database: string, table: string, schema?: string): Promise<TableStructure> =>
    ({ database, table, schema, columns: id === 'a' ? columns : other, indexes: [], foreignKeys: [], ddl: '' }));
  const executeQuery = vi.fn<NexusApi['sql']['executeQuery']>(async (id, sql) => {
    const data = id === 'a' ? a : b;
    const page = sql.match(/LIMIT (\d+) OFFSET (\d+)/);
    const rows = page ? data.slice(+page[2], +page[2] + +page[1]) : [{ cb_count: String(data.length) }];
    return { hasError: false, totalDurationMs: 1, results: [{ sql, columns: [], rows, rowCount: rows.length, durationMs: 1 }] };
  });
  const options = { left, right, signal: controller.signal, limit: 500, progress, checkSession,
    io: { compareRows: vi.fn(), cancelJob: vi.fn() }, sql: { getTableStructure, executeQuery, cancelQuery } };
  return { options, executeQuery, controller, progress, checkSession, cancelQuery, getTableStructure };
}

describe('table row comparison', () => {
  it('aligns all composite key columns across differently ordered metadata and exports confirmed differences only', async () => {
    const object = { ...row(4), note: { name: 'a', value: [1, 2] } };
    const { options, executeQuery } = fixture(
      [row(1), row(1, 'local', 'y'), row(2), object],
      [row(1), row(1, 'remote', 'y'), row(3), { ...object, note: { value: [1, 2], name: 'a' } }],
    );
    const report = await compareTableRows(options);
    expect(report.complete).toBe(true);
    expect(report.rows.map(r => r.status)).toEqual(['same', 'changed', 'left', 'same', 'right']);
    expect(report.rows[1].different).toEqual(['name']);
    expect(comparisonExport(report, report.rows)).toHaveLength(3);
    expect(comparisonExport(report, [report.rows[1]])).toMatchObject([
      { status: 'changed', key: { tenant: 'y', id: 1 }, scope: { complete: true, consistentSnapshot: false } },
    ]);
    expect(executeQuery.mock.calls.every(([, sql]) => sql.startsWith('SELECT '))).toBe(true);
    expect(executeQuery.mock.calls[1][1]).toContain('ORDER BY "tenant", "id" LIMIT 4 OFFSET 0');
  });

  it('orders each batch by the full key and never calls unseen rows missing on a truncated side', async () => {
    const rows = Array.from({ length: 252 }, (_, i) => row(i));
    const { options, executeQuery } = fixture(rows, [row(251)]);
    const report = await compareTableRows({ ...options, limit: 251 });
    expect(report.complete).toBe(false);
    expect(report.left.read).toBe(251);
    expect(report.rows.at(-1)?.status).toBe('uncertain');
    expect(comparisonExport(report, [report.rows.at(-1)!])).toEqual([]);
    expect(report.rows[0].status).toBe('left');
    expect(executeQuery.mock.calls[2][1]).toContain('ORDER BY "tenant", "id" LIMIT 1 OFFSET 250');
  });

  it('labels different projections and compares common columns strictly, including null and text', async () => {
    const { options } = fixture([row(1)], [{ ...row(1), note: '', extra: 'private' }], [columns[0], columns[1], columns[3], col('extra', false)]);
    const report = await compareTableRows(options);
    expect(report.excluded).toEqual(['name', 'extra']);
    expect(report.rows[0]).toMatchObject({ status: 'changed', different: ['note'] });
    expect(Object.keys(report.rows[0].left!)).toEqual(['tenant', 'id', 'note']);
    expect(JSON.stringify(comparisonExport(report, report.rows))).not.toContain('private');
  });

  it('rejects mixed engines, the same target, invalid limits and partial or differently typed primary keys before reads', async () => {
    const f = fixture([], [], [columns[0], columns[2]]);
    for (const bad of [{ right: left }, { limit: 0 }, { limit: 10001 }, { right: { ...right, dialect: 'mysql' as const } }, {}]) {
      await expect(compareTableRows({ ...f.options, ...bad })).rejects.toThrow();
    }
    expect(f.executeQuery).not.toHaveBeenCalled();
    const types = fixture([], [], [{ ...columns[0], type: 'INTEGER' }, ...columns.slice(1)]);
    await expect(compareTableRows(types.options)).rejects.toThrow(/完整主键/);
    const badName = fixture([], []);
    await expect(compareTableRows({ ...badName.options, left: { ...left, table: 'orders; DROP TABLE x' } })).rejects.toThrow();
    expect(badName.executeQuery).not.toHaveBeenCalled();
  });

  it('stops on duplicate keys, missing data, unsafe numeric keys or interrupted reads', async () => {
    for (const bad of [
      [row(1), row(1)], [{ ...row(1), id: null }], [row(1, 'item', ' ')], [row(Number.MAX_SAFE_INTEGER + 1)],
      [{ tenant: 'x', id: 2, name: 'missing note' }],
    ]) {
      await expect(compareTableRows(fixture(bad, []).options)).rejects.toThrow();
    }
    const f = fixture([], []);
    f.executeQuery.mockResolvedValueOnce({ results: [], hasError: true, totalDurationMs: 1 });
    await expect(compareTableRows(f.options)).rejects.toThrow(/完整读取/);
  });

  it('does not publish a completed comparison after source counts, session or structure change', async () => {
    const a = [row(1)];
    const f = fixture(a, []);
    f.progress.mockImplementation(message => { if (String(message).includes('复核')) a.push(row(2)); });
    await expect(compareTableRows(f.options)).rejects.toThrow(/变化/);
    const g = fixture([], []);
    g.checkSession.mockReturnValue(false);
    await expect(compareTableRows(g.options)).rejects.toThrow(/连接/);
    const h = fixture([], []);
    h.progress.mockImplementation(message => {
      if (String(message).includes('复核')) h.getTableStructure.mockResolvedValueOnce({
        database: 'main', table: 'orders', columns: columns.slice(1), indexes: [], foreignKeys: [], ddl: '',
      });
    });
    await expect(compareTableRows(h.options)).rejects.toThrow(/变化/);
  });

  it('cancels an active query and schedules no additional reads', async () => {
    const f = fixture([row(1)], [row(2)]);
    f.executeQuery.mockImplementationOnce(async () => {
      f.controller.abort();
      return { results: [], hasError: true, totalDurationMs: 1 };
    });
    await expect(compareTableRows(f.options)).rejects.toThrow(/停止/);
    expect(f.cancelQuery).toHaveBeenCalledTimes(1);
    expect(f.executeQuery).toHaveBeenCalledTimes(1);
  });
});
