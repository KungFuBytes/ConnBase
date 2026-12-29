import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { ConnectionConfig, DriverLogin, SSHConfig } from '../../shared/types/connection';
import type { DriverProfile } from '../../shared/types/localTools';
import { requireDriverValues } from '../../shared/utils/driverFields';

/** Check after credential resolution, before any network access or driver load. Never echo the path. */
export async function verifyDriverFiles(config:ConnectionConfig,profile:DriverProfile) {
  for(const field of profile.fields??[]) {
    if(field.type!=='file')continue;
    const path=config.driverSecrets?.[field.key];
    if(path===undefined)continue;
    try {
      if(!isAbsolute(path) || (process.platform==='win32' && !/^[a-zA-Z]:[\\/]/.test(path)) ||
        !(await stat(path)).isFile())throw Error();
      await access(path,constants.R_OK);
    } catch {
      throw Object.assign(Error('连接器所需的本机文件不可用。'),{code:'DRIVER_FILE'});
    }
  }
}

/** Authorization, cancellation and live session metadata must never retain the login object. */
export function sessionConfig(config: ConnectionConfig): ConnectionConfig {
  const { id, connectorId, connectorSource, name, type, env, host, port, readOnly, createdAt, updatedAt } = config;
  return {
    id, connectorId, connectorSource, name, type, env, host, port, readOnly, createdAt, updatedAt,
    productionDatabases:config.productionDatabases?.slice(),
    database:config.database,
    ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
    ssl: { enabled: config.ssl.enabled, rejectUnauthorized: config.ssl.rejectUnauthorized },
  };
}

/** Only the jump provider receives jump credentials. Select exactly one authentication method. */
export function jumpConfig(ssh: SSHConfig): SSHConfig {
  const { enabled, host, port, username, authMethod, hostFingerprint } = ssh;
  const jump: SSHConfig = { enabled, host, port, username, authMethod, hostFingerprint };
  if (authMethod === 'privateKey') {
    if (ssh.privateKey?.trim()) jump.privateKey = ssh.privateKey;
    else jump.privateKeyPath = ssh.privateKeyPath;
    jump.passphrase = ssh.passphrase;
  } else {
    jump.password = ssh.password;
  }
  return jump;
}

/** Project the fields for the authorized connector profile, never the entire stored record. */
export function driverConfig(config: ConnectionConfig, profile: DriverProfile, viaTunnel: boolean, allowMissing=false): DriverLogin {
  requireDriverValues(profile.fields,{driverOptions:config.driverOptions,driverSecrets:config.driverSecrets},allowMissing);
  const out = sessionConfig(config);
  if(config.driverOptions)out.driverOptions={...config.driverOptions};
  if(config.driverSecrets)out.driverSecrets={...config.driverSecrets};
  delete out.productionDatabases;
  delete out.database;
  out.connectionTimeoutMs = config.connectionTimeoutMs;
  if (profile.transport === 'file') {
    out.filePath = config.filePath;
    return out;
  }
  if (profile.kind === 'ssh') {
    out.sftpHomePath = config.sftpHomePath;
    out.username = config.username;
    out.sshAuthMethod = config.sshAuthMethod;
    if (config.sshAuthMethod === 'privateKey') {
      if (config.sshPrivateKey?.trim()) out.sshPrivateKey = config.sshPrivateKey;
      else out.sshPrivateKeyPath = config.sshPrivateKeyPath;
      out.sshPassphrase = config.sshPassphrase;
    } else {
      out.password = config.password;
    }
    return out;
  }
  if (config.ssl.enabled) {
    const { enabled, rejectUnauthorized, caPath, certPath, keyPath } = config.ssl;
    out.ssl = { enabled, rejectUnauthorized, caPath, certPath, keyPath };
  }
  if (profile.kind === 'sql' || profile.kind === 'mongodb') out.database = config.database;
  if (profile.kind === 'mongodb') {
    if (!viaTunnel && config.uri?.trim()) {
      out.uri = config.uri;
      return out;
    }
    out.authSource = config.authSource;
  }
  if (profile.kind === 'elasticsearch' && config.apiKey?.trim()) {
    out.apiKey = config.apiKey;
    return out;
  }
  if (profile.kind === 'redis') {
    out.redisDb = config.redisDb;
    out.keySeparator = config.keySeparator;
  }
  out.username = config.username;
  out.password = config.password;
  return out;
}
