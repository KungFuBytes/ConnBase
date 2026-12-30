import { expect, it } from 'vitest';
import { addressPreview, parseSqlAddress, safeInputError } from '../src/renderer/components/connection/sqlAddress';
import { openConnection, sealConnection, viewConnection } from '../src/main/storage/connectionVault';
import { exportConnections, parseConnectionExport } from '../src/main/storage/exportConnection';
import { testCrypto } from './fixtures/testCrypto';
import { randomUUID } from 'node:crypto';

function sampleLogin(base:string, password='secret-'+randomUUID()) {
  const sample=new URL(base);
  sample.username='a@example';
  sample.password=encodeURIComponent(password);
  return sample.toString();
}

it('separates a decoded password from the endpoint and its preview', () => {
  const generated = randomUUID()+':a@#+';
  const { address, password } = parseSqlAddress(sampleLogin('mysql://db.invalid/%E5%BA%93?sslMode=VERIFY_IDENTITY&connectTimeout=900',generated));
  expect(password).toBe(generated);
  expect(address).toEqual({
    type: 'mysql', host: 'db.invalid', port: 3306, username: 'a@example', database: '库',
    ssl: { enabled: true, rejectUnauthorized: true }, connectionTimeoutMs: 900,
  });
  expect(addressPreview(address)).toBe('db.invalid:3306 · 库 · TLS 校验证书 · 900 ms');
});

it('maps JDBC parameters, IPv6 and explicit TLS modes without silently enabling certificate verification', () => {
  const { address, password } = parseSqlAddress('jdbc:postgresql://[::1]:5500/db?user=alice&password=secret%26more&sslmode=require&connectTimeout=4');
  expect(password).toBe('secret&more');
  expect(address).toEqual({
    type: 'postgresql', host: '::1', port: 5500, username: 'alice', database: 'db',
    ssl: { enabled: true, rejectUnauthorized: false }, connectionTimeoutMs: 4000,
  });
  expect(addressPreview(address)).toContain('[::1]:5500 · db · TLS 不校验证书');
  expect(parseSqlAddress('jdbc:mysql://db.invalid/db?sslMode=DISABLED').address.ssl?.enabled).toBe(false);
  expect(parseSqlAddress('jdbc:mysql://db.invalid/db?useSSL=false').address.ssl?.enabled).toBe(false);
  expect(parseSqlAddress('jdbc:postgresql://db.invalid/db?ssl=true').address.ssl).toEqual({ enabled: true, rejectUnauthorized: true });
  expect(parseSqlAddress('postgres://db.invalid?connect_timeout=2&sslmode=verify-full').address)
    .toMatchObject({ port: 5432, connectionTimeoutMs: 2000, ssl: { enabled: true, rejectUnauthorized: true } });
});

it('seals only the chosen password and round trips redacted metadata through the current backup format', () => {
  const crypto = testCrypto('synthetic-address-test');
  const { address, password } = parseSqlAddress('jdbc:mysql://db.invalid/db?user=alice&password=demo%40secret');
  const record = sealConnection(crypto, {
    ...address, password, id: 'test', env: 'prod', name: 'Demo', createdAt: '', updatedAt: '',
    ssh: { enabled: false, host: '', username: '', port: 22, authMethod: 'password' },
    ssl: { enabled: false, rejectUnauthorized: true },
  });
  const saved = viewConnection(record);
  const raw = JSON.stringify(exportConnections([saved], []));
  expect(JSON.stringify([record, saved, raw])).not.toMatch(/demo(?:@|%40)secret|jdbc:mysql/);
  expect(saved.savedSecrets).toEqual(['password']);
  expect(openConnection(crypto, saved, record).password).toBe('demo@secret');
  const restored = parseConnectionExport(raw).connections[0];
  expect(restored).toMatchObject({ host: 'db.invalid', database: 'db' });
  expect(restored).not.toHaveProperty('password');
  expect(restored).not.toHaveProperty('savedSecrets');
});

it.each([
  'sqlite://db.invalid', 'jdbc:postgres://db.invalid', 'postgres://host1,host2/db',
  'mysql://a@@host/db', sampleLogin('mysql://host:0'), 'mysql://host:-1', 'mysql://host:1.1',
  'mysql://host:65536', 'mysql://host:/db', 'mysql://host/db/test', 'mysql://[abc]:3/db',
  'mysql://host/db#fragment', 'mysql://host/%0a', 'mysql://host/%ff', 'mysql://host/%',
  'mysql://host?sslMode=PREFERRED', 'mysql://host?sslMode=VERIFY_CA', 'postgres://host?sslmode=prefer',
  'postgres://host?sslmode=verify-ca', 'mysql://host?sslmode=require', 'mysql://host?useSSL=true',
  'postgres://host?connect_timeout=0', 'postgres://host?connect_timeout=9999999999', 'mysql://host?connectTimeout=1.5',
  'mysql://host?user=a&user=b', sampleLogin('mysql://host?user=a'), sampleLogin('postgres://host?password=b'),
  'postgres://host?user=alice&', 'mysql://host?foo=bar', 'mysql://host?password=a+b',
  'mysql://host?password=abc;sslMode=REQUIRED', 'mysql://host?user=a%0Ab', 'mysql://host?user=%',
  'mysql://host?password=a%00b', 'mysql://localhost/%24%7BDB%7D', 'mysql://127.1/db',
  'mysql://user:123/secret@host', 'mysql://user%3Asecret@host', 'jdbc:mysql://host/db?useSSL=false&sslMode=REQUIRED',
  'jdbc:postgresql://host/db?sslmode=disable&ssl=true', 'jdbc:postgresql://host/db?ssl=false',
])('rejects unsupported or ambiguous addresses %#', value => {
  expect(() => parseSqlAddress(value)).toThrow();
});

it('never reflects rejected parameters or URL contents in diagnostics', () => {
  for (const uri of ['mysql://host/db?secret=value', sampleLogin('mysql://db#fragment'),
    'postgres://db?sslmode=secret', sampleLogin('mysql://db/%ZZ')]) {
    expect(() => parseSqlAddress(uri)).toThrow();
    try { parseSqlAddress(uri); }
    catch (error) { expect(safeInputError(error)).not.toContain('secret'); }
  }
  expect(safeInputError(new SyntaxError('stored secret in JSON'))).not.toContain('secret');
});
