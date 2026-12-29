import {
  CONNECTION_SECRETS, type ConnectionConfig, type ConnectionSecret, type DriverField,
} from '../../shared/types/connection';
import { driverSecret, isDriverSecret, requireDriverValues, validDriverMap } from '../../shared/utils/driverFields';
import {connectionNote} from '../../shared/utils/connectionEdits';
import { blockedSecrets, retainedKeyFiles } from '../../shared/utils/connectionSecrets';
import type { CryptoStore } from '../security/cryptoStore';
import { assertLocalSource, isConnection } from './exportConnection';
import {v4 as uuid,validate as validUuid} from 'uuid';
import {validRoute} from './networkProfiles';
import {sameRoute} from '../../shared/types/network';
import {forwardIssue} from '../../shared/utils/sshForward';

type Fields = Partial<Record<ConnectionSecret, string>>;

/** Credential ciphertext never enters a ConnectionConfig or an IPC return value. */
export interface StoredConnection {
  config: ConnectionConfig;
  credentials: Fields;
}

const fields = new Set<string>(CONNECTION_SECRETS);
function knownSecret(k:string):k is ConnectionSecret { return fields.has(k) || isDriverSecret(k); }
const rootStrings = new Set([
  'id', 'connectorId', 'connectorSource', 'name', 'type', 'groupId', 'env', 'color', 'host', 'username',
  'database', 'note', 'filePath', 'authSource', 'keySeparator', 'sshAuthMethod', 'sshPrivateKeyPath',
  'sftpHomePath', 'createdAt', 'updatedAt', 'password', 'uri', 'apiKey', 'sshPrivateKey', 'sshPassphrase',
]);
const jumpStrings = new Set(['host', 'username', 'authMethod', 'hostFingerprint', 'privateKeyPath',
  'password', 'privateKey', 'passphrase']);
const tlsStrings = new Set(['caPath', 'certPath', 'keyPath']);

function validShape(config: ConnectionConfig): boolean {
  if (!isConnection(config) || /[@/?#\\]/.test(config.host) || /[@/?#\\]/.test(config.ssh.host)) return false;
  if (config.note!==undefined && !connectionNote(config.note))return false;
  if (config.sshAuthMethod !== undefined && !['password', 'privateKey'].includes(config.sshAuthMethod)) return false;
  const keep = config.savedSecrets;
  if (keep !== undefined && (!Array.isArray(keep) || keep.length>fields.size+24 || !keep.every(knownSecret) ||
      new Set(keep).size !== keep.length)) return false;
  const ssh = config.ssh;
  if (ssh.share !== undefined && typeof ssh.share !== 'boolean') return false;
  if (ssh.shareId !== undefined && (typeof ssh.shareId!=='string' || !validUuid(ssh.shareId))) return false;
  if (ssh.sharedFrom && !ssh.shareId) return false;
  if (ssh.sharedFrom !== undefined && (typeof ssh.sharedFrom !== 'string' || !ssh.sharedFrom ||
      ssh.sharedFrom === config.id || ssh.share || ssh.password || ssh.passphrase || ssh.privateKey ||
      ssh.privateKeyPath || keep?.some(key => key.startsWith('ssh.')))) return false;
  if ((ssh.share || ssh.sharedFrom) && (!ssh.enabled || !ssh.host.trim() || !ssh.username.trim() ||
      ssh.port < 1 || ssh.port > 65535 || !/^SHA256:[\w+/]{43}$/.test(ssh.hostFingerprint || ''))) return false;
  // Drop neither unknown fields nor embedded objects silently. E.g. a private key must not
  // be smuggled into list()/export() under ssl, a username or an extra driver field.
  return Object.entries(config).every(([key, value]) => {
    if (rootStrings.has(key)) return value === undefined || typeof value === 'string';
    switch (key) {
      case 'sshForward': return !forwardIssue(config);
      case 'route': return validRoute(config.route);
      case 'tags': case 'savedSecrets': case 'productionDatabases': return true;
      case 'driverOptions': case 'driverSecrets':
        return value===undefined || (!!config.connectorId && !!config.connectorSource && validDriverMap(value,key==='driverSecrets'));
      case 'deferCatalog': case 'readOnly': return value === undefined || typeof value === 'boolean';
      case 'port': case 'redisDb': case 'connectionTimeoutMs':
        return value === undefined || Number.isFinite(value);
      case 'ssh':
        return Object.entries(config.ssh).every(([name, item]) =>
          name === 'enabled' || name === 'port' || name === 'share' || name === 'sharedFrom' || name === 'shareId' ||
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
  const { password, uri, apiKey, sshPrivateKey, sshPassphrase, ssh, savedSecrets = [], driverSecrets, ...metadata } = input;
  const { password: jumpPassword, privateKey, passphrase, ...jump } = ssh;
  const values: Fields = {
    password, uri, apiKey, sshPrivateKey, sshPassphrase,
    'ssh.password': jumpPassword, 'ssh.privateKey': privateKey, 'ssh.passphrase': passphrase,
  };
  for(const [k,v] of Object.entries(driverSecrets??{})) values[driverSecret(k)]=v;
  const config: ConnectionConfig = { ...metadata, ssh: jump, ssl: { ...metadata.ssl } };
  if(config.route)config.route=structuredClone(config.route);
  if(config.sshForward)config.sshForward=structuredClone(config.sshForward);
  if(metadata.driverOptions)config.driverOptions={...metadata.driverOptions};
  return { config, values, savedSecrets };
}

export function isStoredConnection(record: StoredConnection): boolean {
  if (!record || !validShape(record.config) || !record.credentials ||
    typeof record.credentials !== 'object' || Array.isArray(record.credentials) ||
    Object.keys(record).some(k => k !== 'config' && k !== 'credentials')) return false;
  const { values } = split(record.config);
  if((record.config.route||record.config.sshForward) && record.config.type==='mongodb' && record.credentials.uri)return false;
  if (Boolean(record.config.ssh.shareId)!==Boolean(record.config.ssh.share || record.config.ssh.sharedFrom)) return false;
  return record.config.savedSecrets === undefined && record.config.driverSecrets===undefined &&
    Object.values(values).every(v => v === undefined) &&
    Object.keys(record.credentials).filter(isDriverSecret).length<=24 &&
    Object.entries(record.credentials).every(([name, ciphertext]) =>
      knownSecret(name) && !(record.config.ssh.sharedFrom && name.startsWith('ssh.')) &&
      (!isDriverSecret(name) || (!!record.config.connectorId && !!record.config.connectorSource &&
        !Object.hasOwn(record.config.driverOptions??{},name.slice(7)))) &&
      typeof ciphertext === 'string' && /^enc:safe:[a-zA-Z0-9+/]+={0,2}$/.test(ciphertext));
}

export function viewConnection({ config, credentials }: StoredConnection): ConnectionConfig {
  const savedSecrets = [...CONNECTION_SECRETS.filter(key => credentials[key]),...Object.keys(credentials).filter(isDriverSecret)];
  return structuredClone(savedSecrets.length ? { ...config, savedSecrets } : config);
}

/** Enforce the same target binding on transient tests and on persisted edits. */
function prepare(input: ConnectionConfig, prior?: StoredConnection) {
  assertLocalSource(input);
  if (!validShape(input)) throw new Error('连接字段无效，请核对主机、凭据及连接参数。');
  const { config, values, savedSecrets } = split(input);
  if(config.route && input.type==='mongodb' && (values.uri || savedSecrets.includes('uri')))
    throw Error('网络路由不能使用 MongoDB URI，请填写主机、端口和登录信息。');
  if (config.ssh.sharedFrom) delete config.ssh.privateKeyPath;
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

export function sealConnection(crypto: CryptoStore, input: ConnectionConfig, prior?: StoredConnection, fields?:DriverField[]): StoredConnection {
  const { config, values, keep } = prepare(input, prior);
  requireDriverValues(fields,input);
  const jump=config.ssh;
  if (jump.share) {
    const old=prior?.config.ssh;
    const same=old?.share && sameRoute(prior?.config.route,config.route) && prior?.config.env===config.env && old.host===jump.host &&
      old.port===jump.port && old.username===jump.username && old.authMethod===jump.authMethod &&
      old.hostFingerprint===jump.hostFingerprint;
    jump.shareId=same ? old.shareId : uuid();
  } else if(!jump.sharedFrom) delete jump.shareId;
  const credentials: Fields = {};
  const keys=new Set<ConnectionSecret>([...CONNECTION_SECRETS,...keep,...Object.keys(values).filter(isDriverSecret)]);
  for (const key of keys) {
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
  for(const name of Object.keys(values).filter(isDriverSecret)) {
    (config.driverSecrets??={})[name.slice(7)]=values[name]!;
    delete values[name];
  }
  const { 'ssh.password': password, 'ssh.privateKey': privateKey, 'ssh.passphrase': passphrase, ...main } = values;
  return { ...config, ...main, ssh: { ...config.ssh, password, privateKey, passphrase } };
}

export function jumpOwner(input: ConnectionConfig, records: StoredConnection[]) {
  const target = input.ssh;
  if (!target.sharedFrom) return;
  const owner = records.find(c => c.config.id === target.sharedFrom);
  const source = owner?.config.ssh;
  if (!owner || !source?.enabled || !source.share || source.sharedFrom || owner.config.id === input.id ||
      !source.shareId || target.shareId!==source.shareId ||
      !sameRoute(input.route,owner.config.route) ||
      input.env !== owner.config.env || target.host !== source.host || target.port !== source.port ||
      target.username !== source.username || target.authMethod !== source.authMethod ||
      target.hostFingerprint !== source.hostFingerprint) {
    throw new Error('共享跳板机已变更、停用或不在同一环境，请重新选择并核对指纹。');
  }
  return owner;
}

/** Decrypt only the selected jump credentials, never the owner's database password or TLS settings. */
export function resolveJump(crypto: CryptoStore, opened: ConnectionConfig, owner: StoredConnection) {
  const source = viewConnection(owner);
  const secrets = source.savedSecrets?.filter(name => source.ssh.authMethod === 'password'
    ? name === 'ssh.password' : name === 'ssh.privateKey' || name === 'ssh.passphrase');
  const {privateKeyPath, privateKey, passphrase, password} =
    openConnection(crypto, {...source, savedSecrets:secrets}, owner).ssh;
  return {...opened, ssh:{...opened.ssh, privateKeyPath, privateKey, passphrase, password}};
}

export function removeCredentials(record: StoredConnection): StoredConnection {
  const config = structuredClone(record.config);
  if (config.ssh.share) {
    delete config.ssh.share;
    delete config.ssh.shareId;
  }
  delete config.ssh.privateKeyPath;
  delete config.sshPrivateKeyPath;
  delete config.ssl.keyPath;
  delete config.ssl.certPath;
  config.updatedAt = new Date().toISOString();
  return { config, credentials: {} };
}
