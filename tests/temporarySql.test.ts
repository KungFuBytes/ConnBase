import { EventEmitter } from 'node:events';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { ProductionDeclined } from '../src/main/ipc/production';
import { TemporarySqlWrites, temporaryFailureOutcome, type TemporarySqlOpen, type TemporarySqlRequest } from '../plugins/workbenches/data/src/main/ipc/temporarySql';
import type { PluginHost } from '../src/main/plugins/pluginHost';
import type { ConnectionConfig } from '../src/shared/types/connection';
import type { QueryExecutionResponse } from '../src/shared/types/database';
import { attachTestDriver } from './fixtures/connector';

function windowEvent() {
  const owner = Object.assign(new EventEmitter(), { id: 2, isDestroyed: () => false });
  const event = { sender: owner as unknown as WebContents } as IpcMainInvokeEvent;
  const access = {
    epoch: 1,
    requireOwner(e: IpcMainInvokeEvent) { if (e !== event) throw Error('wrong owner'); },
    requireOpen(rev?: number) { if (rev !== this.epoch) throw Error('locked'); },
  };
  return { owner, event, access };
}

const scope = { tab: 'editor', database: 'shop', connectionId: 'c' };
const request: TemporarySqlOpen = { ...scope, minutes: 1 };
const sql = 'UPDATE items SET price=5 WHERE id=1';
const config = (type: 'mysql' | 'postgresql'): ConnectionConfig => ({
  readOnly: true, id: 'c', name: '测试', connectorId: type, connectorSource: 'local', type,
  database: 'shop', env: 'dev', productionDatabases: ['Shop'], createdAt: '1', updatedAt: '1',
  host: 'test.invalid', port: 3306, username: 'reader', savedSecrets: ['password'],
  ssh: { enabled: false, host: '', username: '', port: 22, authMethod: 'password' },
  ssl: { enabled: false, rejectUnauthorized: true },
});
const response: QueryExecutionResponse = {
  hasError: false, totalDurationMs: 1, results: [{
    columns: [], rows: [], rowCount: 0, sql: 'driver-private', affectedRows: 1, durationMs: 1, message: 'driver-private',
  }],
};

function gate<T>(value: T) {
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { ready, release, run: async () => { entered(); await wait; return value; } };
}

async function fixture(type: 'mysql' | 'postgresql' = 'mysql', shared = false) {
  const saved = config(type);
  if (shared) saved.ssh = {
    enabled: true, sharedFrom: 'jump', shareId: 'shared1', host: 'jump.invalid',
    hostFingerprint: 'sha256:fixture', username: 'test', port: 22, authMethod: 'password',
  };
  const resolveConnection = vi.fn((item: ConnectionConfig) => ({
    ...item, password: 'vault-private', ssh: { ...item.ssh, password: shared ? 'jump-private' : undefined },
  }));
  const store = { getConnectionById: () => structuredClone(saved), resolveConnection };
  const tx = {
    execute: vi.fn(async (_sql: string, _signal?: AbortSignal) => response),
    executeBound: vi.fn(async (_sql: string, _params: unknown[], _signal?: AbortSignal) => response),
    finish: vi.fn(async (_commit: boolean) => {}), active: vi.fn(() => true),
  };
  const begin = vi.fn(async (_database: string) => tx);
  const adapter = (write: boolean) => ({
    kind: 'sql', capabilities: { 'sql.bound-query': vi.fn(), ...(write && { 'sql.manual-transaction': begin }) },
    connect: vi.fn(async () => {}), ping: vi.fn(async () => ({ version: '8.1', latencyMs: 1 })),
    disconnect: vi.fn(async () => {}), executeQuery: vi.fn(),
  });
  const original = adapter(false);
  const temporary = adapter(true);
  const createAdapter = vi.fn((item: ConnectionConfig) => item.readOnly ? original : temporary);
  const forward = vi.fn(async (_host: string, _port: number, _timeout: number, _signal: AbortSignal, _lost: () => void) => ({
    localHost: '127.0.0.1', localPort: 3440, close: vi.fn(async () => {}),
  }));
  const closeHub = vi.fn();
  const createSshHub = vi.fn(async () => ({ forward, close: closeHub }));
  const plugin = { id: type, profile: { kind: 'sql', transport: 'tcp', capabilities: ['sql.manual-transaction', 'sql.bound-query'] } };
  const plugins = {
    connector: () => plugin, authorize: async () => plugin, requireCurrent: () => {},
    load: () => ({ createAdapter }), tunnelProvider: () => ({ id: 'ssh' }), authorizeTunnel: async () => ({ createSshHub }),
  };
  const registry = new ConnectionRegistry(plugins as unknown as PluginHost);
  expect((await registry.connect(resolveConnection(saved))).status).toBe('connected');
  resolveConnection.mockClear();
  const base = registry.getSession('c');
  const { owner, event, access } = windowEvent();
  const approve = vi.fn(async () => true);
  const review = vi.fn(async () => true);
  const writes = new TemporarySqlWrites(registry, store, access, approve, review);
  const open = (req = request) => writes.open(event, req);
  const grant = async () => ({ ...scope, sql, token: (await open()).token });
  const run = (req: TemporarySqlRequest, signal?: AbortSignal) => writes.execute(event, req, signal);
  return {
    access, approve, base, begin, closeHub, createAdapter, createSshHub, event, forward, grant, open, original, owner,
    registry, resolveConnection, review, run, saved, temporary, tx, writes,
  };
}

describe('桌面临时写入', () => {
  afterEach(() => vi.useRealTimers());

  it('只在确认后开独立连接，保留只读原会话及保存配置，校验生产库且隐藏凭据和参数', async () => {
    const f = await fixture('postgresql');
    const before = structuredClone(f.saved);
    const lease = await f.grant();
    expect(f.approve).toHaveBeenCalledWith({ name: '测试', connectionId: 'c', database: 'shop', minutes: 1, production: true });
    expect(f.resolveConnection).not.toHaveBeenCalled();
    const template = 'UPDATE public.items SET note=:v WHERE id=1';
    const result = await f.run({ ...lease, sql: template, params: [{ name: 'v', type: 'text', value: 'parameter-private' }] });
    expect(f.tx.executeBound).toHaveBeenCalledWith(expect.stringContaining('$1'), ['parameter-private'], expect.any(AbortSignal));
    expect(f.review).toHaveBeenCalledWith('c', { database: 'shop', table: 'public.items', action: '临时写入 · UPDATE' });
    expect(f.tx.finish).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.begin).toHaveBeenCalledWith('shop');
    expect(f.createAdapter.mock.calls.map(([cfg]) => cfg.readOnly)).toEqual([true, false]);
    expect(f.saved).toEqual(before);
    expect(f.registry.getSession('c')).toBe(f.base);
    expect(f.registry.getSqlAdapter('c')).toBe(f.original);
    expect(f.original.disconnect).not.toHaveBeenCalled();
    expect(f.temporary.disconnect).toHaveBeenCalledOnce();
    expect(f.temporary.executeQuery).not.toHaveBeenCalled();
    expect(result.results[0]).toMatchObject({ sql: template, affectedRows: 1 });
    expect(JSON.stringify([f.approve.mock.calls, f.review.mock.calls, result, f.base.config])).not.toContain('-private');
    f.writes.revoke(f.event, lease.token);
    await expect(f.run(lease)).rejects.toThrow(/失效/);
    expect(f.owner.listenerCount('destroyed')).toBe(0);
  });

  it('只接受原标签页、数据库、窗口及一次简单 DML，拒绝跨库、脚本和未知参数', async () => {
    const f = await fixture();
    await expect(f.open({ ...request, minutes: 2 as 1 })).rejects.toThrow();
    const lease = await f.grant();
    await expect(f.open()).rejects.toThrow(/申请/);
    await expect(f.writes.execute(windowEvent().event, lease)).rejects.toThrow();
    for (const patch of [{ tab: 'other' }, { connectionId: 'other' }, { database: 'other' }, { token: 'bogus' },
      { readOnly: false }, { sql: 'UPDATE other.items SET price=1' }, { sql: sql + '; COMMIT' },
      { sql: 'SELECT 1' }, { sql: 'DROP TABLE items' }, { sql: sql + ' /* invalid */' },
      { sql: 'INSERT INTO items VALUES (:missing)' }, { sql: sql + '; DELETE FROM items' }]) {
      await expect(f.run({ ...lease, ...patch })).rejects.toThrow();
    }
    expect(f.review).not.toHaveBeenCalled();
    expect(f.resolveConnection).not.toHaveBeenCalled();
    await f.run({ ...lease, sql: "INSERT INTO shop.items VALUES (1,'x;y');" });
    expect(f.tx.finish).toHaveBeenCalledExactlyOnceWith(true);
    f.writes.clear();
  });

  it('拒绝授权或生产复核时不开临时连接，生产拒绝保留可识别的取消类型', async () => {
    const f = await fixture();
    f.approve.mockResolvedValueOnce(false);
    await expect(f.open()).rejects.toThrow(/取消/);
    const req = await f.grant();
    f.review.mockRejectedValueOnce(new ProductionDeclined('private'));
    await expect(f.run(req)).rejects.toBeInstanceOf(ProductionDeclined);
    f.review.mockResolvedValueOnce(false);
    await expect(f.run(req)).rejects.toThrow(/生产/);
    expect(f.resolveConnection).not.toHaveBeenCalled();
    f.writes.clear();
  });

  it('非保护库仅确认授权，实际事务仍固定到所选数据库', async () => {
    const f = await fixture();
    const database = 'catalog';
    const { token } = await f.open({ ...request, database });
    expect(f.approve).toHaveBeenCalledWith(expect.objectContaining({ database, production: false }));
    f.review.mockResolvedValueOnce(false);
    await f.run({ ...scope, database, token, sql: 'DELETE FROM catalog.items WHERE id=1' });
    expect(f.review).toHaveBeenCalledWith('c', expect.objectContaining({ database, table: 'catalog.items' }));
    expect(f.begin).toHaveBeenCalledWith(database);
    expect(f.tx.finish).toHaveBeenCalledExactlyOnceWith(true);
    f.writes.clear();
  });

  it('确认等待期间清理、刷新、销毁或崩溃，迟到的同意不能恢复权限', async () => {
    for (const reason of ['clear', 'destroyed', 'did-navigate', 'render-process-gone']) {
      const f = await fixture();
      const approval = gate(true);
      f.approve.mockImplementationOnce(approval.run);
      const open = f.open();
      await approval.ready;
      if (reason === 'clear') f.writes.clear();
      else f.owner.emit(reason);
      approval.release();
      await expect(open).rejects.toThrow(/失效/);
      expect(f.owner.listenerCount('did-navigate')).toBe(0);
      expect(f.resolveConnection).not.toHaveBeenCalled();
    }
  });

  it('授权只持续 1 或 5 分钟，执行不会续期，等待生产确认也不能越过期限', async () => {
    const f = await fixture();
    vi.useFakeTimers();
    const start = Date.now();
    const ticket = await f.open({ ...request, minutes: 5 });
    expect(ticket.expires).toBe(start + 300_000);
    await vi.advanceTimersByTimeAsync(299_999);
    await f.run({ ...scope, sql, token: ticket.token });
    await vi.advanceTimersByTimeAsync(1);
    await expect(f.run({ ...scope, sql, token: ticket.token })).rejects.toThrow(/失效/);
    const req = await f.grant();
    const decision = gate(true);
    f.review.mockImplementationOnce(decision.run);
    const execution = f.run(req);
    await decision.ready;
    await vi.advanceTimersByTimeAsync(60_000);
    decision.release();
    await expect(execution).rejects.toThrow(/失效/);
    expect(f.begin).toHaveBeenCalledOnce();
  });

  it('执行中断线仍通知原有快照监听器，取消当前语句且旧授权不可在重连后使用', async () => {
    const f = await fixture();
    const req = await f.grant();
    const pending = gate(response);
    f.tx.execute.mockImplementationOnce(pending.run);
    f.registry.onSessionClosed = vi.fn();
    const running = f.run(req);
    await pending.ready;
    await expect(f.run(req)).rejects.toThrow(/等待/);
    await f.registry.disconnect('c');
    expect(f.registry.onSessionClosed).toHaveBeenCalledWith('c');
    expect(f.tx.execute.mock.calls[0][1]?.aborted).toBe(true);
    pending.release();
    await expect(running).rejects.toThrow();
    expect(f.tx.finish).toHaveBeenCalledExactlyOnceWith(false);
    expect(f.temporary.disconnect).toHaveBeenCalledOnce();
    await f.registry.connect(f.saved);
    await expect(f.run(req)).rejects.toThrow(/失效/);
  });

  it('执行后提交前复核工作区、版本、信号、会话和授权期限', async () => {
    for (const reason of ['epoch', 'updated', 'readOnly', 'cancel', 'revoke', 'clock', 'clear']) {
      const f = await fixture();
      const req = await f.grant();
      const controller = new AbortController();
      f.tx.execute.mockImplementationOnce(async () => {
        if (reason === 'epoch') f.access.epoch++;
        if (reason === 'updated') f.saved.updatedAt = '2';
        if (reason === 'readOnly') f.saved.readOnly = false;
        if (reason === 'cancel') controller.abort();
        if (reason === 'revoke') f.writes.revoke(f.event, req.token);
        if (reason === 'clock') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001);
        if (reason === 'clear') f.writes.clear();
        return response;
      });
      try {
        await expect(f.run(req, controller.signal)).rejects.toThrow();
        expect(f.tx.finish).toHaveBeenCalledExactlyOnceWith(false);
        expect(f.original.disconnect).not.toHaveBeenCalled();
      } finally { f.writes.clear(); vi.restoreAllMocks(); }
    }
  });

  it('复用核对过的 SSH 跳板，临时转发断开时只回滚临时工作', async () => {
    const f = await fixture('mysql', true);
    const req = await f.grant();
    f.tx.execute.mockImplementationOnce(async () => {
      f.forward.mock.calls[1][4]();
      return response;
    });
    await expect(f.run(req)).rejects.toThrow(/取消/);
    expect(f.createSshHub).toHaveBeenCalledOnce();
    expect(f.forward).toHaveBeenCalledTimes(2);
    expect(f.tx.finish).toHaveBeenCalledExactlyOnceWith(false);
    expect(f.closeHub).not.toHaveBeenCalled();
    expect(f.registry.getSession('c')).toBe(f.base);
    expect(f.createAdapter.mock.calls[1][0].ssh.password).toBeUndefined();
    await f.registry.disconnectAll();
    expect(f.closeHub).toHaveBeenCalledOnce();
  });

  it('归还迟到的临时连接，驱动返回原实例时不能断开只读连接', async () => {
    const f = await fixture();
    const req = await f.grant();
    const late = gate(undefined);
    f.temporary.connect.mockImplementationOnce(late.run);
    const running = f.run(req);
    await late.ready;
    f.writes.clear();
    late.release();
    await expect(running).rejects.toThrow(/取消/);
    expect(f.begin).not.toHaveBeenCalled();
    expect(f.temporary.disconnect).toHaveBeenCalledOnce();
    f.createAdapter.mockReturnValueOnce(f.original);
    await expect(f.run(await f.grant())).rejects.toThrow();
    expect(f.original.disconnect).not.toHaveBeenCalled();
    f.writes.clear();
  });

  it('不泄露连接错误或参数，拒绝未知提交状态下自动重试、回滚或伪报成功', async () => {
    const f = await fixture();
    const req = await f.grant();
    f.temporary.connect.mockRejectedValueOnce(Error('vault-private'));
    await expect(f.run(req)).rejects.toThrow(/临时写入未完成/);
    f.tx.execute.mockResolvedValueOnce({ ...response, hasError: true });
    await expect(f.run(req)).rejects.toThrow(/权限和约束/);
    expect(f.tx.finish).toHaveBeenCalledExactlyOnceWith(false);
    f.tx.finish.mockClear().mockRejectedValueOnce(Error('parameter-private'));
    const unknownCommit = await f.run(req).catch(error => error);
    expect(unknownCommit.message).toBe('无法确认提交结果。请重新读取数据库，勿重复提交。');
    expect(temporaryFailureOutcome(unknownCommit, true)).toEqual({ status: 'error', errorMessage: unknownCommit.message });
    expect(temporaryFailureOutcome(Error('parameter-private'), true)).toEqual({ status: 'cancelled' });
    expect(f.tx.finish).toHaveBeenCalledExactlyOnceWith(true);
    await expect(f.run(req)).rejects.toThrow(/失效/);
    expect(f.registry.getSqlAdapter('c')).toBe(f.original);
    f.writes.clear();
  });

  it('已发出提交后撤权，提交获确认时明确告知，不能伪报取消或再回滚', async () => {
    const f = await fixture();
    const req = await f.grant();
    f.tx.finish.mockImplementationOnce(async () => { f.writes.clear(); });
    const confirmed = await f.run(req).catch(error => error);
    expect(confirmed.message).toContain('数据库已确认提交');
    expect(temporaryFailureOutcome(confirmed, true)).toEqual({ status: 'success', rowCount: 1 });
    await expect(f.run(req)).rejects.toThrow(/失效/);
    expect(f.tx.finish).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.temporary.disconnect).toHaveBeenCalledOnce();
  });
});

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR || !process.env.CONNBASE_TEST_MYSQL_HOME)(
  '隔离 MySQL 8 签名驱动通过独立事务写入，原会话和保存配置全程只读', async () => {
    const path = './fixtures/isolatedMysql.mjs';
    const server = await (await import(path)).startIsolatedMysql();
    const registry = new ConnectionRegistry();
    const { owner, event, access } = windowEvent();
    const saved: ConnectionConfig = {
      ...config('mysql'), ...attachTestDriver(registry, 'mysql'), connectorSource: 'local',
      host: server.options.host, port: server.options.port, username: server.options.user,
    };
    const resolveConnection = (input: ConnectionConfig) => ({ ...input, password: server.options.password });
    const store = { getConnectionById: () => structuredClone(saved), resolveConnection };
    const writes = new TemporarySqlWrites(registry, store, access, async () => true, async () => true);
    try {
      const writer = { ...resolveConnection(saved), readOnly: false, id: 'fixture' };
      expect((await registry.connect(writer)).status).toBe('connected');
      const setup = registry.getSqlAdapter('fixture');
      expect((await setup.executeQuery('CREATE TABLE items(id INT PRIMARY KEY, price INT) ENGINE=InnoDB')).hasError).toBe(false);
      expect((await registry.connect(resolveConnection(saved))).status).toBe('connected');
      const original = registry.getSqlAdapter('c');
      const insert = 'INSERT INTO items VALUES(1, 2)';
      expect((await original.executeQuery(insert)).hasError).toBe(true);
      const { token } = await writes.open(event, request);
      const run = (statement: string) => writes.execute(event, { ...scope, token, sql: statement });
      expect((await run(insert)).results[0].affectedRows).toBe(1);
      await writes.execute(event, {
        ...scope, token, sql: 'UPDATE items SET price=:p WHERE id=1', params: [{ name: 'p', type: 'number', value: '5' }],
      });
      expect((await original.executeQuery('SELECT price FROM items')).results[0].rows).toEqual([{ price: 5 }]);
      expect((await original.executeQuery('DELETE FROM items')).hasError).toBe(true);
      expect((await run('DELETE FROM items WHERE id=1')).results[0].affectedRows).toBe(1);
      writes.revoke(event, token);
      await expect(run(insert)).rejects.toThrow(/失效/);
      expect(registry.getSqlAdapter('c')).toBe(original);
      expect(registry.getSession('c').config.readOnly).toBe(true);
      expect(saved.readOnly).toBe(true);
      expect(owner.listenerCount('destroyed')).toBe(0);
      expect((await setup.executeQuery('SELECT * FROM items')).results[0].rows).toEqual([]);
    } finally {
      writes.clear();
      await registry.disconnectAll();
      await server.close();
    }
  }, 150_000);
