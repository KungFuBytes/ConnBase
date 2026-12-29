// Run after pnpm build. CONNBASE_TEST_EXE optionally points to a packaged desktop.
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const output = join(root, 'release', 'qa');
const packaged = process.env.CONNBASE_TEST_EXE;
const executablePath = packaged ? resolve(packaged) : createRequire(import.meta.url)('electron');
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key)) delete env[key];
}

const profile = await mkdtemp(join(tmpdir(), 'connbase-security-'));
const master = randomUUID();
const password = randomUUID();
const modelKey = randomUUID();
const modelAddress = 'https://offline.invalid/v1';
const bridgeFile = join(profile, 'bridge.json');
let bridgePort;
const name = '离线凭据验收';
const host = 'security-test.invalid';
const errors = [];
let desktop, page, dialog;
const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
const click = (name, scope) => button(name, scope).click();
const field = name => dialog.getByLabel(name, { exact: true });
const edit = () => button('编辑连接 ' + name, page.locator('.cb-saved'));
const list = () => page.evaluate(() => window.nexusApi.connections.list());
const status = () => page.evaluate(() => window.nexusApi.security.status());

async function start() {
  desktop = await _electron.launch({
    executablePath, env, cwd: root, timeout: 35000,
    args: ['--user-data-dir=' + profile, '--disable-background-networking', ...(packaged ? [] : [root])],
  });
  assert.equal(resolve(await desktop.evaluate(({ app }) => app.getPath('userData'))), resolve(profile));
  await desktop.evaluate(() => { globalThis.fetch = async () => { throw Error('Offline check'); }; });
  page = await desktop.firstWindow({ timeout: 20000 });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.name));
  await page.context().setOffline(true);
  await page.setViewportSize({ width: 1024, height: 660 });
  dialog = page.getByRole('dialog');
}

async function shot(suffix) {
  await page.mouse.move(1, 1);
  await page.screenshot({ path: join(output, 'security-' + suffix + '.png'), animations: 'disabled', scale: 'css' });
  if (await dialog.isVisible()) {
    assert.ok(await dialog.locator('.cbui-dialog-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
}

async function close(action) {
  await click(action, dialog);
  await dialog.waitFor({ state: 'hidden' });
}

async function checkDisk() {
  const serialized = await readFile(join(profile, 'nexusdb-store.json'), 'utf8');
  const agent = await readFile(join(profile, 'nexusdb-agent.json'), 'utf8');
  assert.equal(JSON.parse(agent).version, 3);
  assert.ok(!agent.includes(modelKey) && !agent.includes(modelAddress));
  await assert.rejects(readFile(join(profile, '.nexus-master.key')), {code:'ENOENT'});
  for (const text of [password, master, host, name, 'offline_user']) {
    assert.ok(!serialized.includes(text), '本地工作台文件不应包含明文连接信息或密码');
  }
}

function checkView(connection, hasPassword) {
  assert.ok(!JSON.stringify(connection).includes(password), '连接响应不应包含明文密码');
  assert.ok(!connection.password);
  assert.equal(!!connection.savedSecrets?.includes('password'), hasPassword);
  assert.equal(connection.name, name);
  assert.equal(connection.host, host);
  assert.equal(connection.username, 'offline_user');
  assert.deepEqual(connection.tags, ['本机']);
}

async function checkLocked() {
  await page.getByRole('heading', { name: '工作台已锁定', exact: true }).waitFor();
  assert.ok((await status()).locked);
  await assert.rejects(readFile(bridgeFile), {code:'ENOENT'});
  if (bridgePort) {
    await assert.rejects(fetch('http://127.0.0.1:' + bridgePort + '/api/v1/health', {signal:AbortSignal.timeout(3000)}));
  }
  await page.keyboard.press('Control+k');
  assert.equal(await page.locator('.cb-navigation, .cb-saved').count(), 0);
  assert.equal(await dialog.count(), 0);
  assert.ok(!(await page.locator('body').textContent()).includes(name));
  assert.ok(await page.evaluate(async () => {
    if (typeof window.nexusApi.connections.list !== 'function') return false;
    try { await window.nexusApi.connections.list(); return false; }
    catch { return true; }
  }), '锁定后必须拒绝读取连接列表');
}

async function checkRestoredServices() {
  const result = await page.evaluate(async () => {
    const { profiles } = await window.nexusApi.agent.getConfig();
    const model = profiles.find(profile => profile.id === 'offline');
    const bridge = await window.nexusApi.mcp.getStatus();
    return { safe: !!model.savedApiKey && !model.apiKey, port: bridge.port, running: bridge.running };
  });
  assert.ok(result.safe && result.running);
  bridgePort = result.port;
  assert.equal(JSON.parse(await readFile(bridgeFile, 'utf8')).port, bridgePort);
  const response = await fetch('http://127.0.0.1:' + bridgePort + '/api/v1/health', {signal:AbortSignal.timeout(3000)});
  assert.ok(response.ok);
}

async function unlock() {
  const input = page.getByLabel('主密码 *', { exact: true });
  await input.fill(master);
  await input.press('Enter');
  await edit().waitFor();
  assert.equal((await status()).locked, false);
  await checkRestoredServices();
  checkView((await list()).connections[0], true);
}

try {
  await mkdir(output, { recursive: true });
  await offlineProfile.createOfflineProfile(profile);
  await start();
  await page.getByText('连接工作台', { exact: true }).waitFor();
  await desktop.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, join(root, 'examples', 'optional', 'mysql.cbp'));
  await click('导入连接器');
  await dialog.getByText('drivers.mysql', { exact: true }).waitFor();
  await dialog.getByRole('checkbox').check();
  await close('确认安装');
  await page.locator('[data-plugin="drivers.mysql"]').waitFor();
  await click('工作台', page.locator('.cb-navigation'));

  // Exercise the real save IPC without connecting to a database.
  const saved = await page.evaluate(({ id, name, host, password }) => {
    const now = new Date().toISOString();
    return window.nexusApi.connections.save({
      id, name, host, password, connectorId: 'drivers.mysql', connectorSource: 'local', type: 'mysql',
      env: 'local', port: 3306, username: 'offline_user', database: 'offline_qa', readOnly: true, tags: ['本机'],
      ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
      ssl: { enabled: false, rejectUnauthorized: true }, createdAt: now, updatedAt: now,
    }, '离线验证');
  }, { id: randomUUID(), name, host, password });
  checkView(saved, true);
  const safe = await page.evaluate(async ({apiKey,baseUrl}) => {
    const {agent,mcp} = window.nexusApi;
    const edited = await agent.saveProfile({id:'offline',name:'offline',kind:'openai-compatible',
      baseUrl,apiKey,model:'sample'});
    await mcp.updateConfig({enabled:true,port:0});
    return !JSON.stringify(edited).includes(apiKey);
  }, {apiKey:modelKey,baseUrl:modelAddress});
  assert.ok(safe);
  await checkRestoredServices();
  checkView((await list()).connections[0], true);
  await checkDisk();
  await page.reload();
  await edit().click();
  assert.ok(!(await field('密码').inputValue()), '编辑连接不能回显保存的密码');
  assert.equal(await field('密码').getAttribute('placeholder'), '已保存，输入可替换');
  assert.equal(await button('显示密码', dialog).count(), 0);
  await click('清除已保存的密码', dialog);
  await click('恢复已保存的密码', dialog);
  await close('仅保存');
  checkView((await list()).connections[0], true);

  await click('安全与隐私');
  await field('应用锁').check();
  await field('自动锁定').selectOption('5');
  await shot('settings');
  await field('新主密码 *').fill(master);
  await field('确认主密码 *').fill(randomUUID());
  await click('保存', dialog);
  await dialog.getByText('两次输入的主密码不一致。', { exact: true }).waitFor();
  assert.equal((await status()).enabled, false);
  await field('确认主密码 *').fill(master);
  await close('保存');
  assert.equal((await status()).enabled, true);
  assert.equal((await status()).idleMinutes, 5);
  await checkDisk();

  await click('安全与隐私');
  await page.emulateMedia({ colorScheme: 'dark' });
  await click('立即锁定', dialog);
  await checkLocked();
  await shot('locked');
  await page.getByLabel('主密码 *', { exact: true }).fill(randomUUID());
  await click('解锁');
  await page.getByRole('alert').filter({ hasText: /主密码/ }).waitFor();
  await checkLocked();
  await unlock();

  await desktop.close();
  desktop = undefined;
  await start();
  await checkLocked();
  await unlock();
  assert.equal((await status()).idleMinutes, 5);

  await click('安全与隐私');
  await click('清除连接凭据', dialog);
  await button('确认清除', dialog).waitFor();
  await shot('clear');
  await click('取消', dialog);
  checkView((await list()).connections[0], true);
  await click('清除连接凭据', dialog);
  await click('确认清除', dialog);
  await dialog.getByText('请输入当前主密码。', { exact: true }).waitFor();
  checkView((await list()).connections[0], true);
  await field('当前主密码 *').fill(master);
  await Promise.all([page.waitForEvent('domcontentloaded'), click('确认清除', dialog)]);
  await edit().waitFor();
  await checkRestoredServices();
  const after = await list();
  assert.equal(after.connections.length, 1);
  const [connection] = after.connections;
  checkView(connection, false);
  assert.equal(connection.id, saved.id);
  assert.equal(connection.groupId, saved.groupId);
  assert.ok(after.groups.some(g => g.id === saved.groupId && g.name === '离线验证'));
  assert.equal((await status()).enabled, true);
  await checkDisk();
  await edit().click();
  await field('密码').waitFor();
  assert.equal(await button('清除已保存的密码', dialog).count(), 0);
  await close('取消');
  assert.deepEqual(errors, []);
  console.log('Security UI passed: model key protection, bridge shutoff and restart, credential redaction, app lock, IPC denial, restart, clear and retention.');
} finally {
  try { await desktop?.close(); }
  finally { await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); }
}
