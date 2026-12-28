// Run after pnpm build. The test uses a disposable trust key, a simulated release service
// and a separate Electron profile. It never executes an installer or writes into dist.
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash, sign } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';

const trust = JSON.parse(await readFile('src/main/updates/trust.json', 'utf8'));
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const publicBuild = trust.edition === 'public';
const testVersion = '100.0.0';
const filename = (publicBuild ? 'ConnBase-' : 'ConnBase-Market-') + 'Setup-' + testVersion + '-x64.exe';
const asset = 'ConnBase-win32-x64-setup.update.json';
const body = 'ConnBase test data only';
const payload = Buffer.from(JSON.stringify({
  version: testVersion, channel: 'stable', platform: 'win32', arch: 'x64', variant: 'setup',
  policy: 'recommended', notes: '修复了测试环境的连接问题。\n' + '升级说明'.repeat(120),
  size: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex'),
  urls: [trust.github + 'v' + testVersion + '/' + filename],
}));
const signed = { payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') };
await mkdir('dist-fixtures', { recursive: true });
const dir = await mkdtemp(resolve('dist-fixtures', 'update-'));
const profile = join(dir, 'profile');
let desktop;
try {
  await cp('dist', join(dir, 'dist'), { recursive: true });
  await cp('dist-electron', join(dir, 'dist-electron'), { recursive: true, filter: name => !name.endsWith('.map') });
  const entry = join(dir, 'dist-electron', 'main.cjs');
  const compiled = await readFile(entry, 'utf8');
  assert.ok(compiled.includes(trust.publicKey), '请先重新构建桌面端');
  await writeFile(entry, compiled.replaceAll(trust.publicKey, key));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'connbase-update-test', version, main: 'dist-electron/main.cjs' }));
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(CONNBASE_|NEXUS_|PORTABLE_EXECUTABLE_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/.test(name)) delete env[name];
  desktop = await _electron.launch({ args: [dir, '--user-data-dir=' + profile], env, timeout: 90000 });
  const page = await desktop.firstWindow({ timeout: 90000 });
  page.setDefaultTimeout(35000);
  await desktop.evaluate(({ BrowserWindow }, fixture) => {
    BrowserWindow.getAllWindows()[0].setSize(1024, 660);
    let offline = true;
    globalThis.fetch = async input => {
      const url = String(input);
      if (url.includes('/releases?') || url.includes('/releases/latest?')) {
        if (offline) {
          if (url.includes('gitee.com') || url.includes('/latest?')) offline = false;
          throw new Error('offline');
        }
        return Response.json(fixture.publicBuild
          ? [{tag_name:'v' + fixture.testVersion, assets:[{name:fixture.asset}]}]
          : { code:10000, data:fixture.signed });
      }
      if (url.endsWith(fixture.asset)) return Response.json(fixture.signed);
      if (url.endsWith(fixture.filename)) return new Response(fixture.body);
      throw new Error('Unhandled test request');
    };
  }, { publicBuild, asset, testVersion, filename, signed, body });
  const button = name => page.getByRole('button', { name, exact: true });
  await button('关于 ConnBase 与检查更新').click();
  const panel = page.getByRole('dialog', { name: '关于 ConnBase' });
  await panel.waitFor();
  assert.ok((await panel.innerText()).includes(version));
  await panel.getByLabel('更新渠道').selectOption('stable');
  await button('检查更新').click();
  await panel.getByRole('alert').waitFor();
  await button('检查更新').click();
  await panel.getByText(/建议更新/).waitFor();
  await button('下载更新').click();
  await button('打开文件夹').waitFor();
  assert.equal(await page.evaluate(() => window.nexusApi.updates.state().then(s => s.phase)), 'ready');
  assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  assert.equal((await readFile(join(profile, 'updates', JSON.parse(Buffer.from(signed.payload, 'base64')).sha256, filename), 'utf8')), body);
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
  await page.keyboard.press('Control+k');
  await page.keyboard.type('about');
  await page.keyboard.press('Enter');
  await panel.waitFor();
  assert.equal(await panel.getByLabel('更新渠道').inputValue(), 'stable');
  console.log('PASS Electron 更新面板、断网重试、版本验证、下载、窄窗口、Esc 和快速跳转');
} finally {
  if (desktop) await desktop.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}
