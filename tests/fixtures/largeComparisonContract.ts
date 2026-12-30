import { expect } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { compareLargeTables } from '../../plugins/workbenches/data/src/main/io/largeComparison';
import { checkBusinessComparison } from './businessComparisonContract';
import type { ConnectionConfig } from '../../src/shared/types/connection';

// Test fixtures only. Exercise the signed driver's stream across batch boundaries.
export async function checkLargeComparison(registry: ConnectionRegistry, writer: ConnectionConfig) {
  const database = writer.database!;
  const db = registry.getSqlAdapter(writer.id);
  const left = { connectionId: writer.id, database, table: 'cb_compare_a' };
  const right = { ...left, table: 'cb_compare_b' };
  const sql = async (statement: string) => {
    expect((await db.executeQuery(statement, database)).hasError).toBe(false);
  };
  const insert = (table: string, n: number) => {
    const values = Array.from({ length: 257 }, (_, i) => {
      const id = i + n;
      return '(' + (id % 2) + ',' + id + ',' + (n && id === 128 ? "'different'" : 'NULL') + ')';
    });
    return sql('INSERT INTO ' + table + ' VALUES ' + values.join(','));
  };
  for (const table of [left.table, right.table]) {
    await sql('CREATE TABLE ' + table + '(tenant INT, id INT, label VARCHAR(16), PRIMARY KEY(tenant,id))');
  }
  await insert(left.table, 0);
  await insert(right.table, 1);
  const report = await compareLargeTables(registry, left, right, { kind: 'names' }, { kind: 'primary' }, [],
    { signal: new AbortController().signal, progress() {} }, () => {});
  try {
    expect(report.summary).toMatchObject({
      keys: ['tenant', 'id'], leftRows: 257, rightRows: 257, counts: { left: 1, right: 1, same: 255, changed: 1 },
    });
  } finally { await report.spool.close(); }
  await sql('DROP TABLE cb_compare_a, cb_compare_b');
  await checkBusinessComparison(registry,writer.id,database);
}
