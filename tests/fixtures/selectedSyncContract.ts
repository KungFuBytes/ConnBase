import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { LargeComparisons } from '../../plugins/workbenches/data/src/main/io/comparisonReports';
import { IoJobs } from '../../src/main/io/jobs';
import { comparisonPageSize, type ComparedRow, type LargeComparisonRequest } from '../../src/shared/types/rowComparison';
import { ComparisonError } from '../../src/shared/utils/comparisonRows';

// Exercise each signed driver on two distinct tables of the very same isolated connection.
export async function checkSelectedSync(registry: ConnectionRegistry, connectionId: string, database: string) {
  const { config } = registry.getSession(connectionId);
  if (config.env !== 'local' || config.readOnly || !config.connectorId ||
      (config.type !== 'sqlite' && (config.host !== '127.0.0.1' || config.database !== database ||
      !['mysql','postgresql'].includes(config.type) || registry.getSession(connectionId).tunnel))) {
    throw Error('Selected sync checks require a writable isolated connection.');
  }
  const db = registry.getSqlAdapter(connectionId);
  const prefix = 'cb_sync_' + randomUUID().replaceAll('-', '');
  const left = { connectionId, database, table: prefix + '_a', ...(config.type === 'postgresql' ? { schema: 'public' } : {}) };
  const right = { ...left, table: prefix + '_b' };
  const query = async (sql: string) => {
    const response = await db.executeQuery(sql, database);
    expect(response.hasError, response.results.find(r => r.error)?.error).toBe(false);
    return response.results.at(-1)!.rows;
  };
  const read = (table: string) => query('SELECT * FROM ' + table + ' ORDER BY tenant,id');
  const key = (r: Record<string, unknown>) => [r.tenant, r.id].join('/');
  const where = (row: ComparedRow) => ' WHERE tenant=' + Number(row.key.tenant) + ' AND id=' + Number(row.key.id);
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, send() {} }) as unknown as WebContents;
  const jobs = new IoJobs();
  const service = new LargeComparisons(registry, async () => undefined, async (target, counts) => {
    expect(target).toEqual(right);
    expect(counts).toMatchObject(counts.insert ? { insert: 1, update: 2 } : { insert: 0, update: 130 });
    return false; // Local, non-production connection.
  });
  const run = (req: LargeComparisonRequest) => jobs.run(owner, req.requestId,
    job => service.run(owner, req, job, () => {}));
  const page = (token: string, page: number) => run({
    action: 'page', requestId: randomUUID(), token, page, filter: 'differences', query: '',
  });
  const preview = async (crossBatch = false, ignoreMemo = false) => {
    const ignored = ignoreMemo ? ['memo'] : [];
    const report = await run({ action: 'compare', requestId: randomUUID(), left, right,
      mapping: { kind: 'names' }, match:{kind:'primary'}, ignored });
    if (report.kind !== 'report') throw Error('Comparison report missing');
    const { token } = report;
    expect(report.counts).toEqual({ left: 2, right: 1, changed: 130, same: 1 });
    expect(report.sync.production).toBe(false);
    expect(report.sync.disabled).toBeUndefined();
    expect(report.keys).toEqual(['tenant', 'id']);
    expect(report.mapping).toEqual({ kind: 'names' });
    expect(report.ignored).toEqual(ignored);
    expect(report.fields).toEqual(ignoreMemo ? ['amount'] : ['amount', 'memo']);
    const options: { id: string; row: ComparedRow; page: number }[] = [];
    for (let n = 1; n <= Math.ceil(133 / comparisonPageSize); n++) {
      const view = await page(token, n);
      if (view.kind !== 'page') throw Error('Difference page missing');
      expect(view.matched).toBe(133);
      expect(view.rowIds).toHaveLength(view.rows.length);
      if (ignoreMemo) expect(JSON.stringify(view.rows)).not.toContain('"memo"');
      view.rows.forEach((row, i) => {
        const id = view.rowIds[i];
        if (row.status === 'right') expect(id).toBeNull();
        else {
          if (!id || !['changed', 'left'].includes(row.status)) throw Error('Missing selection identity');
          options.push({ id, row, page: n });
        }
      });
    }
    expect(new Set(options.map(o => o.id)).size).toBe(132);
    const added = options.filter(o => o.row.status === 'left');
    const changed = options.filter(o => o.row.status === 'changed');
    expect(added).toHaveLength(2);
    expect(changed).toHaveLength(130);
    expect(changed[0].page).not.toBe(changed.at(-1)!.page);
    const selected = crossBatch ? changed : [added[0], changed[0], changed.at(-1)!];
    if (ignoreMemo) {
      await expect(run({ action: 'syncPreview', requestId: randomUUID(), token, selected: [changed[0].id],
        fields: ['memo'] })).rejects.toThrow(ComparisonError);
    }
    const plan = await run({ action: 'syncPreview', requestId: randomUUID(), token,
      selected: selected.map(o => o.id), fields: ['amount'] });
    if (plan.kind !== 'syncPreview') throw Error('Selection approval missing');
    expect(plan.approval).toBeTruthy();
    expect(plan.expiresAt).toBeGreaterThan(Date.now());
    expect(plan).toMatchObject({ production: false, fields: ['amount'],
      insert: crossBatch ? 0 : 1, update: crossBatch ? 130 : 2 });
    expect(plan.rows).toHaveLength(selected.length);
    for (const { id, row } of selected) {
      const insert = row.status === 'left';
      expect(plan.rows.find(r => r.id === id)).toStrictEqual({
        id, action: insert ? 'insert' : 'update',
        fields: insert ? [...report.keys, ...report.fields, ...report.ignored] : ['amount'],
        ...(insert && { ignoredValues: ignoreMemo ? { memo: Number(row.key.tenant) ? 'another row' : 'full row' } : {} }),
      });
    }
    const apply = (approval = plan.approval) => run({ action: 'syncApply', requestId: randomUUID(),
      token, approval, confirmTable: right.table });
    const expired = async () => {
      await expect(page(token, 1)).rejects.toThrow(ComparisonError);
      await expect(apply()).rejects.toThrow(ComparisonError);
    };
    return { apply, expired, selected, last: selected.find(o => o.id === plan.rows.at(-1)!.id)!.row };
  };
  const expectRejected = async (plan: Awaited<ReturnType<typeof preview>>, approval?: string) => {
    const before = await read(right.table);
    await expect(plan.apply(approval)).rejects.toThrow(ComparisonError);
    await plan.expired();
    expect(await read(right.table)).toEqual(before);
  };

  const definition = '(tenant INTEGER NOT NULL, id INTEGER NOT NULL, amount INTEGER, memo VARCHAR(40), PRIMARY KEY(tenant,id))';
  try {
    for (const side of [left, right]) {
      await query('CREATE TABLE ' + side.table + definition);
      const source = side === left;
      const rows = Array.from({ length: 130 }, (_, i) => '(' + i % 2 + ',' + (1 + Math.floor(i / 2)) +
        ',' + (source ? 1000 + i : i) + ",'" + (source ? 'source' : 'keep') + i + "')");
      rows.push("(0,0,5,'equal')");
      if (source) rows.push("(0,5000,9,'full row')", "(1,5000,NULL,'another row')");
      else rows.push("(2,5000,11,'target only')");
      await query('INSERT INTO ' + side.table + ' VALUES ' + rows.join(','));
    }

    // A key-only comparison can still insert complete rows, including a genuine NULL.
    const byKey = (ignored: string[]) => run({ action: 'compare', requestId: randomUUID(), left, right,
      mapping: { kind: 'names' }, match: { kind: 'primary' }, ignored });
    await expect(byKey(['memo', 'amount'])).rejects.toThrow(ComparisonError);
    const keysOnly = await byKey(['amount', 'memo']);
    if (keysOnly.kind !== 'report') throw Error('Missing key-only report');
    expect(keysOnly.fields).toEqual([]);
    expect(keysOnly.counts).toEqual({ left: 2, right: 1, changed: 0, same: 131 });
    const token = keysOnly.token;
    const missingRows = await page(token, 1);
    if (missingRows.kind !== 'page') throw Error('Missing key-only page');
    expect(JSON.stringify(missingRows.rows)).not.toMatch(/memo|amount|full row|another row/);
    const selected = missingRows.rowIds.filter((id): id is string => id !== null);
    const inserts = { action: 'syncPreview' as const, requestId: randomUUID(), token, selected, fields: [] };
    await expect(run({ ...inserts, ignoredValues: { memo: 'forged' } } as never)).rejects.toThrow(ComparisonError);
    const additions = await run({ ...inserts, requestId: randomUUID() });
    if (additions.kind !== 'syncPreview') throw Error('Missing insert preview');
    expect(additions.rows).toHaveLength(2);
    for (const row of additions.rows) {
      const tenant = missingRows.rows[missingRows.rowIds.indexOf(row.id)].key.tenant;
      expect(row).toStrictEqual({ id: row.id, action: 'insert', fields: ['tenant', 'id', 'amount', 'memo'],
        ignoredValues: Number(tenant) ? { amount: null, memo: 'another row' } : { amount: 9, memo: 'full row' } });
    }
    await run({ action: 'release', token, requestId: randomUUID() });
    await expectRejected(await preview(), randomUUID());

    const drift = await preview();
    await query('UPDATE ' + left.table + ' SET amount=amount+1' + where(drift.selected[1].row));
    await expectRejected(drift);

    // The final update is beyond the signed merge driver's 128-row batch boundary.
    const conflict = await preview(true);
    await query('UPDATE ' + right.table + ' SET amount=-7' + where(conflict.last));
    await expectRejected(conflict);

    const occupied = await preview();
    const missing = occupied.selected[0].row;
    await query('INSERT INTO ' + right.table + ' VALUES (' + Number(missing.key.tenant) + ",5000,13,'concurrent')");
    await expectRejected(occupied);
    await query('DELETE FROM ' + right.table + where(missing));

    // This formerly identical row must remain "same" when only its ignored memo differs.
    await query("UPDATE " + left.table + " SET memo='ignored only' WHERE tenant=0 AND id=0");
    const ignoredSource = await preview(false, true);
    await query("UPDATE " + left.table + " SET memo='source drift'" + where(ignoredSource.selected[1].row));
    await expectRejected(ignoredSource);

    // A changed ignored value in the locked second batch still invalidates the first 128 updates.
    const ignoredTarget = await preview(true, true);
    await query("UPDATE " + right.table + " SET memo='target drift'" + where(ignoredTarget.last));
    await expectRejected(ignoredTarget);

    const approved = await preview(false, true);
    const source = await read(left.table), target = await read(right.table);
    const changes = new Set(approved.selected.slice(1).map(o => key(o.row.key)));
    const expected = target.map(row => changes.has(key(row))
      ? { ...row, amount: source.find(s => key(s) === key(row))!.amount } : row);
    expected.push(source.find(s => key(s) === key(approved.selected[0].row.key))!);
    expected.sort((a,b) => Number(a.tenant) - Number(b.tenant) || Number(a.id) - Number(b.id));
    expect(await approved.apply()).toEqual({ kind: 'synced', insert: 1, update: 2 });
    await approved.expired();
    expect(await read(right.table)).toEqual(expected);
    expect(await read(left.table)).toEqual(source);
  } finally {
    owner.emit('destroyed');
    await query('DROP TABLE IF EXISTS ' + right.table);
    await query('DROP TABLE IF EXISTS ' + left.table);
  }
}
