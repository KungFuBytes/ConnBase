import { attachTestDriver, mysqlFixtureCapabilities } from './fixtures/connector';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import type { ConnectionConfig } from '../src/shared/types/connection';

// Exercise the actual session registry and plugin host without creating any sockets.
const mock = vi.hoisted(() => ({ driver: vi.fn(), tunnel: vi.fn() }));
vi.mock('../src/main/plugins/drivers', () => ({
  loadDriver: () => ({ createAdapter: mock.driver, createSshTunnel: mock.tunnel, createSshHub:vi.fn() }),
}));

function config(id = 'a'): ConnectionConfig {
  return {
    id, connectorId:'drivers.mysql', connectorSource:'local', name: 'MySQL', type: 'mysql', env: 'dev', host: 'mysql.invalid', port: 3306,
    ssh: { enabled: true, host: 'ssh.invalid', username: 'test', authMethod: 'password', port: 22 },
    ssl: { enabled: false, rejectUnauthorized: true }, createdAt: '', updatedAt: '',
  };
}

const ping = { version: 'fixture', latencyMs: 1 };
function fixture() {
  const adapter = {
    capabilities: mysqlFixtureCapabilities(),
    kind: 'sql', connect: vi.fn(async () => undefined), ping: vi.fn(async () => ping),
    disconnect: vi.fn(async () => undefined),
  };
  const tunnel = { localHost: '127.0.0.1', localPort: 4406, close: vi.fn(async () => undefined) };
  mock.driver.mockReturnValueOnce(adapter);
  mock.tunnel.mockResolvedValueOnce(tunnel);
  return { adapter, tunnel };
}

// Pause on an exact async boundary, without sleeps or assumptions about the event loop.
function pause<T>(result: T) {
  let signal!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>(resolve => { signal = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  return { entered, resume, run: async () => { signal(); await release; return result; } };
}

let registry: ConnectionRegistry;
it('rejects a driver whose advertised write protection differs from its signed manifest before dialing', async()=>{
  const {adapter}=fixture();
  adapter.capabilities['sql.safe-mutations']=!adapter.capabilities['sql.safe-mutations'];
  expect((await registry.connect(config())).status).toBe('error');
  expect(adapter.connect).not.toHaveBeenCalled();
});
beforeEach(() => {
  registry = new ConnectionRegistry();
  attachTestDriver(registry,'mysql',true);
  mock.driver.mockReset();
  mock.tunnel.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('取消建立中的连接', () => {
  it('等待授权时断开，迟到的授权不能建立隧道', async () => {
    const gate = pause(registry.plugins.connector(config()));
    vi.spyOn(registry.plugins, 'authorize').mockImplementationOnce(gate.run);
    const opening = registry.connect(config());
    await gate.entered;
    await registry.disconnect('a');
    gate.resume();
    expect(await opening).toMatchObject({ status: 'disconnected', error: expect.stringContaining('取消') });
    expect(mock.tunnel).not.toHaveBeenCalled();
    expect(mock.driver).not.toHaveBeenCalled();
    expect(registry.getStatuses()).toEqual({});
  });

  it('等待 SSH 转发时取消，释放迟到的隧道，不再建立数据库连接', async () => {
    const { tunnel } = fixture();
    const gate = pause(tunnel);
    mock.tunnel.mockReset().mockImplementationOnce(gate.run);
    const opening = registry.connect(config());
    await gate.entered;
    await registry.disconnect('a');
    expect(() => registry.requireIdle('drivers.mysql')).toThrow(/使用/);
    gate.resume();
    expect((await opening).status).toBe('disconnected');
    expect(mock.driver).not.toHaveBeenCalled();
    expect(tunnel.close).toHaveBeenCalledTimes(1);
    expect(() => registry.requireIdle('drivers.mysql')).not.toThrow();
  });

  it('取消正在连接的驱动，不执行 ping，清理异常不阻止隧道关闭', async () => {
    const { adapter, tunnel } = fixture();
    const gate = pause(undefined);
    adapter.connect.mockImplementationOnce(gate.run);
    adapter.disconnect.mockRejectedValueOnce(new Error('adapter already closed'));
    const opening = registry.connect(config());
    await gate.entered;
    await registry.disconnect('a');
    gate.resume();
    expect((await opening).status).toBe('disconnected');
    expect(adapter.ping).not.toHaveBeenCalled();
    expect(adapter.disconnect).toHaveBeenCalledTimes(1);
    expect(tunnel.close).toHaveBeenCalledTimes(1);
    expect(() => registry.getSession('a')).toThrow();
  });

  it('测试结果返回前仍可取消，清理期间保持占用，避免提示过时的成功结果', async () => {
    const { adapter, tunnel } = fixture();
    const gate = pause(undefined);
    adapter.disconnect.mockImplementationOnce(gate.run);
    const testing = registry.testConnection(config());
    await gate.entered;
    expect(() => registry.requireIdle('drivers.mysql')).toThrow(/使用/);
    await registry.disconnect('a');
    gate.resume();
    expect(await testing).toMatchObject({ success: false, message: expect.stringContaining('取消') });
    expect(tunnel.close).toHaveBeenCalledTimes(1);
    expect(() => registry.requireIdle('drivers.mysql')).not.toThrow();
  });

  it('同 ID 改地址重连，旧 ping 返回时只清理旧资源，保留新会话', async () => {
    const first = fixture();
    const second = fixture();
    const gate = pause(ping);
    first.adapter.ping.mockImplementationOnce(gate.run);
    const opening = registry.connect(config());
    await gate.entered;
    await registry.disconnect('a');
    const next = { ...config(), host: 'new.invalid' };
    expect((await registry.connect(next)).status).toBe('connected');
    gate.resume();
    expect((await opening).status).toBe('disconnected');
    expect(registry.getSession('a').config.host).toBe(next.host);
    expect(registry.getSqlAdapter('a')).toBe(second.adapter);
    expect(first.adapter.disconnect).toHaveBeenCalledTimes(1);
    expect(first.tunnel.close).toHaveBeenCalledTimes(1);
    expect(second.adapter.disconnect).not.toHaveBeenCalled();
    expect(second.tunnel.close).not.toHaveBeenCalled();
  });

  it('正常重连不会取消自身，用户在关闭前一会话时断开则终止重连', async () => {
    const first = fixture();
    const second = fixture();
    const gate = pause(undefined);
    second.adapter.disconnect.mockImplementationOnce(gate.run);
    expect((await registry.connect(config())).status).toBe('connected');
    expect((await registry.connect(config())).status).toBe('connected');
    expect(first.adapter.disconnect).toHaveBeenCalledTimes(1);
    const reconnecting = registry.connect(config());
    await gate.entered;
    await registry.disconnect('a');
    gate.resume();
    expect((await reconnecting).status).toBe('disconnected');
    expect(second.tunnel.close).toHaveBeenCalledTimes(1);
    expect(mock.driver).toHaveBeenCalledTimes(2);
    expect(registry.getStatuses()).toEqual({});
  });

  it('全部断开会同时终止已连接会话、正在连接的会话和连接测试', async () => {
    const active = fixture();
    const pending = fixture();
    const testing = fixture();
    const gate = pause(ping);
    const other = pause(ping);
    pending.adapter.ping.mockImplementationOnce(gate.run);
    testing.adapter.ping.mockImplementationOnce(other.run);
    await registry.connect(config('a'));
    const connecting = registry.connect(config('b'));
    await gate.entered;
    const test = registry.testConnection(config('c'));
    await other.entered;
    await registry.disconnectAll();
    gate.resume();
    other.resume();
    expect((await connecting).status).toBe('disconnected');
    expect(await test).toMatchObject({ success: false, message: expect.stringContaining('取消') });
    expect(registry.getStatuses()).toEqual({});
    for (const { adapter, tunnel } of [active, pending, testing]) {
      expect(adapter.disconnect).toHaveBeenCalledTimes(1);
      expect(tunnel.close).toHaveBeenCalledTimes(1);
    }
  });

  it('停用时取消进行中的连接，恢复授权也不自动复活', async () => {
    const { adapter, tunnel } = fixture();
    const gate = pause(ping);
    adapter.ping.mockImplementationOnce(gate.run);
    const opening = registry.connect(config());
    await gate.entered;
    vi.spyOn(registry.plugins, 'connector').mockImplementationOnce(() => { throw new Error('已停用'); });
    await registry.disconnectUnavailable();
    gate.resume();
    expect((await opening).status).toBe('disconnected');
    expect(tunnel.close).toHaveBeenCalledTimes(1);
    expect(registry.getStatuses()).toEqual({});
  });

  it.each(['connect', 'testConnection'] as const)('%s 期间拒绝同 ID 的重复连接与测试，不影响其他 ID', async method => {
    const first = fixture();
    const second = fixture();
    const gate = pause(ping);
    first.adapter.ping.mockImplementationOnce(gate.run);
    const opening = registry[method](config());
    await gate.entered;
    expect(await registry.connect(config())).toMatchObject({ status: 'error', error: expect.stringContaining('正在') });
    expect(await registry.testConnection(config())).toMatchObject({ success: false, message: expect.stringContaining('正在') });
    expect(mock.driver).toHaveBeenCalledTimes(1);
    expect((await registry.connect(config('b'))).status).toBe('connected');
    await registry.disconnect('a');
    gate.resume();
    await opening;
    expect(registry.getSqlAdapter('b')).toBe(second.adapter);
    expect(first.adapter.disconnect).toHaveBeenCalledTimes(1);
    expect(first.tunnel.close).toHaveBeenCalledTimes(1);
  });
});
