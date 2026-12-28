import {
  CONNECTION_SECRETS, type ConnectionConfig, type ConnectionSecret,
} from '../../shared/types/connection';
import { blockedSecrets, retainedKeyFiles } from '../../shared/utils/connectionSecrets';
import type { CryptoStore } from '../security/cryptoStore';
import { assertLocalSource, isConnection } from './exportConnection';

type Fields = Partial<Record<ConnectionSecret, string>>;

/** Credential ciphertext never enters a ConnectionConfig or an IPC return value. */
export interface StoredConnection {
  config: ConnectionConfig;
  credentials: Fields;
}

const fields = new Set<string>(CONNECTION_SECRETS);
const rootStrings = new Set([
  'id', 'connectorId', 'connectorSource', 'name', 'type', 'groupId', 'env', 'color', 'host', 'username',
  'database', 'filePath', 'authSource', 'keySeparator', 'sshAuthMethod', 'sshPrivateKeyPath',
  'sftpHomePath', 'createdAt', 'updatedAt', 'password', 'uri', 'apiKey', 'sshPrivateKey', 'sshPassphrase',
]);
const jumpStrings = new Set(['host', 'username', 'authMethod', 'hostFingerprint', 'privateKeyPath',
  'password', 'privateKey', 'passphrase']);
const tlsStrings = new Set(['caPath', 'certPath', 'keyPath']);

function validShape(config: ConnectionConfig): boolean {
  if (!isConnection(config) || /[@/?#\\]/.test(config.host) || /[@/?#\\]/.test(config.ssh.host)) return false;
  if (config.sshAuthMethod !== undefined && !['password', 'privateKey'].includes(config.sshAuthMethod)) return false;
  const keep = config.savedSecrets;
  if (keep !== undefined && (!Array.isArray(keep) || !keep.every(key => fields.has(key)) ||
      new Set(keep).size !== keep.length)) return false;
  // Drop neither unknown fields nor embedded objects silently. E.g. a private key must not
  // be smuggled into list()/export() under ssl, a username or an extra driver field.
  return Object.entries(config).every(([key, value]) => {
    if (rootStrings.has(key)) return value === undefined || typeof value === 'string';
    switch (key) {
      case 'tags': case 'savedSecrets': return true;
      case 'readOnly': return value === undefined || typeof value === 'boolean';
      case 'port': case 'redisDb': case 'connectionTimeoutMs':
        return value === undefined || Number.isFinite(value);
      case 'ssh':
        return Object.entries(config.ssh).every(([name, item]) =>
          name === 'enabled' || name === 'port' ||
          (jumpStrings.has(name) && (item === undefined || typeof item === 'string')));
      case 'ssl':
        return Object.entries(config.ssl).every(([name, item]) =>
          name === 'enabled' || name === 'rejectUnauthorized' ||
          (tlsStrings.has(name) && (item === undefined || typeof item === 'string')));
      default: return false;
    }
  });
}

function split(input: ConnectionConfig) {
  const { password, uri, apiKey, sshPrivateKey, sshPassphrase, ssh, savedSecrets = [], ...metadata } = input;
  const { password: jumpPassword, privateKey, passphrase, ...jump } = ssh;
  const values: Fields = {
    password, uri, apiKey, sshPrivateKey, sshPassphrase,
    'ssh.password': jumpPassword, 'ssh.privateKey': privateKey, 'ssh.passphrase': passphrase,
  };
  const config: ConnectionConfig = { ...metadata, ssh: jump, ssl: { ...metadata.ssl } };
  return { config, values, savedSecrets };
}

export function isStoredConnection(record: StoredConnection): boolean {
  if (!record || !validShape(record.config) || !record.credentials ||
    typeof record.credentials !== 'object' || Array.isArray(record.credentials) ||
    Object.keys(record).some(k => k !== 'config' && k !== 'credentials')) return false;
  const { values } = split(record.config);
  return record.config.savedSecrets === undefined && Object.values(values).every(v => v === undefined) &&
    Object.entries(record.credentials).every(([name, ciphertext]) =>
      fields.has(name) && typeof ciphertext === 'string' && /^enc:safe:[a-zA-Z0-9+/]+={0,2}$/.test(ciphertext));
}

export function viewConnection({ config, credentials }: StoredConnection): ConnectionConfig {
  const savedSecrets = CONNECTION_SECRETS.filter(key => credentials[key]);
  return structuredClone(savedSecrets.length ? { ...config, savedSecrets } : config);
}

/** Enforce the same target binding on transient tests and on persisted edits. */
function prepare(input: ConnectionConfig, prior?: StoredConnection) {
  assertLocalSource(input);
  if (!validShape(input)) throw new Error('连接字段无效，请核对主机、凭据及连接参数。');
  const { config, values, savedSecrets } = split(input);
  if (!config.ssh.enabled) delete config.ssh.privateKeyPath;
  if (!config.ssl.enabled) {
    delete config.ssl.certPath;
    delete config.ssl.keyPath;
  }
  const keep = savedSecrets.filter(key => !values[key]);
  if (keep.some(key => !prior?.credentials[key])) {
    throw new Error('原凭据已不可用，请重新打开连接并填写凭据。');
  }
  if (prior) {
    const previous = viewConnection(prior);
    if (retainedKeyFiles(previous, input).length) {
      throw new Error('目标已更改，请先移除旧的私钥或证书路径。');
    }
    if (blockedSecrets(previous, input).some(key => keep.includes(key))) {
      throw new Error('连接目标或认证设置已更改，请移除原凭据或重新填写。');
    }
  }
  return { config, values, keep };
}

export function sealConnection(crypto: CryptoStore, input: ConnectionConfig, prior?: StoredConnection): StoredConnection {
  const { config, values, keep } = prepare(input, prior);
  const credentials: Fields = {};
  for (const key of CONNECTION_SECRETS) {
    if (values[key]) {
      const encrypted = crypto.encrypt(values[key]);
      if (!encrypted) throw new Error('无法保存连接凭据。');
      credentials[key] = encrypted;
    } else if (keep.includes(key)) {
      credentials[key] = prior!.credentials[key];
    }
  }
  return { config, credentials };
}

/** This is the only path that opens a stored credential. Never return its result over IPC. */
export function openConnection(crypto: CryptoStore, input: ConnectionConfig, prior?: StoredConnection): ConnectionConfig {
  const { config, values, keep } = prepare(input, prior);
  for (const key of keep) {
    const plain = crypto.decrypt(prior!.credentials[key]);
    if (!plain) throw new Error('无法读取连接凭据，请检查系统密钥链。');
    values[key] = plain;
  }
  const { 'ssh.password': password, 'ssh.privateKey': privateKey, 'ssh.passphrase': passphrase, ...main } = values;
  return { ...config, ...main, ssh: { ...config.ssh, password, privateKey, passphrase } };
}

export function removeCredentials(record: StoredConnection): StoredConnection {
  const config = structuredClone(record.config);
  delete config.ssh.privateKeyPath;
  delete config.sshPrivateKeyPath;
  delete config.ssl.keyPath;
  delete config.ssl.certPath;
  config.updatedAt = new Date().toISOString();
  return { config, credentials: {} };
}
