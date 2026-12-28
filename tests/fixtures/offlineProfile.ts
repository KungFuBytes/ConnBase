import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AgentStore } from '../../src/main/agent/agentStore';
import { CryptoStore } from '../../src/main/security/cryptoStore';
import { AppStore } from '../../src/main/storage/appStore';
import type { AgentConfig } from '../../src/shared/types/agent';
import type { ConnectionConfig } from '../../src/shared/types/connection';

// Use the desktop writers so verification exercises the current disk format.
export function createOfflineProfile(
  directory: string,
  config: Partial<Pick<AgentConfig, 'activeProfileId' | 'permissionMode' | 'profiles'>> = {},
  connections: ConnectionConfig[] = [],
) {
  for (const file of ['nexusdb-agent.json', 'nexusdb-store.json', '.nexus-master.key']) {
    if (existsSync(join(directory, file))) throw new Error('验收需要全新的临时目录。');
  }
  // Use the real OS user keychain without persisting test secrets or using command-line arguments.
  const child = spawnSync(require('electron') as string, ['--user-data-dir=' + directory, __filename, '--init-offline-profile'], {
    timeout: 30000, windowsHide: true, encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, CONNBASE_QA_PROFILE: JSON.stringify({ directory, config, connections }) },
  });
  if (child.status !== 0 || !existsSync(join(directory, 'nexusdb-agent.json'))) {
    throw new Error('无法用本机系统安全存储初始化临时配置。');
  }
}

if (process.versions.electron && process.argv.includes('--init-offline-profile')) {
  const { app, safeStorage } = require('electron') as typeof import('electron');
  const input = process.env.CONNBASE_QA_PROFILE;
  delete process.env.CONNBASE_QA_PROFILE;
  void app.whenReady().then(() => {
    const { directory, config, connections } = JSON.parse(input!);
    if (app.getPath('userData') !== directory || existsSync(join(directory, 'nexusdb-store.json')) ||
        existsSync(join(directory, 'nexusdb-agent.json'))) throw new Error('Expected an empty profile');
    const crypto = new CryptoStore(safeStorage);
    const store = new AppStore(directory, crypto);
    const agent = new AgentStore(directory, crypto);
    const { profiles, ...patch } = config;
    for (const profile of profiles ?? []) agent.saveProfile(profile);
    agent.saveConfig({ ...patch, offlineMode: true });
    for (const connection of connections) store.saveConnection(connection);
    app.quit();
  }).catch(() => app.exit(1));
}
