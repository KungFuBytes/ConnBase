import { strFromU8, unzipSync } from 'fflate';
import { readSheet } from 'read-excel-file/universal-single-thread';
import { expect, it } from 'vitest';
import { csvReviewWorkbook } from '../plugins/workbenches/data/src/main/io/csvReviewWorkbook';
import type { ImportDifference } from '../src/shared/types/workspace';

const summary = {
  match: { kind: 'primary' as const }, keys: ['tenant', 'code'], filter: 'all' as const,
  counts: { changed: 1, unchanged: 0, unmatched: 0, missing: 0, duplicate: 0, conflict: 0, invalid: 0 },
};
const row: ImportDifference = {
  position: 2, status: 'changed', matchValues: { tenant: 7, code: '001', hidden_id: 'private-id' },
  cells: [
    { field: 'nullable', original: null, proposed: 'NULL' },
    { field: 'empty', original: '', proposed: '""' },
    { field: 'literal', original: false, proposed: '+007' },
  ],
};

it('projects only the certified key in its declared order and distinguishes literal NULL and empty text', async () => {
  const book = csvReviewWorkbook(summary, new Map());
  book.add(row);
  const bytes = book.finish();
  const data = await readSheet(Buffer.from(bytes));
  expect(data[0][2]).toBe('主键');
  expect(data[1].slice(2, 7)).toEqual(['tenant=7、code="001"', 'nullable', 'NULL', 'NULL', '否']);
  expect(data[1].slice(-2)).toEqual(['数据库 NULL', '文本']);
  expect(data[2].slice(4, 6)).toEqual(['""', '""']);
  expect(data[2].slice(-2)).toEqual(['空字符串', '文本']);
  expect(data[3].slice(4, 6)).toEqual(['false', '+007']);
  const xml = Object.values(unzipSync(bytes)).map(part => strFromU8(part)).join('\n');
  expect(xml).not.toMatch(/private-id|hidden_id|<f[\s>]/);
});

it('fails closed on incomplete or out-of-order output, invalid values and large expanded XML', () => {
  const empty = csvReviewWorkbook(summary, new Map());
  expect(() => empty.finish()).toThrow(/不完整/);
  const ordered = csvReviewWorkbook({ ...summary, counts: { ...summary.counts, changed: 2 } }, new Map());
  ordered.add(row);
  expect(() => ordered.add(row)).toThrow(/范围/);
  const invalid = csvReviewWorkbook(summary, new Map());
  expect(() => invalid.add({ ...row, cells: [{ field: 'unsafe', original: Infinity, proposed: 'ok' }] })).toThrow(/无损/);
  const large = csvReviewWorkbook(summary, new Map());
  expect(() => large.add({
    ...row, matchValues: { tenant: 7, code: '&'.repeat(32000) },
    cells: Array.from({ length: 220 }, (_, i) => ({ field: 'f' + i, original: 1, proposed: 2 })),
  })).toThrow(/32 MiB/);
});
