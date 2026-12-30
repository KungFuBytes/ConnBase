import { expect, it } from 'vitest';
import { planMigration, readForeignConnections } from '../src/renderer/components/connection/foreignConnections';
import type { ConnectorPlugin } from '../src/shared/plugins/catalog';
import { exportConnections, parseConnectionExport } from '../src/main/storage/exportConnection';

const mysql = { driver: 'mysql', id: 'drivers.mysql', source: 'local' } as ConnectorPlugin;
const source = (name: string, configuration: object) => ({
  name, provider: 'mysql', driver: 'mysql8', password: 'hidden-in-record', configuration,
});
const parse = (...connections: unknown[]) => readForeignConnections('DBeaver', JSON.stringify({
  connections: Object.fromEntries(connections.map((c, index) => [index, c])),
}));

it('imports only allowlisted metadata from DBeaver and rejects incompatible records individually', () => {
  const sensitiveName = new URL('mysql://db.invalid');
  sensitiveName.username = 'alice';
  sensitiveName.password = 'hidden-' + crypto.randomUUID();
  const rows = parse(
    source('本地', { host: 'db.invalid', port: '3307', database: 'orders', 'auth-properties': { password: 'hidden-in-auth' } }),
    source('URL', { url: 'jdbc:mysql://db2.invalid/sales?user=alice&password=hidden-in-url&sslMode=VERIFY_IDENTITY' }),
    { provider: 'postgresql', driver: 'postgres-jdbc', name: 'PG', configuration: { host: 'pg.invalid' } },
    source('隧道', { host: 'db.invalid', handlers: { ssh: { password: 'hidden-in-ssh' } } }),
    source('不匹配', { host: 'other.invalid', url: 'jdbc:mysql://db.invalid' }),
    source('不支持参数', { url: 'jdbc:mysql://db.invalid/?unknown=hidden-in-query' }),
    source(sensitiveName.toString(), { host: 'db.invalid' }),
    source('驱动参数', { host: 'db.invalid', properties: { ssl: true } }),
    source('错误类型', { url: 'jdbc:postgresql://pg.invalid' }),
    { provider: 'sqlite', configuration: {} }, null,
  );
  expect(rows).toHaveLength(11);
  expect(rows[0]).toMatchObject({ name: '本地', address: { host: 'db.invalid', port: 3307, database: 'orders' } });
  expect(rows[1]).toMatchObject({ address: { host: 'db2.invalid', username: 'alice', ssl: { enabled: true, rejectUnauthorized: true } } });
  expect(rows[2]).toMatchObject({ address: { type: 'postgresql', port: 5432 } });
  for (const row of rows.slice(3)) expect(row).toHaveProperty('error');
  expect(JSON.stringify(rows)).not.toMatch(/hidden|"password":/);
});

it('never accepts a ConnBase backup through external migration or the reverse', () => {
  const backup = JSON.stringify(exportConnections([], []));
  expect(() => readForeignConnections('DBeaver', backup)).toThrow();
  expect(() => parseConnectionExport(JSON.stringify({ connections: {} }))).toThrow();
  expect(() => readForeignConnections('DBeaver', '{')).toThrow();
  expect(() => parse()).toThrow('没有连接');
  expect(() => parse(...Array(1001).fill(null))).toThrow('1000');
  for (const format of ['Navicat', 'DataGrip'] as const) {
    expect(() => readForeignConnections(format, '<!DOCTYPE project><project/>')).toThrow('XML');
  }
});

it('resolves existing and in-file name collisions without overwriting records, transferring secrets or selecting ambiguous providers', () => {
  const rows = parse(...['Team', 'team', ' Team '].map(name => source(name, { host: 'localhost' })));
  const plan = (policy: 'skip' | 'rename', excluded = new Set<number>(), plugins = [mysql], names = ['TEAM', 'team (2)']) =>
    planMigration(rows, names, plugins, policy, excluded, 'prod').map(row => row.config);
  expect(plan('skip')).toEqual([undefined, undefined, undefined]);
  expect(plan('skip', new Set([0]), [mysql], []).map(c => c?.name)).toEqual([undefined, 'team', undefined]);
  const configs = plan('rename');
  expect(configs.map(c => c?.name)).toEqual(['Team (3)', 'team (4)', 'Team (5)']);
  for (const config of configs) {
    expect(config).toMatchObject({ id: '', connectorId: 'drivers.mysql', env: 'prod', readOnly: true, ssh: { enabled: false } });
    expect(config).not.toHaveProperty('password');
    expect(config).not.toHaveProperty('uri');
  }
  expect(plan('rename', new Set(), [])).toEqual([undefined, undefined, undefined]);
  expect(plan('rename', new Set(), [mysql, mysql])).toEqual([undefined, undefined, undefined]);
});
