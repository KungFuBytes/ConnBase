import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { SqlVerifiedMerge } from '../../sdk/adapter';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { CsvImports } from '../../plugins/workbenches/data/src/main/io/csvImports';
import type { CsvReviewFilter, CsvStreamRequest, ImportMapping, ImportSelection, ImportTarget } from '../../src/shared/types/workspace';

type Action<T> = T extends CsvStreamRequest ? Omit<T, keyof ImportTarget | 'requestId'> : never;

export async function checkCsvUpdates(registry: ConnectionRegistry, connectionId: string, database: string) {
  const db = registry.getSqlAdapter(connectionId);
  const dbType = registry.getSession(connectionId).config.type;
  const table = 'csv_prices_' + randomUUID().slice(0, 8);
  const base = { connectionId, database, dbType, tableOrCollection: table, format: 'csv' as const,
    ...(dbType === 'postgresql' ? { schema: 'public' } : {}) };
  const match = { kind: 'unique' as const, index: 'ux_' + table };
  const mapping: ImportMapping[] = [
    { source: '租户', target: 'tenant', conversion: 'text' },
    { source: '商品编码', target: 'sku', conversion: 'text' },
    { source: '价格', target: 'price', conversion: 'integer' },
    { source: '备注', target: 'note', conversion: 'text' },
  ];
  // Each SKU belongs to two tenants. An incomplete match could update its neighbor.
  const initial = Array.from({ length: 132 }, (_, i) => ({
    id: 3000 + i, tenant: i % 2 ? 'B' : 'A', sku: String(1 + Math.floor(i / 2)).padStart(6, '0'),
    price: 100 + i, note: 'old-' + i, region: 'keep-' + i,
  }));
  const query = async (sql: string) => {
    const result = await db.executeQuery(sql, database);
    expect(result.hasError, result.results[0]?.error).toBe(false);
    return result.results[0].rows;
  };
  const read = () => query('SELECT id,tenant,sku,price,note,region FROM ' + table + ' ORDER BY id');
  async function seed() {
    await query('CREATE TABLE ' + table + ' (id INT PRIMARY KEY,tenant VARCHAR(8) NOT NULL,sku VARCHAR(16) NOT NULL,' +
      'price INT NOT NULL,note VARCHAR(32) NOT NULL,region VARCHAR(32) NOT NULL)');
    await query('CREATE UNIQUE INDEX ' + match.index + ' ON ' + table + '(tenant,sku)');
    await query('INSERT INTO ' + table + ' VALUES ' + initial.map(r =>
      `(${r.id},'${r.tenant}','${r.sku}',${r.price},'${r.note}','${r.region}')`).join(','));
  }

  const root = await mkdtemp(join(tmpdir(), 'cb-csv-review-'));
  const file = join(root, '核价.csv');
  const csv = ['\ufeff租户,商品编码,价格,备注', 'X,000099,80,duplicate',
    ...initial.slice(0, 130).map((r, i) => `${r.tenant},${r.sku},${r.price + 1000},"新备注,${i}"`),
    'A,000066,230,old-130', 'Z,009999,40,unmatched', 'A,,20,missing', 'B,000066,oops,invalid',
    'X,000099,81,duplicate'].join('\r\n');
  const counts = { changed: 130, unchanged: 1, unmatched: 1, duplicate: 2, missing: 1, invalid: 1, conflict: 0 };
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;
  const approvals: unknown[] = [];
  let duringApproval: (() => Promise<void>) | undefined;
  const imports = (connections: ConnectionRegistry) => new CsvImports(connections, async () => [file], async (target, total, operation) => {
    await duringApproval?.();
    approvals.push([target.table, total, operation]);
  });
  let service = imports(registry);
  const writes: number[] = [];
  function run(action: Action<CsvStreamRequest>, cancel = false) {
    const controller = new AbortController();
    return service.run(owner, { ...base, ...action, requestId: randomUUID() }, {
      signal: controller.signal,
      progress(phase, rows) {
        if (phase !== 'write' || !rows) return;
        writes.push(rows);
        if (cancel) controller.abort();
      },
    }, 1, () => {});
  }
  async function compare(remap = false) {
    const preview = await run({ action: 'review-preview' });
    expect(preview.success, preview.error).toBe(true);
    expect(preview.preview?.uniqueKeys).toEqual([{ index: match.index, fields: ['tenant','sku'] }]);
    expect(preview.preview?.total).toBe(136);
    const request = { action: 'compare' as const, token: preview.preview!.token, mapping, match };
    if (remap) {
      const invalid = mapping.map(m => m.target === 'tenant' ? { ...m, target: null } : m);
      expect(await run({ ...request, mapping: invalid })).toMatchObject({ success: false, canRemap: true });
    }
    const result = await run(request);
    expect(result.success, result.error).toBe(true);
    const report = result.csvReview!;
    expect(report).toMatchObject({ match, page: 1, pageSize: 50, filter: 'all', total: 136, counts });
    expect(report.writeRestriction).toBeUndefined();
    expect(report.token).not.toEqual(request.token);
    expect(report.rows).toHaveLength(50);
    if (remap) expect((await run(request)).success).toBe(false);
    return report;
  }
  async function page(token: string, page: number, filter: CsvReviewFilter) {
    const result = await run({ action: 'page', token, page, filter });
    expect(result.success, result.error).toBe(true);
    expect(result.csvReview).toMatchObject({ token, match, page, filter, pageSize: 50, total: 136, counts });
    return result.csvReview!.rows;
  }
  const selection: ImportSelection[] = [];
  async function update(token: string, cancel = false) {
    writes.length = approvals.length = 0;
    const request = { action: 'update' as const, token, selection };
    const result = await run(request, cancel);
    duringApproval = undefined;
    expect(approvals).toEqual([[table, 129, 'update']]);
    expect((await run(request)).success).toBe(false);
    expect((await run({ action: 'page', token, page: 1, filter: 'all' })).success).toBe(false);
    expect(approvals).toHaveLength(1);
    return result;
  }

  try {
    await seed();
    await writeFile(file, csv);
    const first = await compare(true);
    const duplicate = await page(first.token, 1, 'duplicate');
    expect(duplicate.map(r => [r.position,r.status])).toEqual([[2,'duplicate'],[137,'duplicate']]);
    const tail = await page(first.token, 3, 'all');
    expect(tail).toHaveLength(36);
    expect(tail.slice(-5).map(r => r.status)).toEqual(['unchanged','unmatched','missing','invalid','duplicate']);
    for (const number of [1,2,3]) {
      const changed = await page(first.token, number, 'changed');
      expect(changed.length).toBe(number === 3 ? 30 : 50);
      for (const row of changed) {
        const i = selection.length;
        const { tenant, sku, price, note } = initial[i];
        expect(row.position).toBe(i + 3);
        expect(row.matchValues).toEqual({ tenant, sku });
        expect(row.cells).toEqual([
          { field: 'price', original: price, proposed: price + 1000 },
          { field: 'note', original: note, proposed: '新备注,' + i },
        ]);
        selection.push({ position: row.position, fields: ['price'] });
      }
    }
    selection.pop(); // Leave the 130th difference completely unselected.
    expect(await read()).toEqual(initial);
    expect(await update(first.token, true)).toMatchObject({ success: false, canceled: true });
    expect(writes).toEqual([128]);
    expect(await read()).toEqual(initial);

    // A price change at approval is caught by the final host-side verification.
    const race = await compare();
    duringApproval = async () => { await query('UPDATE ' + table + ' SET price=99 WHERE id=3128'); };
    expect((await update(race.token)).success).toBe(false);
    expect(writes).toEqual([]);
    expect(await read()).toEqual(initial.map(row => row.id === 3128 ? { ...row, price: 99 } : row));
    await query('UPDATE ' + table + ' SET price=228 WHERE id=3128');

    // Commit a competing change only after the host's last read. The signed driver
    // must roll back the first 128 completed writes when it observes row 129.
    const merge = db.capabilities?.['sql.verified-merge'];
    if (!merge) throw Error('Missing verified merge');
    const completed: number[] = [], observed: unknown[] = [];
    const lateConflict: SqlVerifiedMerge = async (req, produce, observe, signal) => {
      if (req.table !== table || req.database !== database || req.mode !== 'update' || req.preview) {
        throw Error('Unexpected merge target');
      }
      await query('UPDATE ' + table + ' SET price=98 WHERE id=3128');
      return merge(req, push => produce(async rows => {
        await push(rows);
        completed.push(rows.length);
      }), async entries => {
        const before = entries[0]?.before;
        observed.push([entries.length, before?.id, before?.price]);
        await observe(entries);
      }, signal);
    };
    const adapter: typeof db = Object.create(db, {
      capabilities: { value: { ...db.capabilities, 'sql.verified-merge': lateConflict } },
      executeQuery: { value: db.executeQuery.bind(db) },
      getTableStructure: { value: db.getTableStructure.bind(db) },
    });
    const connections: ConnectionRegistry = Object.create(registry);
    connections.getSession = registry.getSession.bind(registry);
    connections.getSqlAdapter = id => {
      const current = registry.getSqlAdapter(id);
      return current === db ? adapter : current;
    };
    const ordinary = service;
    service = imports(connections);
    try {
      const late = await compare();
      const failed = await update(late.token);
      expect(failed.success).toBe(false);
      expect(failed.canceled).not.toBe(true);
      expect(observed).toEqual([[128,3000,100],[1,3128,98]]);
      expect(completed).toEqual([128]);
      expect(writes).toEqual([128]);
      expect(await read()).toEqual(initial.map(row => row.id === 3128 ? { ...row, price: 98 } : row));
    } finally { service = ordinary; }
    await query('UPDATE ' + table + ' SET price=228 WHERE id=3128');

    const replaced = await compare();
    duringApproval = async () => {
      await rename(file, join(root, 'original.csv'));
      await writeFile(file, csv.replace('1100,', '1101,'));
    };
    expect((await update(replaced.token)).success).toBe(false);
    expect(await read()).toEqual(initial);
    await writeFile(file, csv);

    // Keep every column, key and value identical when replacing the target table.
    const rebuilt = await compare();
    duringApproval = async () => { await query('DROP TABLE ' + table); await seed(); };
    expect((await update(rebuilt.token)).success).toBe(false);
    expect(await read()).toEqual(initial);

    await writeFile(file, 'id,price\r\n3000,500');
    const primary = async () => {
      const input = await run({ action: 'review-preview' });
      expect(input.success, input.error).toBe(true);
      const result = await run({ action: 'compare', token: input.preview!.token, match: { kind: 'primary' },
        mapping: [{ source: 'id', target: 'id', conversion: 'preserve' },
          { source: 'price', target: 'price', conversion: 'integer' }] });
      expect(result.success, result.error).toBe(true);
      expect(result.csvReview).toMatchObject({ total: 1, match: { kind: 'primary' },
        rows: [{ position: 2, status: 'changed', matchValues: { id: 3000 } }] });
      return result.csvReview!.token;
    };
    const discarded = await primary();
    expect((await run({ action: 'discard-review', token: discarded })).success).toBe(true);
    expect((await run({ action: 'page', token: discarded, filter: 'all', page: 1 })).success).toBe(false);
    const forged = await primary();
    for (const field of ['id','price']) {
      expect((await run({ action: 'update', token: forged, selection: [{ position: 2, fields: [field] }] })).success).toBe(false);
    }
    expect(await read()).toEqual(initial);

    await writeFile(file, csv);
    const fresh = await compare();
    fresh.rows[1].cells[0].proposed = 99999;
    const saved = await update(fresh.token);
    expect(saved.success, saved.error).toBe(true);
    expect(saved.importedCount).toBe(129);
    expect(writes).toEqual([128,129]);
    expect(await read()).toEqual(initial.map((r,i) => i < 129 ? { ...r, price: r.price + 1000 } : r));
  } finally {
    owner.emit('destroyed');
    try { await query('DROP TABLE IF EXISTS ' + table); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 4 }); }
  }
}
