import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import { expect, it } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { LargeComparisons } from '../plugins/workbenches/data/src/main/io/comparisonReports';
import { IoJobs } from '../src/main/io/jobs';
import { tableReader } from '../plugins/workbenches/data/src/main/io/tableReader';
import { checkSqliteSource } from '../src/main/io/sqliteComparison';
import { compareTableRows, comparisonExport } from '../plugins/workbenches/data/src/renderer/components/workbench/rowComparison';
import type { ComparisonMapping, ComparisonMatch, LargeComparisonRequest } from '../src/shared/types/rowComparison';
import { conversionFor } from '../src/shared/utils/comparisonConversion';
import type { IoProgress } from '../src/shared/types/transfer';
import { attachTestDriver } from './fixtures/connector';
import { checkBusinessComparison } from './fixtures/businessComparisonContract';

async function connect(registry: ConnectionRegistry, source: { connectionId: string }) {
  const binding = attachTestDriver(registry, 'sqlite');
  const status = await registry.connect({
    ...binding, connectorSource: 'local', id: source.connectionId, type: 'sqlite', env: 'local', name: 'compare',
    filePath: ':memory:', host: '', port: 0, createdAt: '', updatedAt: '',
    ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
    ssl: { enabled: false, rejectUnauthorized: true },
  });
  expect(status.status, status.error).toBe('connected');
  const db = registry.getSqlAdapter(source.connectionId);
  const exec = async (sql: string) => {
    const result = await db.executeQuery(sql);
    expect(result.hasError, result.results[0]?.error).toBe(false);
  };
  return { db, exec };
}

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR).each(['UTF-16le','UTF-16be'])('拒绝把 %s 的 SQLite 原始字节当 UTF-8',async encoding=>{
  const registry=new ConnectionRegistry();
  const source={connectionId:'encoded',database:'memory',table:'words'};
  try {
    const {db,exec}=await connect(registry,source);
    await exec("PRAGMA encoding='"+encoding+"'");
    await exec('CREATE TABLE words (id INTEGER PRIMARY KEY, label TEXT)');
    await exec('INSERT INTO words VALUES (1,char(27721))');
    const result=await db.executeQuery('SELECT label,hex(label) AS bytes FROM words');
    expect(result.results[0].rows).toEqual([{label:'汉',bytes:encoding==='UTF-16le'?'496C':'6C49'}]);
    await expect(checkSqliteSource(db,source,new AbortController().signal)).rejects.toThrow('UTF-8');
  } finally {await registry.disconnectAll();}
});

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('按复合业务键核对不同主键，只更新已有目标，拒绝两端换绑', async () => {
  const registry = new ConnectionRegistry();
  try {
    await connect(registry,{connectionId:'inventory'});
    await checkBusinessComparison(registry,'inventory','memory');
  } finally { await registry.disconnectAll(); }
},30000);

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR).each([
  { partial: true, mode: '局部业务键只更新已配对的列' },
  { partial: false, mode: '主键插入必须校验忽略列' },
])('签名 SQLite 异构映射，$mode', async ({ partial }) => {
  const registry = new ConnectionRegistry();
  const left = { connectionId: 'convert', database: 'memory', table: 'incoming' };
  const right = { ...left, table: 'inventory' };
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, send() {} }) as unknown as WebContents;
  const jobs = new IoJobs();
  const comparisons = new LargeComparisons(registry, async () => undefined);
  const run = (req: LargeComparisonRequest) =>
    jobs.run(owner, req.requestId, job => comparisons.run(owner, req, job, () => {}));
  try {
    const { db, exec } = await connect(registry, left);
    await exec('CREATE TABLE incoming(id INTEGER PRIMARY KEY, sku TEXT NOT NULL, qty TEXT, reserve TEXT, note TEXT)');
    await exec('CREATE TABLE inventory(pk INTEGER PRIMARY KEY, code TEXT NOT NULL, stock INTEGER NOT NULL, held INTEGER NOT NULL, note TEXT)');
    await exec('CREATE UNIQUE INDEX incoming_key ON incoming(sku)');
    await exec('CREATE UNIQUE INDEX inventory_key ON inventory(code)');
    await exec("INSERT INTO incoming VALUES(1,'A',NULL,'001','source'),(2,'B','8',NULL,'new')");
    const pk = partial ? 91 : 1;
    await exec("INSERT INTO inventory VALUES(" + pk + ",'A',4,6,'keep')");
    const target = async () => (await db.executeQuery('SELECT * FROM inventory ORDER BY pk')).results[0].rows;
    const before = await target();
    const info = await run({ action: 'mapping', requestId: randomUUID(), left, right });
    if (info.kind !== 'mapping') throw Error('没有字段映射');
    const pairs = [1, 2, 3].map(i => {
      const a = info.left[i], b = info.right[i];
      const conversion = conversionFor(info.engine, a, b);
      return { left: a.name, right: b.name, ...(conversion && { conversion }) };
    });
    const mapping: ComparisonMapping = partial
      ? { kind: 'partial', key: 'unique', stamp: info.stamp, pairs, omitted: { left: ['note'], right: ['note'] } }
      : { kind: 'pairs', key: 'primary', stamp: info.stamp, pairs: [
        { left: 'id', right: 'pk' }, ...pairs, { left: 'note', right: 'note' },
      ] };
    let match: ComparisonMatch = { kind: 'primary' };
    if (partial) {
      const keys = await run({ action: 'keys', requestId: randomUUID(), left, right, mapping });
      if (keys.kind !== 'keys') throw Error('没有业务键');
      expect(keys.options).toEqual([{ leftIndex: 'incoming_key', rightIndex: 'inventory_key', fields: ['sku'] }]);
      match = { kind: 'unique', ...keys.options[0], stamp: keys.stamp };
    }
    const compare = () => run({ action: 'compare', requestId: randomUUID(), left, right, mapping, match, ignored: ['reserve'] });
    await expect(compare()).rejects.toThrow(/stock.*不接受空值/);
    await exec("UPDATE incoming SET qty='7' WHERE id=1");
    const preview = async () => {
      const report = await compare();
      if (report.kind !== 'report') throw Error('没有完整报告');
      const { token } = report;
      const view = await run({ action: 'page', requestId: randomUUID(), token, page: 1, filter: 'differences', query: '' });
      if (view.kind !== 'page') throw Error('没有差异页');
      expect(view.rows.map(row => row.status)).toEqual(['left', 'changed']);
      expect(view.rowIds).toEqual([partial ? null : expect.any(String), expect.any(String)]);
      const selected = view.rowIds.filter(id => id !== null);
      const plan = await run({ action: 'syncPreview', requestId: randomUUID(), token, selected, fields: ['qty'] });
      if (plan.kind !== 'syncPreview') throw Error('没有同步预览');
      expect(plan.rows.at(-1)).toEqual({ id: selected.at(-1), action: 'update', fields: ['qty'], converted: { qty: 7 } });
      if (!partial) expect(plan.rows[0]).toEqual({ id: selected[0], action: 'insert', fields: ['id','sku','qty','note','reserve'],
        ignoredValues: { reserve: '12' }, converted: { qty: 8, reserve: 12 } });
      return { token, approval: plan.approval };
    };
    if (!partial) {
      await expect(preview()).rejects.toThrow(/held.*不接受空值/);
      await exec("UPDATE incoming SET reserve='012' WHERE id=2");
      await expect(preview()).rejects.toThrow(/前导零/);
      await exec("UPDATE incoming SET reserve='12' WHERE id=2");
    }
    const approval = await preview();
    expect(await target()).toEqual(before);
    expect(await run({ action: 'syncApply', requestId: randomUUID(), ...approval, confirmTable: right.table }))
      .toEqual({ kind: 'synced', insert: partial ? 0 : 1, update: 1 });
    expect(await target()).toEqual([
      { pk, code: 'A', stock: 7, held: 6, note: 'keep' },
      ...(partial ? [] : [{ pk: 2, code: 'B', stock: 8, held: 12, note: 'new' }]),
    ]);
  } finally {
    owner.emit('destroyed');
    await registry.disconnectAll();
  }
}, 30_000);

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('签名 SQLite 两种对比都限定 main，拒绝 temp 遮蔽与有损文本，保留会话事务', async () => {
  const registry = new ConnectionRegistry();
  const left = { connectionId: 'compare', database: 'memory', table: 'a' };
  const right = { ...left, table: 'b' };
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, send() {} }) as unknown as WebContents;
  const jobs = new IoJobs();
  const comparisons = new LargeComparisons(registry, async () => undefined);
  const run = (req: LargeComparisonRequest) =>
    jobs.run(owner, req.requestId, job => comparisons.run(owner, req, job, () => {}));
  const full = async () => {
    const result = await run({ requestId: randomUUID(), action: 'compare', left, right, mapping:{kind:'names'}, match:{kind:'primary'}, ignored:[] });
    if (result.kind !== 'report') throw Error('没有完整报告');
    await run({ requestId: randomUUID(), action: 'release', token: result.token });
    return result.counts;
  };
  try {
    const { db, exec } = await connect(registry, left);
    const quick = () => compareTableRows({
      sql: {
        getTableStructure: (_id, database, table) => db.getTableStructure(database, table),
        executeQuery: (_id, sql) => db.executeQuery(sql),
        cancelQuery: async () => {},
      },
      io: { compareRows: run, cancelJob: async id => jobs.cancel(owner, id) },
      signal: new AbortController().signal, checkSession: () => true, progress() {}, limit: 100,
      left: { ...left, dialect: 'sqlite', connectionName: 'C' },
      right: { ...right, dialect: 'sqlite', connectionName: 'C' },
    });
    const columns = '(id TEXT PRIMARY KEY, value TEXT, raw BLOB)';
    await exec('CREATE TABLE main.a' + columns);
    await exec('CREATE TABLE main.b' + columns);
    await exec("INSERT INTO main.a VALUES ('键','🚀',X'FF00')");
    await exec('INSERT INTO main.b SELECT * FROM main.a');
    await exec('CREATE TEMP TABLE A' + columns);
    await exec("INSERT INTO temp.A VALUES ('键','unexpected',NULL)");
    await expect(quick()).rejects.toThrow(/临时/);
    await expect(full()).rejects.toThrow(/临时/);
    const rows: Record<string, unknown>[] = [];
    const meta = await db.getTableStructure(left.database, left.table);
    const stream = tableReader(registry, left, meta.columns, undefined, 'comparison');
    await stream(async batch => { rows.push(...batch); }, new AbortController().signal);
    expect(rows).toMatchObject([{ id: '键', value: '🚀', raw: new Uint8Array([255, 0]) }]);
    await exec('DROP TABLE temp.A');
    await exec('CREATE TEMP VIEW B AS SELECT * FROM main.a');
    await expect(quick()).rejects.toThrow(/临时/);
    await expect(full()).rejects.toThrow(/临时/);
    await exec('DROP VIEW temp.B');
    await exec('BEGIN');
    await exec("UPDATE main.a SET value='会话内'");
    const visible = await quick();
    expect(visible.rows[0]).toMatchObject({ status: 'changed', left: { value: '会话内' }, right: { value: '🚀' } });
    expect(comparisonExport(visible, visible.rows)[0].scope.range).toBe('session-visible-tables');
    expect(await full()).toMatchObject({ changed: 1 });
    await exec('ROLLBACK');
    expect((await quick()).rows[0].status).toBe('same');
    expect(await full()).toMatchObject({ same: 1 });
    for (const field of ['id', 'value']) {
      for (const hex of ['FF', 'EFBFBD', '610062']) {
        await exec('BEGIN');
        await exec('UPDATE main.a SET ' + field + "=CAST(X'" + hex + "' AS TEXT)");
        await expect(quick()).rejects.toThrow(/NUL|UTF-8/);
        await expect(full()).rejects.toThrow(/NUL|UTF-8/);
        await exec('ROLLBACK');
      }
    }
    expect(await full()).toMatchObject({ same: 1 });
  } finally { await registry.disconnectAll(); }
}, 30_000);

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('签名 SQLite 流式对比每侧 12 万行、超过 16 MiB，跨页搜索和导出', async () => {
  const registry = new ConnectionRegistry();
  const source = { connectionId: 'compare', database: 'memory', table: 'items' };
  const target = { ...source, table: 'copy_items' };
  const directory = await mkdtemp(join(tmpdir(), 'connbase-difference-export-'));
  const path = join(directory, 'report.json');
  const jobs = new IoJobs();
  const comparisons = new LargeComparisons(registry, async () => path);
  const cancelId = randomUUID();
  let stoppedAt = 0;
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send(_channel: string, event: IoProgress) {
      if (event.requestId === cancelId && event.rows >= 1024) {
        stoppedAt = event.rows;
        jobs.cancel(owner, cancelId);
      }
    },
  }) as unknown as WebContents;
  const run = (req: LargeComparisonRequest) =>
    jobs.run(owner, req.requestId, job => comparisons.run(owner, req, job, () => {}));
  let token: string | undefined;
  try {
    const { exec } = await connect(registry, source);
    await exec('CREATE TABLE items(tenant TEXT, id INTEGER, val TEXT, hidden TEXT, PRIMARY KEY (tenant, id))');
    await exec('CREATE TABLE copy_items(tenant TEXT, id INTEGER, val TEXT, PRIMARY KEY (tenant, id))');
    await exec("INSERT INTO items WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<120000) " +
      "SELECT 'test',n,printf('%0180d',n),'do-not-export' FROM seq");
    await exec("INSERT INTO copy_items SELECT tenant,id,CASE WHEN id%20000=0 THEN 'edited' ELSE val END FROM items WHERE id>75 ORDER BY id DESC");
    await exec("INSERT INTO copy_items SELECT tenant,id+120000,val FROM items WHERE id<=75");
    await expect(run({ requestId: cancelId, action: 'compare', left: source, right: target, mapping:{kind:'names'}, match:{kind:'primary'}, ignored:[] })).rejects.toThrow(/取消/);
    expect(stoppedAt).toBe(1024);
    expect(owner.listenerCount('destroyed')).toBe(0);
    const start = Date.now();
    const summary = await run({ requestId: randomUUID(), action: 'compare', left: source, right: target, mapping:{kind:'names'}, match:{kind:'primary'}, ignored:[] });
    if (summary.kind !== 'report') throw Error('没有完整报告');
    token = summary.token;
    console.info('SQLite 2 × 120000 rows:', Date.now() - start, 'ms', summary.counts);
    expect(summary).toMatchObject({
      leftRows: 120_000, rightRows: 120_000, excluded: ['hidden'], keys: ['tenant', 'id'],
      counts: { same: 119_919, changed: 6, left: 75, right: 75 },
    });
    const filter = { filter: 'differences', token, query: '' } as const;
    const page = await run({ ...filter, requestId: randomUUID(), action: 'page', page: 2 });
    if (page.kind !== 'page') throw Error('没有第二页');
    expect(page.matched).toBe(156);
    expect(page.rows.map(r => r.status)).toEqual([...Array(25).fill('left'), ...Array(25).fill('right')]);
    const search = { ...filter, query: 'EDITED' };
    const result = await run({ ...search, requestId: randomUUID(), action: 'page', page: 1 });
    expect(result).toMatchObject({ kind: 'page', matched: 6 });
    expect(await run({ ...search, requestId: randomUUID(), action: 'export',format:'json' }))
      .toEqual({ kind: 'export', rows: 6,format:'json' });
    const raw = await readFile(path, 'utf8');
    expect(raw).not.toMatch(/do-not-export|EDITED/);
    const { scope, differences } = JSON.parse(raw);
    expect(scope).toMatchObject({ matched: 6, searched: true, consistentSnapshot: false, range: 'session-visible-tables' });
    expect(differences.map((r: { key: { id: number } }) => r.key.id).sort((a: number, b: number) => a - b))
      .toEqual([20000, 40000, 60000, 80000, 100000, 120000]);
    expect(differences.every((r: { right: { val: string } }) => r.right.val === 'edited')).toBe(true);
  } finally {
    if (token) await run({ requestId: randomUUID(), action: 'release', token });
    await registry.disconnectAll();
    await unlink(path).catch(() => {});
    await rmdir(directory);
  }
}, 150_000);
