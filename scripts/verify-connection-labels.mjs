// Run after pnpm build. CONNBASE_TEST_EXE optionally points to a packaged desktop.
import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
const profile = await mkdtemp(join(tmpdir(), 'connbase-labels-'));
const errors = [];
let desktop, page, dialog, group, tag;
const click = (name, scope = page) => scope.getByRole('button', { name, exact: true }).click();
const list = () => page.evaluate(() => window.nexusApi.connections.list());
const option = name => dialog.getByRole('option', { name, exact: true });

async function start() {
  desktop = await _electron.launch({
    executablePath, env, cwd: root, timeout: 35000,
    args: ['--user-data-dir=' + profile, '--disable-background-networking', ...(packaged ? [] : [root])],
  });
  assert.equal(resolve(await desktop.evaluate(({ app }) => app.getPath('userData'))), resolve(profile));
  await desktop.evaluate(() => { globalThis.fetch = async () => { throw Error('Offline check'); }; });
  page = await desktop.firstWindow({ timeout: 20000 });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.context().setOffline(true);
  await page.getByText('连接工作台', { exact: true }).waitFor();
  dialog = page.getByRole('dialog');
  group = dialog.getByRole('combobox', { name: '所属分组', exact: true });
  tag = dialog.getByRole('combobox', { name: '标签', exact: true });
}

async function create(name) {
  await page.locator('.cb-engines [data-connector="drivers.mysql"]').click();
  await dialog.getByLabel('连接名称', { exact: true }).fill(name);
}

async function close(action) {
  await click(action, dialog);
  await dialog.waitFor({ state: 'hidden' });
}

async function inspect(file) {
  await page.mouse.move(1, 1);
  await page.screenshot({ path: join(output, file), animations: 'disabled', scale: 'css' });
  assert.ok(await dialog.locator('.cbui-dialog-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
}

try {
  await mkdir(output, { recursive: true });
  offlineProfile.createOfflineProfile(profile);
  await start();
  await desktop.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, join(root, 'examples', 'optional', 'mysql.cbp'));
  await click('导入连接器');
  await dialog.getByText('drivers.mysql', { exact: true }).waitFor();
  await dialog.getByRole('checkbox').check();
  await close('确认安装');
  await page.locator('[data-plugin="drivers.mysql"]').waitFor();
  await click('工作台', page.locator('.cb-navigation'));
  await page.setViewportSize({ width: 1280, height: 800 });

  const initial = await list();
  await create('临时连接');
  await group.fill('未保存分组');
  await tag.fill('未保存标签');
  await tag.press('Enter');
  await close('取消');
  assert.deepEqual(await list(), initial);

  await create('订单主库');
  await dialog.getByRole('heading', { name: '新建 MySQL 连接' }).waitFor();
  assert.equal(await dialog.getByRole('combobox', { name:'选择连接器' }).count(), 0);
  assert.doesNotMatch(await dialog.innerText(), /drivers\.mysql|加密存储|\(Host\)|\(Port\)/);
  const envPicker = dialog.getByLabel('运行环境', { exact:true });
  await envPicker.selectOption('prod');
  await dialog.getByText('生产库请同时使用只读账号').waitFor();
  await envPicker.selectOption('local');
  await group.fill('华东业务');
  await tag.fill('阿里云');
  await tag.press('Enter');
  await tag.fill('财务');
  await tag.press('Enter');
  await dialog.getByLabel('连接名称', { exact: true }).focus();
  await inspect('connection-labels.png');
  await tag.fill('月结');
  await close('仅保存');
  const first = await list();
  const groupId = first.groups.find(g => g.name === '华东业务')?.id;
  assert.ok(groupId);
  assert.equal(first.connections[0].groupId, groupId);
  assert.deepEqual(first.connections[0].tags, ['阿里云', '财务', '月结']);

  await create('报表库');
  await group.click();
  await option('华东业务').click();
  await tag.click();
  await option('阿里云').click();
  await close('仅保存');
  await click('编辑连接 订单主库', page.locator('.cb-saved'));
  assert.equal(await group.inputValue(), '华东业务');
  await click('移除标签 月结', dialog);
  await close('仅保存');
  await desktop.close();
  desktop = undefined;

  await start();
  const saved = await list();
  assert.deepEqual(saved.connections.map(c => c.groupId), [groupId, groupId]);
  assert.equal(saved.groups.filter(g => g.name === '华东业务').length, 1);
  assert.deepEqual(saved.connections.map(c => c.tags), [['阿里云', '财务'], ['阿里云']]);
  assert.deepEqual([...saved.tagNames].sort(), ['阿里云', '财务', '月结'].sort());
  const filter = page.getByLabel('筛选连接', { exact: true });
  const rows = page.locator('.cb-saved .wb-record strong');
  await filter.fill('财务');
  assert.deepEqual(await rows.allTextContents(), ['订单主库']);
  await filter.fill('华东业务');
  assert.deepEqual((await rows.allTextContents()).sort(), ['订单主库', '报表库'].sort());
  await filter.press('Escape');
  const sidebar = page.locator('.cb-sidebar');
  const sourceFilter = sidebar.getByLabel('搜索数据源');
  await sourceFilter.fill('华东 财务');
  await sidebar.getByText('订单主库', { exact: true }).waitFor();
  assert.equal(await sidebar.getByText('报表库', { exact: true }).count(), 0);
  await sourceFilter.fill('');
  await sourceFilter.blur();
  await page.keyboard.press('Control+k');
  const jump = page.getByRole('dialog', { name: '快速跳转' });
  await jump.getByRole('combobox').fill('财务');
  await jump.getByRole('option').filter({ hasText: '订单主库' }).waitFor();
  await page.keyboard.press('Escape');
  await jump.waitFor({ state: 'hidden' });
  await sidebar.getByTitle('新建连接分组').click();
  const manual = sidebar.getByLabel('分组名称 *', { exact: true });
  await manual.fill('华东业务');
  await manual.press('Enter');
  await sidebar.getByRole('alert').filter({ hasText: '已存在' }).waitFor();
  await manual.fill('手动分组');
  await manual.press('Enter');
  await sidebar.getByText('手动分组', { exact: true }).waitFor();

  await create('键盘验收');
  await group.fill('手动');
  await group.press('ArrowDown');
  await group.press('Enter');
  assert.equal(await group.inputValue(), '手动分组');
  await click('清除分组', dialog);
  assert.equal(await group.inputValue(), '');
  await tag.fill('财');
  await tag.press('ArrowDown');
  await tag.press('Enter');
  await dialog.getByRole('button', { name: '移除标签 财务' }).waitFor();
  await tag.fill('财务');
  await tag.press('Enter');
  assert.equal(await dialog.getByRole('button', { name: '移除标签 财务' }).count(), 1);
  await tag.fill('华东区域第一财务中心'.repeat(10));
  await tag.press('Enter');
  await tag.press('Escape');
  await dialog.waitFor();
  await inspect('connection-labels-long.png');
  await close('取消');

  assert.equal(await page.locator('.wb-record').filter({ hasText:'财务' }).count(), 1);
  const captions = page.locator('.cb-saved .wb-record .wb-group');
  assert.ok(await captions.evaluateAll(elements => elements.length > 0 &&
    elements.every(el => el.scrollWidth <= el.clientWidth + 1)), 'Short group names should fit');
  const left = await captions.evaluateAll(elements => elements.map(el => el.getBoundingClientRect().left));
  assert.equal(left[0], left[1], 'Group names should align across rows');
  await page.screenshot({ path: join(output, 'connection-labels-list.png'), animations: 'disabled', scale: 'css' });
  await page.getByTitle('切换深色主题', { exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.cbTheme === 'dark');
  await page.setViewportSize({ width: 1024, height: 660 });
  await create('归档库');
  await group.click();
  await option('华东业务').click();
  await tag.click();
  await option('月结').waitFor();
  await inspect('connection-labels-dark.png');
  await option('月结').click();
  await close('仅保存');
  const archive = (await list()).connections.find(c => c.name === '归档库');
  assert.equal(archive.groupId, groupId);
  assert.deepEqual(archive.tags, ['月结']);
  assert.deepEqual(errors, []);
  console.log('PASS — cancel, save, reuse, edit, search, restart and reuse an unassigned tag');
} finally {
  await desktop?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
