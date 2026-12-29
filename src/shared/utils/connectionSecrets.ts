import type { ConnectionConfig, ConnectionSecret } from '../types/connection';
import {sameRoute} from '../types/network';

function changes(previous: ConnectionConfig, draft: ConnectionConfig) {
  const a = previous.ssh;
  const b = draft.ssh;
  const first = previous.ssl;
  const next = draft.ssl;
  const driver = previous.type !== draft.type || previous.connectorId !== draft.connectorId ||
    previous.connectorSource !== draft.connectorSource;
  const routeChanged=!sameRoute(previous.route,draft.route);
  const jump = routeChanged || a.enabled !== b.enabled || a.host !== b.host || a.port !== b.port ||
    a.username !== b.username || a.hostFingerprint !== b.hostFingerprint || a.sharedFrom !== b.sharedFrom;
  const tunnel = a.enabled || b.enabled;
  const uri = !!draft.uri || (previous.savedSecrets?.includes('uri') && !draft.savedSecrets?.includes('uri'));
  const tls = first.enabled && (!next.enabled || (first.rejectUnauthorized && !next.rejectUnauthorized) ||
    (first.caPath ?? '') !== (next.caPath ?? ''));
  const options=new Set([...Object.keys(previous.driverOptions??{}),...Object.keys(draft.driverOptions??{})]);
  const changedOptions=Array.from(options).some(k=>previous.driverOptions?.[k]!==draft.driverOptions?.[k]);
  const target = routeChanged || driver || changedOptions || (previous.filePath??'')!==(draft.filePath??'') ||
    (tunnel && jump) || tls || uri || previous.host !== draft.host ||
    previous.port !== draft.port || (previous.username ?? '') !== (draft.username ?? '') ||
    (previous.authSource ?? '') !== (draft.authSource ?? '');
  return { target, jump: driver || jump };
}

/** Shared by the form and the authoritative save/test paths. No secret values are required. */
export function blockedSecrets(previous: ConnectionConfig, draft: ConnectionConfig): ConnectionSecret[] {
  const { target, jump } = changes(previous, draft);
  const tunnelKey = (previous.ssh.privateKeyPath ?? '') !== (draft.ssh.privateKeyPath ?? '') ||
    !!draft.ssh.privateKey || (previous.savedSecrets?.includes('ssh.privateKey') &&
      !draft.savedSecrets?.includes('ssh.privateKey'));
  const key = (previous.sshPrivateKeyPath ?? '') !== (draft.sshPrivateKeyPath ?? '') ||
    !!draft.sshPrivateKey || (previous.savedSecrets?.includes('sshPrivateKey') &&
      !draft.savedSecrets?.includes('sshPrivateKey'));
  const method = (previous.sshAuthMethod ?? 'password') !== (draft.sshAuthMethod ?? 'password');
  return (previous.savedSecrets ?? []).filter(field => {
    if (field.startsWith('ssh.')) {
      return jump || previous.ssh.authMethod !== draft.ssh.authMethod ||
        (field !== 'ssh.password' && tunnelKey);
    }
    return target || method || ((field === 'sshPassphrase' || field === 'sshPrivateKey') && key);
  });
}

/** A path would let the driver reuse a private key even if all secret fields were cleared. */
type KeyFile = 'ssh.privateKeyPath' | 'sshPrivateKeyPath' | 'ssl.keyPath' | 'ssl.certPath';

export function retainedKeyFiles(previous: ConnectionConfig, draft: ConnectionConfig): KeyFile[] {
  const { target, jump } = changes(previous, draft);
  const same = (oldPath?: string, path?: string) => !!oldPath && path === oldPath;
  const files: KeyFile[] = [];
  if (jump && draft.ssh.enabled && same(previous.ssh.privateKeyPath, draft.ssh.privateKeyPath)) files.push('ssh.privateKeyPath');
  if (target && same(previous.sshPrivateKeyPath, draft.sshPrivateKeyPath)) files.push('sshPrivateKeyPath');
  if (target && draft.ssl.enabled) {
    if (same(previous.ssl.keyPath, draft.ssl.keyPath)) files.push('ssl.keyPath');
    if (same(previous.ssl.certPath, draft.ssl.certPath)) files.push('ssl.certPath');
  }
  return files;
}
