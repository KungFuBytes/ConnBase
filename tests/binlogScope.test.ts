import { expect, it } from 'vitest';
import type { BinlogReport } from '../src/shared/types/binlog';
import { matchesTable, tableReport } from '../plugins/workbenches/data/src/renderer/components/tools/binlogScope';
import { redactedBinlogReport } from '../plugins/workbenches/data/src/main/tools/binlogRange';

const target = { database: 'orders', table: 'items' };
const first = { ...target, operation: 'UPDATE' as const, count: 2, firstPosition: 20, lastPosition: 25, sourcePosition: 10,
  confirmedEvents: 1, pendingEvents: 1, pendingFrom: 22 };
const report: BinlogReport = {
  requestId: 'synthetic', position: 4, coveredUntil: 100, endPosition: 200, status: 'limit',
  scanned: 18, matched: 10, counts: { INSERT: 0, UPDATE: 10, DELETE: 0 },
  groups: [first, { ...first, database: 'other' }, { ...first, table: 'items_archive' },
    { ...first, table: undefined }, { ...first, table: 'Items' }],
};

it('matches only the exact identified database and table, keeping unknown and case variants out', () => {
  expect(report.groups.filter(row => matchesTable(row, target))).toEqual([first]);
  expect(matchesTable({ database: 'orders.items', table: 'sub' }, { database: 'orders', table: 'items.sub' })).toBe(false);
  expect(matchesTable({})).toBe(true);
});

it('scopes display, export and AI counts without changing coverage, partial status or source coordinates', () => {
  const scoped = tableReport(report, target);
  expect(scoped).toEqual({ ...report, groups: [first], matched: 2, counts: { INSERT: 0, UPDATE: 2, DELETE: 0 } });
  expect(tableReport(report)).toBe(report);
  expect(report.matched).toBe(10);
  const exported = redactedBinlogReport(scoped);
  expect(exported).not.toContain('items');
  expect(JSON.parse(exported)).toMatchObject({ scanned: 18, matched: 2, coveredUntil: 100, status: 'limit' });
  expect(tableReport(report, { ...target, table: 'absent' })).toMatchObject({ scanned: 18, matched: 0, groups: [] });
});
