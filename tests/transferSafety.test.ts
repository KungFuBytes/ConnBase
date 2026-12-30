import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import { describe, expect, it } from 'vitest';
import { loadSqlJs } from '../plugins/connectors/sqlite/adapter';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { IoJobs } from '../src/main/io/jobs';
import { TableTransfers } from '../plugins/workbenches/data/src/main/io/transfer';
import type { ConnectionConfig } from '../src/shared/types/connection';
import type { TransferItem, TransferRequest } from '../src/shared/types/transfer';
import { attachTestDriver, signedDriver } from './fixtures/connector';
import { checkTransfers } from './fixtures/transferContract';

const { startBinlogServer } = createRequire(import.meta.url)('./fixtures/mysql-binlog.cjs');
const loopback = '127.0.0.1';

function config(id: string, type: 'mysql' | 'sqlite', connectorId: string): ConnectionConfig {
  return {
    id, name: id, env: 'local', type, connectorId, connectorSource: 'local', createdAt: '', updatedAt: '',
    host: loopback, port: 0, connectionTimeoutMs: 2500,
    ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
    ssl: { enabled: false, rejectUnauthorized: true },
  };
}

function transferFixture(registry: ConnectionRegistry, item: Omit<TransferItem, 'mode'>) {
  const jobs = new IoJobs();
  const transfers = new TableTransfers(registry);
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: () => {} }) as unknown as WebContents;
  const run = (req: TransferRequest) => jobs.run(owner, req.requestId, job => transfers.run(owner, req, job));
  return {
    preview: (mode: TransferItem['mode']) => run({ ...item, action: 'preview', requestId: randomUUID(), mode }),
    apply: (token: string) => run({ action: 'apply', requestId: randomUUID(), token, confirmTable: item.target.table }),
    query: async (id: string, sql: string) => {
      const result = await registry.getSqlAdapter(id).executeQuery(sql, item.source.database);
      expect(result.hasError, result.results.find(r => r.error)?.error).toBe(false);
      return result.results.at(-1)!.rows;
    },
    close: async () => { owner.emit('destroyed'); await registry.disconnectAll(); },
  };
}

// driverPath selects the edition's signed development CBPs. Do not replace the published release cache.
describe.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('签名连接器的传输安全边界', () => {
  it('SQLite 签名包逐表核对追加、跳过、仅更新和新增或更新，冲突整表回滚', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'connbase-transfer-sqlite-'));
    try {
      const binding = signedDriver('sqlite').item.id;
      await checkTransfers({ ...config('source', 'sqlite', binding), filePath: ':memory:' }, directory);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 45000);

  it('SQLite 来源拒绝截断或损坏的文本主键和同名临时表，恢复后仅预览主表差异', async () => {
    const registry = new ConnectionRegistry();
    const { connectorId } = attachTestDriver(registry, 'sqlite');
    const source = { connectionId: 'source', database: 'main', table: 'items' };
    const target = { connectionId: 'target', database: 'main', table: 'items' };
    const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: () => {} }) as unknown as WebContents;
    const jobs = new IoJobs();
    const transfers = new TableTransfers(registry);
    const preview = () => {
      const requestId = randomUUID();
      return jobs.run(owner, requestId, job => transfers.run(owner, {
        action: 'preview', mode: 'update', requestId, source, target,
        mapping: ['code', 'label'].map(name => ({ source: name, target: name })),
      }, job));
    };
    const query = async (endpoint: typeof source, sql: string) => {
      const result = await registry.getSqlAdapter(endpoint.connectionId).executeQuery(sql, endpoint.database);
      expect(result.hasError, result.results.find(r => r.error)?.error).toBe(false);
      return result.results.at(-1)!.rows;
    };
    const columns = '(code TEXT NOT NULL PRIMARY KEY, label TEXT NOT NULL)';
    const original = { code: 'A', label: 'kept' };
    const unchanged = async () => expect(await query(target, 'SELECT * FROM main.items')).toEqual([original]);
    try {
      for (const endpoint of [source, target]) {
        const login = { ...config(endpoint.connectionId, 'sqlite', connectorId), filePath: ':memory:' };
        const status = await registry.connect(login);
        expect(status.status, status.error).toBe('connected');
        await query(endpoint, 'CREATE TABLE main.items ' + columns);
      }
      await query(target, "INSERT INTO main.items VALUES ('A','kept')");
      for (const [key, bytes] of [["'A'||char(0)||'B'", '410042'], ["CAST(X'80' AS TEXT)", '80']]) {
        await query(source, "INSERT INTO main.items VALUES (" + key + ",'unsafe')");
        expect(await query(source, 'SELECT typeof(code) AS kind, hex(code) AS bytes FROM main.items'))
          .toEqual([{ kind: 'text', bytes }]);
        await expect(preview(), bytes).rejects.toThrow();
        await unchanged();
        await query(source, 'DELETE FROM main.items');
      }
      await query(source, "INSERT INTO main.items VALUES ('A','main-value')");
      await query(source, 'CREATE TEMP TABLE items ' + columns);
      await query(source, "INSERT INTO temp.items VALUES ('A','shadow-value')");
      expect(await query(source, 'SELECT label FROM items')).toEqual([{ label: 'shadow-value' }]);
      await expect(preview()).rejects.toThrow();
      await unchanged();
      await query(source, 'DROP TABLE temp.items');
      expect(await preview()).toMatchObject({
        success: true, preview: {
          mode: 'update', total: 1, counts: { insert: 0, update: 1, skip: 0, unchanged: 0 },
          sample: [{ code: 'A', label: 'main-value' }], decisions: [{ action: 'update', before: original }],
        },
      });
      await unchanged();
    } finally {
      owner.emit('destroyed');
      await registry.disconnectAll();
    }
  }, 30000);

  it('SQLite 同一源文件在另一连接提交后，旧镜像不可继续写入目标', async () => {
    const registry = new ConnectionRegistry();
    const { connectorId } = attachTestDriver(registry, 'sqlite');
    const directory = await mkdtemp(join(tmpdir(), 'connbase-stale-source-'));
    const filePath = join(directory, 'source.sqlite');
    const source = { connectionId: 'source', database: 'main', table: 'products' };
    const target = { ...source, connectionId: 'target' };
    const fixture = transferFixture(registry, {
      source, target, mapping: ['id', 'price'].map(name => ({ source: name, target: name })),
    });
    const open = async (id: string, path: string) => {
      const status = await registry.connect({ ...config(id, 'sqlite', connectorId), filePath: path });
      expect(status.status, status.error).toBe('connected');
    };
    try {
      const create = 'CREATE TABLE products (id INTEGER PRIMARY KEY, price INTEGER NOT NULL)';
      await open('source', filePath);
      await fixture.query('source', create + '; INSERT INTO products VALUES (1,20)');
      await open('target', ':memory:');
      await fixture.query('target', create + '; INSERT INTO products VALUES (1,10)');
      await open('editor', filePath);
      const { preview } = await fixture.preview('update');
      expect(preview).toMatchObject({
        sample: [{ id: 1, price: 20 }], decisions: [{ action: 'update', before: { id: 1, price: 10 } }],
      });
      const before = await readFile(filePath);
      await fixture.query('editor', 'UPDATE products SET price=30 WHERE id=1');
      expect((await readFile(filePath)).equals(before)).toBe(false);
      await expect(fixture.apply(preview!.token)).rejects.toThrow();
      expect(await fixture.query('target', 'SELECT * FROM products')).toEqual([{ id: 1, price: 10 }]);
      await registry.disconnect('source');
      await open('source', filePath);
      expect((await fixture.preview('update')).preview?.sample).toEqual([{ id: 1, price: 30 }]);
      expect(await fixture.query('target', 'SELECT * FROM products')).toEqual([{ id: 1, price: 10 }]);
    } finally {
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);

  it.skipIf(!process.env.CONNBASE_TEST_MYSQL_HOME)('MySQL 无权查看目标触发器时拒绝追加和合并，旁表保持不变', async () => {
    const registry = new ConnectionRegistry();
    const { connectorId } = attachTestDriver(registry, 'mysql');
    const source = { connectionId: 'writer', database: 'shop', table: 'cb_hidden_source' };
    const target = { connectionId: 'limited', database: 'shop', table: 'cb_hidden_target' };
    const fixture = transferFixture(registry, {
      source, target, mapping: ['id', 'label'].map(name => ({ source: name, target: name })),
    });
    const path = './fixtures/isolatedMysql.mjs';
    const server = await (await import(path)).startIsolatedMysql({ limitedTriggerTarget: true });
    try {
      for (const [id, options] of [['writer', server.options], ['limited', server.limited]] as const) {
        const status = await registry.connect({ ...config(id, 'mysql', connectorId), database: 'shop',
          port: options.port, username: options.user, password: options.password, connectionTimeoutMs: 15000 });
        expect(status.status, status.error).toBe('connected');
      }
      const limited = registry.getSqlAdapter('limited');
      expect(limited.capabilities?.['sql.verified-append']).toBeTypeOf('function');
      expect(limited.capabilities?.['sql.verified-merge']).toBeTypeOf('function');
      await fixture.query('writer', 'CREATE TABLE cb_hidden_source LIKE cb_hidden_target');
      await fixture.query('writer', 'CREATE TABLE cb_hidden_side LIKE cb_hidden_target');
      await fixture.query('writer', "INSERT INTO cb_hidden_source VALUES (1,'transfer')");
      await fixture.query('writer', 'CREATE TRIGGER cb_hidden_hook AFTER INSERT ON cb_hidden_target ' +
        'FOR EACH ROW INSERT INTO cb_hidden_side VALUES (NEW.id, NEW.label)');
      const triggers = "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA='shop' " +
        "AND EVENT_OBJECT_TABLE='cb_hidden_target'";
      expect(await fixture.query('writer', triggers)).toHaveLength(1);
      expect(await fixture.query('limited', triggers)).toEqual([]);
      // Prove that this account can insert and that the invisible trigger really
      // changes the side table. Roll back this control before exercising transfers.
      const control = await limited.executeQuery("BEGIN; INSERT INTO cb_hidden_target VALUES (9,'probe'); " +
        'SELECT * FROM cb_hidden_side; ROLLBACK', 'shop');
      expect(control.hasError).toBe(false);
      expect(control.results[2].rows).toEqual([{ id: 9, label: 'probe' }]);
      const unchanged = async () => {
        expect(await fixture.query('writer', 'SELECT * FROM cb_hidden_target')).toEqual([]);
        expect(await fixture.query('writer', 'SELECT * FROM cb_hidden_side')).toEqual([]);
      };
      await unchanged();
      for (const mode of ['append', 'skip', 'upsert'] as const) {
        const attempt = async () => {
          const plan = await fixture.preview(mode);
          return plan.preview ? fixture.apply(plan.preview.token) : plan;
        };
        await expect(attempt(), mode).rejects.toThrow();
        await unchanged();
      }
    } finally {
      try { await fixture.close(); } finally { await server.close(); }
    }
  }, 120000);

  it('拒绝会在第二批删除首批记录的 SQLite 触发器，不改变原文件', async () => {
    const registry = new ConnectionRegistry();
    const { connectorId } = attachTestDriver(registry, 'sqlite');
    const source = { connectionId: 'from', database: 'memory', table: 'items' };
    const target = { connectionId: 'to', database: 'target.sqlite', table: 'items' };
    const jobs = new IoJobs();
    const transfers = new TableTransfers(registry);
    const owner = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, send: () => {},
    }) as unknown as WebContents;
    const run = (request: TransferRequest) =>
      jobs.run(owner, request.requestId, job => transfers.run(owner, request, job));
    const directory = await mkdtemp(join(tmpdir(), 'connbase-transfer-trigger-'));
    const filePath = join(directory, target.database);
    const ddl = 'CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT)';
    try {
      // Only fixture creation needs raw SQL.js. Both transfer endpoints use signed driver packages.
      const SQL = await loadSqlJs();
      const seed = new SQL.Database();
      try {
        seed.run(ddl);
        seed.run('CREATE TRIGGER remove_first AFTER INSERT ON items WHEN NEW.id=129 ' +
          'BEGIN DELETE FROM items WHERE id=1; END;');
        await writeFile(filePath, seed.export(), { flag: 'wx' });
      } finally { seed.close(); }
      const before = await readFile(filePath);
      for (const endpoint of [
        { ...config(source.connectionId, 'sqlite', connectorId), filePath: ':memory:' },
        { ...config(target.connectionId, 'sqlite', connectorId), filePath },
      ]) {
        const status = await registry.connect(endpoint);
        expect(status.status, status.error).toBe('connected');
      }
      const from = registry.getSqlAdapter(source.connectionId);
      const to = registry.getSqlAdapter(target.connectionId);
      const values = Array.from({ length: 129 }, (_, i) => '(' + (i + 1) + ",'original')").join(',');
      expect((await from.executeQuery(ddl + '; INSERT INTO items VALUES ' + values)).hasError).toBe(false);
      const { preview } = await run({
        action: 'preview', mode:'append', requestId: randomUUID(), source, target,
        mapping: ['id', 'label'].map(name => ({ source: name, target: name })),
      });
      expect(preview?.total).toBe(129);
      await expect(run({
        action: 'apply', requestId: randomUUID(), token: preview!.token, confirmTable: target.table,
      })).rejects.toThrow(/触发器|传输未完成/);
      expect(await to.getAllRows(target.database, target.table)).toEqual([]);
      expect(await from.getAllRows(source.database, source.table)).toHaveLength(129);
      expect(await readFile(filePath)).toEqual(before);
      expect(owner.listenerCount('destroyed')).toBe(0);
    } finally {
      await registry.disconnectAll();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);

  it('MySQL 独立读取连接在握手时断开会拒绝流任务，连接池与下一次读取仍可用', async () => {
    const registry = new ConnectionRegistry();
    const { connectorId } = attachTestDriver(registry, 'mysql');
    const fixture = await startBinlogServer();
    const sockets = new Set<Socket>();
    let dropNext = false;
    let dropped = 0;
    const track = (socket: Socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
    };
    // Only the dedicated read connection loses the greeting. No traffic leaves loopback.
    const proxy = createServer(client => {
      track(client);
      if (dropNext) {
        dropNext = false;
        dropped++;
        client.end();
        return;
      }
      const upstream = createConnection({ host: loopback, port: fixture.port });
      track(upstream);
      client.once('close', () => upstream.destroy());
      upstream.once('close', () => client.destroy());
      client.pipe(upstream).pipe(client);
    });
    const controller = new AbortController();
    try {
      proxy.listen(0, loopback);
      await once(proxy, 'listening');
      const address = proxy.address();
      if (!address || typeof address === 'string') throw Error('未能获取隔离端口。');
      const conf = { ...config('stream', 'mysql', connectorId), port: address.port, database: 'shop' };
      const status = await registry.connect(conf);
      expect(status.status, status.error).toBe('connected');
      const db = registry.getSqlAdapter(conf.id);
      const stream = db.capabilities?.['sql.stream-rows'];
      if (!stream) throw Error('签名包未声明流式读取能力。');
      const req = { database: conf.database, sql: 'SELECT 1', fields: ['1'] };
      let received = 0;
      const read = () => stream(req, async rows => { received += rows.length; }, controller.signal);
      dropNext = true;
      // A rejection caused only by the watchdog is a failure, not a handled network error.
      const watchdog = setTimeout(() => controller.abort(), 5000);
      try { await expect(read()).rejects.toThrow(); }
      finally { clearTimeout(watchdog); }
      expect(dropped).toBe(1);
      expect(controller.signal.aborted).toBe(false);
      expect(received).toBe(0);
      expect((await db.ping()).version).toContain('connbase-fixture');
      await read();
      expect(received).toBe(1);
    } finally {
      controller.abort();
      await registry.disconnectAll();
      for (const socket of sockets) socket.destroy();
      if (proxy.listening) await new Promise<void>(resolve => proxy.close(() => resolve()));
      await fixture.close();
    }
  }, 20000);
});
