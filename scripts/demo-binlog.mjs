// Run the actual desktop app against an isolated, loopback-only MySQL protocol fixture.
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import electron from 'electron';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startBinlogServer } from '../tests/fixtures/mysql-binlog.cjs';
import { binlogArchive } from './binlog-packages.mjs';

const { createOfflineProfile } = offlineProfile;
if (!existsSync('dist-electron/main.cjs') || !existsSync('dist/index.html')) {
  console.error('请先执行 pnpm build 构建桌面端。');
  process.exit(1);
}

// Validate actual packages first. A demo should still start with no plugins installed.
function checkPackage(name, id, kind) {
  const archive = binlogArchive(name);
  const cli = path.resolve('dist-sdk/cli.cjs');
  if (!existsSync(cli) || !existsSync(archive)) throw new Error('缺少 SDK 或独立插件包，请准备 '+archive);
  const result = execFileSync(process.execPath,[cli,'check',archive],{encoding:'utf8',windowsHide:true});
  const item = JSON.parse(result);
  if (item.id !== id || item.profile !== kind) throw new Error('演示插件不匹配 '+archive);
  return {...item,archive};
}
const connector = checkPackage('mysql','drivers.mysql','connector');
const analyzer = checkPackage('binlog','tools.binlog','mysql-binlog');
const fixture = await startBinlogServer();
try {
  const profile = mkdtempSync(path.join(tmpdir(), 'connbase-demo-'));
  const now = new Date().toISOString();
  createOfflineProfile(profile, {}, [{
      id: 'orders-fixture', name: '订单示例库（模拟）', type: 'mysql', connectorId:connector.id, connectorSource:'local', env: 'local', groupId: 'grp-local',
      host: '127.0.0.1', port: fixture.port, username: 'demo', database: 'shop', readOnly: true,
      ssh: { enabled: false, host:'', port:22, username:'', authMethod:'password' }, ssl: { enabled: false, rejectUnauthorized: true },
      createdAt: now, updatedAt: now,
    }]);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(CONNBASE_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NEXUS_|DEEPSEEK_)/i.test(key)) delete env[key];
  }
  console.log('此演示只提供模拟 MySQL 事件，请勿输入真实凭据。独立临时配置目录为', profile);
  console.log('请在扩展中心分别导入下列插件，再打开订单示例库并运行 Binlog 工具。');
  for (const item of [connector,analyzer]) console.log(item.id, 'v'+item.version, item.archive);
  const child = spawn(electron, ['--user-data-dir=' + profile, '.'], { env, stdio: 'inherit' });
  const [exitCode] = await once(child, 'exit');
  process.exitCode = exitCode ?? 1;
} finally {
  await fixture.close();
}
