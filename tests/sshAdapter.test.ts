import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatPosixPermissions } from '../plugins/connectors/ssh/adapter';
import { testCrypto } from './fixtures/testCrypto';
import { AppStore } from '../src/main/storage/appStore';

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SSH / SFTP helpers & encrypted credential storage', () => {
  it('formats POSIX file permissions into symbolic and octal strings', () => {
    expect(formatPosixPermissions(0o100644)).toEqual({ symbolic: 'rw-r--r--', octal: '644' });
    expect(formatPosixPermissions(0o040755)).toEqual({ symbolic: 'rwxr-xr-x', octal: '755' });
    expect(formatPosixPermissions(0o100600)).toEqual({ symbolic: 'rw-------', octal: '600' });
    expect(formatPosixPermissions(0o100777)).toEqual({ symbolic: 'rwxrwxrwx', octal: '777' });
  });

  it('encrypts standalone SSH private key and passphrase on disk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusdb-ssh-'));
    tmpDirs.push(dir);
    const store = new AppStore(dir, testCrypto(dir));

    const saved = store.saveConnection({
      id: 'ssh-prod-1',
      name: 'Prod App Server',
      type: 'ssh',
      env: 'prod',
      host: 'ssh.example.invalid',
      port: 22,
      username: 'demo',
      sshAuthMethod: 'privateKey',
      sshPrivateKey: 'TEST-ONLY\nSECRETKEYDATA\nTEST-ONLY',
      sshPassphrase: 'fixture-passphrase',
      sftpHomePath: '/opt/services',
      ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
      ssl: { enabled: false, rejectUnauthorized: true },
      createdAt: '',
      updatedAt: '',
    });

    const rawDisk = fs.readFileSync(path.join(dir, 'nexusdb-store.json'), 'utf8');
    expect(rawDisk).not.toContain('SECRETKEYDATA');
    expect(rawDisk).not.toContain('fixture-passphrase');

    const reopened = new AppStore(dir, testCrypto(dir));
    const metadata = reopened.getConnectionById(saved.id)!;
    expect(metadata).toEqual(saved);
    expect(metadata.sshPrivateKey).toBeUndefined();
    expect(metadata.sshPassphrase).toBeUndefined();
    const reloaded = reopened.resolveConnection(metadata);
    expect(reloaded?.sshPrivateKey).toContain('SECRETKEYDATA');
    expect(reloaded?.sshPassphrase).toBe('fixture-passphrase');
    expect(reloaded?.sftpHomePath).toBe('/opt/services');
  });
});
