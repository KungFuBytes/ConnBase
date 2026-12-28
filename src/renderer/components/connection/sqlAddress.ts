import type { SSLConfig } from '../../../shared/types/connection';

export type SqlDriver = 'mysql' | 'postgresql';

export interface SqlAddress {
  type: SqlDriver;
  host: string;
  port: number;
  database: string;
  username: string;
  ssl?: SSLConfig;
  connectionTimeoutMs?: number;
}

// All errors shown in previews must be static. URL and JSON parser errors can contain credentials.
export class ConnectionInputError extends Error {}

export function safeInputError(error: unknown) {
  return error instanceof ConnectionInputError ? error.message : '无法解析，请检查文件格式和编码。';
}

export function checkInput(valid: unknown, message: string): asserts valid {
  if (!valid) throw new ConnectionInputError(message);
}

export function publicText(value: unknown): string {
  checkInput(typeof value === 'string' && !/[\p{Cc}\p{Cf}\u2028\u2029]|(?::|%3a)(?:\/|%2f){2}|\$\{|(?:password|passwd|pwd|token|secret)\s*(?:=|%3d)/iu.test(value),
    '名称、用户名或数据库含控制字符、变量或疑似凭据。');
  return value;
}

export function sqlHost(value: unknown): string {
  checkInput(typeof value === 'string' && value, '请填写主机地址。');
  if (value.includes(':')) {
    const literal = value.startsWith('[') ? value : '[' + value + ']';
    checkInput(/^\[[\da-f:.]+\]$/i.test(literal) && URL.canParse('http://' + literal), 'IPv6 地址格式无效。');
    return literal.slice(1, -1);
  }
  // Reject ambiguous numeric addresses, escapes, sockets and alternate host lists.
  checkInput(/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?$/i.test(value) && URL.canParse('http://' + value)
    && new URL('http://' + value).hostname === value.toLowerCase(), '只支持单个主机名、IPv4 或 IPv6 地址。');
  return value;
}

export function sqlPort(value: unknown, type: SqlDriver): number {
  if (value === undefined) return type === 'mysql' ? 3306 : 5432;
  checkInput((typeof value === 'string' || typeof value === 'number') && /^\d+$/.test(String(value))
    && Number(value) > 0 && Number(value) <= 65535, '端口应为 1 至 65535 之间的整数。');
  return Number(value);
}

function decode(value: string) {
  try {
    const decoded = decodeURIComponent(value);
    if (!/[\p{Cc}\u2028\u2029]/u.test(decoded)) return decoded;
  } catch { /* Use a redacted message below. */ }
  throw new ConnectionInputError('请检查 UTF-8 百分号编码，连接串不能包含控制字符。');
}

function tls(type: SqlDriver, mode: string): SSLConfig {
  const mysql = type === 'mysql';
  if (mode === (mysql ? 'DISABLED' : 'disable')) return { enabled: false, rejectUnauthorized: true };
  if (mode === (mysql ? 'REQUIRED' : 'require')) return { enabled: true, rejectUnauthorized: false };
  if (mode === (mysql ? 'VERIFY_IDENTITY' : 'verify-full')) return { enabled: true, rejectUnauthorized: true };
  throw new ConnectionInputError(mysql
    ? '无法准确映射 TLS 模式。仅支持 sslMode=DISABLED、REQUIRED 或 VERIFY_IDENTITY。'
    : '无法准确映射 TLS 模式。仅支持 sslmode=disable、require 或 verify-full。');
}

/** Never store or display the source URI. File import consumes only address. */
export function parseSqlAddress(raw: string): { address: SqlAddress; password?: string } {
  checkInput(!/[\s#\\]/u.test(raw), '连接串不支持片段、反斜杠或空白，请对特殊字符进行百分号编码。');
  const match = /^(jdbc:)?(mysql|postgresql|postgres):\/\/([^/?]+)(?:\/([^/?]*))?(?:\?(.+))?$/i.exec(raw);
  checkInput(match && !(match[1] && match[2].toLowerCase() === 'postgres'),
    '请输入 mysql://、postgresql://、postgres:// 或对应的 JDBC 连接串。');
  const [, jdbc, scheme, authority, path = '', query = ''] = match;
  checkInput(!path.includes('@'), '路径含未编码的 @，请检查凭据与主机的分隔。');
  const type = scheme.toLowerCase() === 'mysql' ? 'mysql' : 'postgresql';
  const server = /^(?:([^:@]+)(?::([^@]*))?@)?(\[[\da-f:.]+\]|[^:@]+)(?::(\d+))?$/i.exec(authority);
  checkInput(server, '请检查主机和端口。IPv6 需加方括号，凭据中的 @ 需编码为 %40。');
  const [, user, secret, host, port] = server;
  const address: SqlAddress = {
    type, host: sqlHost(host), port: sqlPort(port, type),
    database: publicText(decode(path)), username: publicText(decode(user ?? '')),
  };
  let password = secret === undefined ? undefined : decode(secret);
  const seen = new Set<string>();
  if (user !== undefined) seen.add('user');
  if (secret !== undefined) seen.add('password');
  for (const pair of query ? query.split('&') : []) {
    const param = /^([a-zA-Z_]+)=([^?;]*)$/.exec(pair);
    checkInput(param, '参数须使用 key=value 并以 & 分隔，特殊字符请用百分号编码。');
    const [, key, encoded] = param;
    checkInput(!encoded.includes('+'), '请用 %2B 表示加号，%20 表示空格。');
    const value = decode(encoded);
    checkInput(!seen.has(key), '同一参数或凭据不能重复指定。');
    seen.add(key);
    if (key === 'user') {
      checkInput(value, '用户名参数不能为空。');
      address.username = publicText(value);
    } else if (key === 'password') {
      password = value;
    } else if (key === (type === 'mysql' ? 'sslMode' : 'sslmode')) {
      checkInput(!address.ssl, '不能同时指定多种 TLS 模式。');
      address.ssl = tls(type, value);
    } else if (jdbc && type === 'mysql' && key === 'useSSL') {
      checkInput(!address.ssl && value === 'false', '请使用单一的 sslMode 明确指定 TLS 模式。');
      address.ssl = tls(type, 'DISABLED');
    } else if (jdbc && type === 'postgresql' && key === 'ssl') {
      checkInput(!address.ssl && value === 'true', '请使用单一的 sslmode 明确指定 TLS 模式。');
      address.ssl = tls(type, 'verify-full');
    } else if ((type === 'mysql' || jdbc) ? key === 'connectTimeout' : key === 'connect_timeout') {
      const ms = Number(value) * (type === 'mysql' ? 1 : 1000);
      checkInput(/^\d+$/.test(value) && ms > 0 && ms <= 2147483647, '超时须为正整数，换算后不能超过 2147483647 毫秒。');
      address.connectionTimeoutMs = ms;
    } else {
      throw new ConnectionInputError('存在不支持的参数。仅可指定 user、password、' +
        (type === 'mysql' ? 'sslMode、connectTimeout（毫秒）。' : 'sslmode、' + (jdbc ? 'connectTimeout' : 'connect_timeout') + '（秒）。'));
    }
  }
  checkInput(!address.username.includes(':'), '用户名中含有冒号，请将密码与用户名分开填写。');
  return { address, password };
}

export function addressPreview(address: SqlAddress) {
  const { host, port, database, ssl, connectionTimeoutMs } = address;
  const target = (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
  const security = !ssl ? 'TLS 未指定，默认关闭' : !ssl.enabled ? 'TLS 关闭'
    : ssl.rejectUnauthorized ? 'TLS 校验证书' : 'TLS 不校验证书';
  return [target, database || '默认数据库', security, connectionTimeoutMs && connectionTimeoutMs + ' ms'].filter(Boolean).join(' · ');
}
