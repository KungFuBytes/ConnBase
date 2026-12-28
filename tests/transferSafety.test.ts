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
import { TableTransfers } from '../src/main/io/transfer';
import type { ConnectionConfig } from '../src/shared/types/connection';
import type { TransferRequest } from '../src/shared/types/transfer';
import { attachTestDriver } from './fixtures/connector';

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

// driverPath selects the edition's signed development CBPs. Do not replace the published release cache.
describe.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('签名连接器的传输安全边界', () => {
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
        action: 'preview', requestId: randomUUID(), source, target,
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
