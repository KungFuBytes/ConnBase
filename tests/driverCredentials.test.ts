import { afterEach, describe, expect, it, vi } from 'vitest';
import { driverConfig, jumpConfig } from '../src/main/drivers/driverCredentials';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { safeServerVersion } from '../src/main/drivers/connectionDiagnosis';
import type { ConnectionConfig } from '../src/shared/types/connection';
import type { DriverProfile } from '../src/shared/types/localTools';
import { attachTestDriver, mysqlFixtureCapabilities } from './fixtures/connector';

const factory = vi.hoisted(() => ({ createAdapter: vi.fn(), createSshTunnel: vi.fn() }));
vi.mock('../src/main/plugins/drivers', () => ({ loadDriver: () => ({...factory, createSshHub:vi.fn()}) }));

const config: ConnectionConfig = {
  id: 'db', name: 'sample', type: 'mysql', connectorId: 'drivers.mysql', connectorSource: 'local',
  env: 'dev', host: 'database.invalid', port: 3306, readOnly: true,
  username: 'db-user', password: 'secret-password', apiKey: 'secret-api', filePath: 'example.sqlite',
  uri: 'mongodb://uri-user:secret-uri@one.invalid:27017,two.invalid:27017/db',
  sshAuthMethod: 'privateKey', sshPrivateKey: 'secret-key', sshPassphrase: 'secret-passphrase',
  sshPrivateKeyPath: 'secret-path',
  ssh: {
    enabled: true, host: 'jump.invalid', username: 'jump-user', port: 22, authMethod: 'password',
    password: 'secret-jump', privateKey: 'secret-jump-key', privateKeyPath: 'secret-jump-path',
    passphrase: 'secret-jump-phrase', hostFingerprint: 'SHA256:' + 'A'.repeat(43),
  },
  ssl: { enabled: false, rejectUnauthorized: true, keyPath: 'secret-tls', certPath: 'secret-cert' },
  createdAt: '', updatedAt: '',
};

function setup() {
  const registry = new ConnectionRegistry();
  attachTestDriver(registry, 'mysql', true);
  const adapter = {
    kind: 'sql', connect: vi.fn(), ping: vi.fn().mockResolvedValue({ version: 'MySQL 8.0', latencyMs: 1 }),
    capabilities: mysqlFixtureCapabilities(),
    disconnect: vi.fn(),
  };
  factory.createAdapter.mockReturnValue(adapter);
  factory.createSshTunnel.mockResolvedValue({ localHost: '127.0.0.1', localPort: 13306, close: vi.fn() });
  return { registry, adapter };
}

afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

describe('连接器凭据边界', () => {
  it('授权和活跃会话只保留元数据，跳板机和目标数据库仅收到各自的凭据', async () => {
    const { registry } = setup();
    const authorize = vi.spyOn(registry.plugins, 'authorize');
    expect(await registry.connect(config)).toMatchObject({ status: 'connected', serverVersion: 'MySQL 8.0' });
    const metadata = registry.getSession(config.id).config;
    expect(metadata).toMatchObject({ id: config.id, host: config.host, readOnly: true });
    expect(JSON.stringify([authorize.mock.calls, metadata])).not.toMatch(/secret-|db-user|jump\./);
    expect(factory.createSshTunnel.mock.calls[0][0]).toEqual({
      enabled: true, host: 'jump.invalid', username: 'jump-user', port: 22, authMethod: 'password',
      password: config.ssh.password, hostFingerprint: config.ssh.hostFingerprint,
    });
    const [target, host, port, viaTunnel] = factory.createAdapter.mock.calls[0];
    expect([host, port, viaTunnel]).toEqual(['127.0.0.1', 13306, true]);
    expect(target.password).toBe(config.password);
    expect(JSON.stringify({ ...target, password: undefined })).not.toMatch(/secret-|jump\.|jump-user|SHA256/);
    await registry.disconnectAll();
  });

  it('按签名清单和认证方式投递凭据，不向文件、密钥或 API 密钥登录附送密码', () => {
    const to = (kind: DriverProfile['kind'], transport: DriverProfile['transport'] = 'tcp') =>
      driverConfig(config, { kind, transport, accentColor: '', capabilities: [] }, false);
    expect(JSON.stringify(to('sql', 'file'))).not.toContain('secret-');
    expect(to('sql', 'file').filePath).toBe(config.filePath);
    expect(to('mongodb').uri).toBe(config.uri);
    expect(to('mongodb').password).toBeUndefined();
    expect(to('elasticsearch').apiKey).toBe(config.apiKey);
    expect(to('elasticsearch').password).toBeUndefined();
    expect(to('ssh', 'ssh').sshPrivateKey).toBe(config.sshPrivateKey);
    expect(to('ssh', 'ssh').sshPassphrase).toBe(config.sshPassphrase);
    expect(to('ssh', 'ssh').sshPrivateKeyPath).toBeUndefined();
    expect(to('ssh', 'ssh').password).toBeUndefined();
    const jump = jumpConfig({ ...config.ssh, authMethod: 'privateKey' });
    expect(jump.privateKey).toBe(config.ssh.privateKey);
    expect(jump.passphrase).toBe(config.ssh.passphrase);
    expect(jump.privateKeyPath).toBeUndefined();
    expect(jump.password).toBeUndefined();
    expect(to('redis').password).toBe(config.password);
    expect(to('redis').apiKey).toBeUndefined();
  });

  it('服务端版本和耗时无法将明文凭据带回连接测试或活跃状态', async () => {
    const { registry, adapter } = setup();
    adapter.ping.mockResolvedValue({ version: 'MySQL ' + config.password, latencyMs: config.apiKey });
    const test = await registry.testConnection(config);
    const connected = await registry.connect(config);
    expect(test.success).toBe(true);
    expect(connected.status).toBe('connected');
    expect(JSON.stringify([test, connected, registry.getStatuses()])).not.toContain('secret-');
    for (const value of ['MongoDB secret-uri', 'MySQL secret-jump', { value: config.password }, 'line\n2']) {
      expect(safeServerVersion(value, config)).toBeUndefined();
    }
    await registry.disconnectAll();
  });

  it('驱动错误只回传标准诊断，目标驱动不能冒充首次跳板机指纹提示', async () => {
    const { registry, adapter } = setup();
    adapter.connect.mockRejectedValue(Object.assign(new Error(config.password), {
      code: 'SSH_TRUST_REQUIRED', fingerprint: 'SHA256:' + 'B'.repeat(43),
    }));
    const test = await registry.testConnection(config);
    const connected = await registry.connect(config);
    expect(test.success).toBe(false);
    expect(connected.status).toBe('error');
    expect(JSON.stringify([test, connected])).not.toMatch(/secret-|SHA256/);
  });
});
