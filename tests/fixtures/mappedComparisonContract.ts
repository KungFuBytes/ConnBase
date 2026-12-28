import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { LargeComparisons } from '../../src/main/io/comparisonReports';
import { IoJobs } from '../../src/main/io/jobs';
import type { ComparisonMapping, LargeComparisonRequest } from '../../src/shared/types/rowComparison';
import { ComparisonError } from '../../src/shared/utils/comparisonRows';

export async function checkMappedComparison(registry: ConnectionRegistry, connectionId: string, database: string,
    restricted?: string) {
  const { config, tunnel } = registry.getSession(connectionId);
  if (config.env !== 'local' || config.readOnly || !config.connectorId || tunnel ||
      (config.type !== 'sqlite' && (!['mysql','postgresql'].includes(config.type) ||
        config.host !== '127.0.0.1' || config.database !== database))) throw Error('Expected an isolated database.');
  const db = registry.getSqlAdapter(connectionId);
  const query = async (sql: string) => {
    const result = await db.executeQuery(sql, database);
    expect(result.hasError, result.results[0]?.error).toBe(false);
    return result.results[0].rows;
  };
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, send() {} }) as unknown as WebContents;
  const jobs = new IoJobs();
  const service = new LargeComparisons(registry, async () => undefined);
  const run = (req: LargeComparisonRequest) =>
    jobs.run(owner, req.requestId, job => service.run(owner, req, job, () => {}));
  const prefix = 'cb_map_' + randomUUID().replaceAll('-', '');
  const left = { connectionId, database, table: prefix + '_a', ...(config.type === 'postgresql' && { schema: 'public' }) };
  const right = { ...left, table: prefix + '_b' };
  const a = left.table, b = right.table;
  const drop = async () => {
    await query('DROP TABLE IF EXISTS ' + b);
    await query('DROP TABLE IF EXISTS ' + a);
  };
  const map = async (key: 'primary' | 'unique', pairs: string[][]) => {
    const info = await run({ action: 'mapping', requestId: randomUUID(), left, right });
    if (info.kind !== 'mapping') throw Error('Missing mapping columns');
    expect(info.stamp).toBeTruthy();
    const included = (column: typeof info.left[number]) => key === 'primary' || !column.primaryKey;
    expect(info.left.filter(included).map(c => c.name)).toEqual(pairs.map(([name]) => name));
    expect(info.right.filter(included).map(c => c.name).sort()).toEqual(pairs.map(([,name]) => name).sort());
    return { kind: 'pairs' as const, key, stamp: info.stamp, pairs: pairs.map(([left,right]) => ({ left,right })) };
  };
  const page = async (token: string) => {
    const view = await run({ action: 'page', requestId: randomUUID(), token, page: 1, filter: 'differences', query: '' });
    if (view.kind !== 'page') throw Error('Missing mapped rows');
    return view;
  };
  const preview = (token: string, selected: string[], fields: string[]) =>
    run({ action: 'syncPreview', requestId: randomUUID(), token, selected, fields });
  const apply = (token: string, approval: string) => (confirmTable = b) =>
    run({ action: 'syncApply', requestId: randomUUID(), token, approval, confirmTable });
  const target = () => query('SELECT * FROM ' + b + ' ORDER BY 1');
  const rejected = async (submit: ReturnType<typeof apply>, name = b) => {
    const before = await target();
    await expect(submit(name)).rejects.toThrow(ComparisonError);
    expect(await target()).toEqual(before);
  };

  try {
    // Both familiar names exist in the target, with opposite meanings. The PK order also changes.
    await query('CREATE TABLE ' + a + '(tenant INT NOT NULL,item_id INT NOT NULL,amount INT,label VARCHAR(40),' +
      'note VARCHAR(40),PRIMARY KEY(tenant,item_id))');
    const createTarget = () => query('CREATE TABLE ' + b +
      '(label INT,remark VARCHAR(40),entry_id INT NOT NULL,amount VARCHAR(40),shop_id INT NOT NULL,PRIMARY KEY(entry_id,shop_id))');
    await createTarget();
    await query("INSERT INTO " + a + " VALUES(7,1,120,'new','private'),(7,2,340,'added','insert memo')");
    await query("INSERT INTO " + b + " VALUES(10,'keep',1,'old',7)");
    const mapPrimary = () => map('primary', [['tenant','shop_id'],['item_id','entry_id'],
      ['amount','label'],['label','amount'],['note','remark']]);
    let mapping = await mapPrimary();
    const match = { kind: 'primary' as const };
    if (config.type==='mysql') {
      if (!restricted) throw Error('Expected a second account without PROCESS');
      const pair = {left:{...left,connectionId:restricted},right:{...right,connectionId:restricted}};
      const info = await run({action:'mapping',requestId:randomUUID(),...pair});
      if (info.kind!=='mapping') throw Error('Expected a read-only mapping');
      const report = await run({action:'compare',requestId:randomUUID(),...pair,
        match,mapping:{...mapping,stamp:info.stamp},ignored:[]});
      if(report.kind!=='report') throw Error('Missing restricted report');
      expect(report.sync.disabled).toMatch(/无法核实映射表/);
      const view=await page(report.token);
      expect(view.rows).toHaveLength(2);
      expect(view.rowIds).toEqual([null,null]);
      await expect(preview(report.token,['forged'],['amount'])).rejects.toThrow(/只允许查看和导出/);
      await run({action:'release',token:report.token,requestId:randomUUID()});
    }
    const compare = (m: ComparisonMapping) => run({ action: 'compare', requestId: randomUUID(), left, right,
      mapping: m, match, ignored: ['note'] });
    await expect(compare({ ...mapping, stamp: 'stale' })).rejects.toThrow(ComparisonError);
    await expect(compare({ ...mapping, pairs: [...mapping.pairs].reverse() })).rejects.toThrow(ComparisonError);
    expect(await run({ action: 'fields', requestId: randomUUID(), left, right, mapping, match }))
      .toEqual({ kind: 'fields', fields: ['amount','label','note'] });
    const primaryPlan = async () => {
      const report = await compare(mapping);
      if (report.kind !== 'report') throw Error('Missing primary report');
      expect(report).toMatchObject({ mapping, keys: ['tenant','item_id'], fields: ['amount','label'], ignored: ['note'],
        counts: { left: 1, right: 0, changed: 1, same: 0 } });
      const { token } = report;
      const view = await page(token);
      expect(view.rows[1]).toMatchObject({ key: { tenant: 7, item_id: 1 }, different: ['amount','label'],
        right: { tenant: 7, item_id: 1, amount: 10, label: 'old' } });
      expect(JSON.stringify(view.rows)).not.toMatch(/private|insert memo|keep/);
      const ids = view.rowIds.map(id => id!);
      await expect(preview(token, ids, ['remark'])).rejects.toThrow(ComparisonError);
      const plan = await preview(token, ids, ['amount','label']);
      if (plan.kind !== 'syncPreview') throw Error('Missing primary preview');
      expect(plan.rows).toStrictEqual([
        { id: ids[0], action: 'insert', fields: ['tenant','item_id','amount','label','note'],
          ignoredValues: { note: 'insert memo' } },
        { id: ids[1], action: 'update', fields: ['amount','label'] },
      ]);
      return apply(token, plan.approval);
    };
    const replaced = await primaryPlan();
    await query('DROP TABLE ' + b);
    await createTarget();
    await query("INSERT INTO " + b + " VALUES(10,'keep',1,'old',7)");
    await rejected(replaced);
    await expect(compare(mapping)).rejects.toThrow(/映射/);
    mapping = await mapPrimary();
    await rejected(await primaryPlan(), a);
    const stale = await primaryPlan();
    await query("UPDATE " + b + " SET remark='edited elsewhere'");
    await rejected(stale);
    expect(await target()).toEqual([{ label: 10, remark: 'edited elsewhere', entry_id: 1, amount: 'old', shop_id: 7 }]);
    expect(await (await primaryPlan())()).toEqual({ kind: 'synced', insert: 1, update: 1 });
    expect(await target()).toEqual([
      { label: 120, remark: 'edited elsewhere', entry_id: 1, amount: 'new', shop_id: 7 },
      { label: 340, remark: 'insert memo', entry_id: 2, amount: 'added', shop_id: 7 },
    ]);
    await drop();

    // The two private primary keys collide by name with ordinary columns on opposite sides.
    const text = config.type === 'sqlite' ? 'TEXT' : 'VARCHAR(40)';
    await query('CREATE TABLE ' + a + '(local_id INT PRIMARY KEY,tenant INT NOT NULL,sku ' + text +
      ' NOT NULL,cost INT,target_id INT,note VARCHAR(40))');
    await query('CREATE TABLE ' + b + '(target_id INT PRIMARY KEY,item ' + text +
      ' NOT NULL,local_id INT,remark VARCHAR(40),unit_price INT,owner_id INT NOT NULL)');
    await query('CREATE UNIQUE INDEX ' + a + '_ux ON ' + a + '(tenant,sku)');
    await query('CREATE UNIQUE INDEX ' + b + '_ux ON ' + b + '(item,owner_id)');
    await query("INSERT INTO " + a + " VALUES(811,5,'001',700,77,'hidden'),(812,6,'001',300,30,'missing')");
    await query("INSERT INTO " + b + " VALUES(921,'001',33,'retain',400,5),(922,'002',44,'leave',500,5)");
    const mapBusiness = () => map('unique', [['tenant','owner_id'],['sku','item'],['cost','unit_price'],
      ['target_id','local_id'],['note','remark']]);
    const businessPlan = async () => {
      const business = await mapBusiness();
      const keys = await run({ action: 'keys', requestId: randomUUID(), left, right, mapping: business });
      if (keys.kind !== 'keys') throw Error('Missing mapped unique index');
      expect(keys.options).toEqual([{ leftIndex: a + '_ux', rightIndex: b + '_ux', fields: ['tenant','sku'] }]);
      const unique = { kind: 'unique' as const, ...keys.options[0], stamp: keys.stamp };
      const report = await run({ action: 'compare', requestId: randomUUID(), left, right, mapping: business,
        match: unique, ignored: ['note'] });
      if (report.kind !== 'report') throw Error('Missing unique report');
      expect(report).toMatchObject({ mapping: business, keys: ['tenant','sku'], fields: ['cost','target_id'],
        counts: { left: 1, right: 1, changed: 1, same: 0 } });
      const { token } = report;
      const view = await page(token);
      expect(view.rowIds.slice(0,2)).toEqual([null,null]);
      expect(view.rows[1].key).toEqual({ tenant: 5, sku: '002' });
      expect(view.rows[2].right).toEqual({ tenant: 5, sku: '001', cost: 400, target_id: 33 });
      expect(JSON.stringify(view.rows)).not.toMatch(/811|812|921|922|hidden|retain/);
      const id = view.rowIds[2]!;
      await expect(preview(token, [id], ['unit_price'])).rejects.toThrow(ComparisonError);
      const plan = await preview(token, [id], ['cost','target_id']);
      if (plan.kind !== 'syncPreview') throw Error('Missing business preview');
      expect(plan.rows).toStrictEqual([{ id, action: 'update', fields: ['cost','target_id'] }]);
      return apply(token, plan.approval);
    };
    const moved = await businessPlan();
    await query("UPDATE " + a + " SET note='changed' WHERE local_id=811");
    await rejected(moved);
    const rebound = await businessPlan();
    await query('UPDATE ' + b + ' SET target_id=923 WHERE target_id=921');
    await rejected(rebound);
    const ddl = await businessPlan();
    await query('CREATE INDEX ' + a + '_ix ON ' + a + '(cost)');
    await rejected(ddl);
    await query('DROP INDEX ' + a + '_ix' + (config.type === 'mysql' ? ' ON ' + a : ''));
    expect(await (await businessPlan())()).toEqual({ kind: 'synced', insert: 0, update: 1 });
    expect(await target()).toEqual([
      { target_id: 922, item: '002', local_id: 44, remark: 'leave', unit_price: 500, owner_id: 5 },
      { target_id: 923, item: '001', local_id: 77, remark: 'retain', unit_price: 700, owner_id: 5 },
    ]);
  } finally {
    owner.emit('destroyed');
    await drop();
  }
}
