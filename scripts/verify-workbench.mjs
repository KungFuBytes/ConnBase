// After pnpm build, run node scripts/verify-workbench.mjs. Optionally set CONNBASE_TEST_EXE.
import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(project, 'release', 'qa');
const packaged = process.env.CONNBASE_TEST_EXE;
const executablePath = packaged ? resolve(packaged) : createRequire(import.meta.url)('electron');
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key)) delete env[key];
}
const profile = await mkdtemp(join(tmpdir(), 'connbase-workbench-'));
const errors = [];
let desktop, page;
const click = (name, root = page) => root.getByRole('button', { name, exact:true }).click();

async function inspect(width, height, ready, shot) {
  await page.setViewportSize({ width, height });
  await page.mouse.move(1, 1);
  const sections = ['.cb-header', '.cb-navigation', '.cb-scroll'];
  if (ready) sections.push('.cb-engines', '.cb-saved');
  const overflow = await page.evaluate(async ({ width, height, sections }) => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (innerWidth !== width || innerHeight !== height) throw Error('Unexpected viewport ' + innerWidth + ' × ' + innerHeight);
    const failures = [];
    for (const selector of sections) {
      const node = document.querySelector(selector);
      if (!node?.clientWidth || !node.clientHeight) throw Error('Expected visible ' + selector);
      const box = node.getBoundingClientRect();
      if (box.left < -1 || box.right > width + 1 || node.scrollWidth > node.clientWidth + 1) {
        failures.push({selector, left:box.left, right:box.right, scroll:node.scrollWidth, client:node.clientWidth});
      }
      for (const button of node.querySelectorAll('button')) {
        const rect = button.getBoundingClientRect();
        if (rect.width && (rect.left < box.left - 1 || rect.right > box.right + 1)) {
          failures.push({selector, button:button.title || button.textContent.slice(0, 30), left:rect.left, right:rect.right});
        }
      }
    }
    return failures;
  }, {width, height, sections});
  if (shot) await page.screenshot({path:join(output, 'workbench-' + shot + '.png'), animations:'disabled', scale:'css'});
  assert.deepEqual(overflow, [], 'Horizontal overflow at ' + width + ' × ' + height + ': ' + JSON.stringify(overflow));
}

async function toggle(theme) {
  const title = theme === 'dark' ? '切换深色主题' : '切换浅色主题';
  await page.getByTitle(title, { exact:true }).click();
  await page.waitForFunction(value => document.documentElement.dataset.cbTheme === value, theme);
  await page.waitForFunction(async value => (await window.nexusApi.workspace.getSettings()).theme === value, theme);
}

async function quickJump() {
  await page.keyboard.press('Control+k');
  await page.waitForFunction(() => document.activeElement instanceof HTMLInputElement);
  await page.keyboard.type('mysql');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !(document.activeElement instanceof HTMLInputElement));
}

async function verifyNavigation() {
  const splitter = page.getByRole('separator', { name: '调整侧栏宽度' });
  const width = async () => Number(await splitter.getAttribute('aria-valuenow'));
  const initial = await width();
  await splitter.press('ArrowRight');
  assert.equal(await width(), initial + 12);
  await splitter.dblclick();
  assert.equal(await width(), initial);
  await splitter.press('ArrowLeft');
  assert.equal(await width(), initial - 12);
  await splitter.press('Home');
  assert.equal(await width(), initial);

  await page.keyboard.press('Control+k');
  const jump = page.getByRole('dialog', {name:'快速跳转'});
  const search = jump.getByRole('combobox');
  await search.fill('mysql');
  const selected = jump.getByRole('option', {selected:true});
  await selected.filter({hasText:'新建 MySQL 连接'}).waitFor();
  await page.keyboard.press('ArrowDown');
  await selected.filter({hasText:'订单归档'}).waitFor();
  await page.screenshot({path:join(output,'workbench-search.png'), animations:'disabled', scale:'css'});
  await page.keyboard.press('Escape');
  await jump.waitFor({state:'hidden'});
  assert.ok(await splitter.evaluate(el => document.activeElement === el));

  await page.keyboard.press('Control+k');
  await search.fill('ConnBase AI');
  await page.keyboard.press('Enter');
  await page.getByRole('region',{name:'ConnBase AI',exact:true}).waitFor();
  await page.getByRole('heading',{name:'提问示例', exact:true}).waitFor();
  await page.screenshot({path:join(output,'workbench-ai.png'), animations:'disabled', scale:'css'});
  await page.getByRole('button',{name:/写一条只读 SQL/}).click();
  const composer = page.locator('.cbai-composer textarea');
  assert.match(await composer.inputValue(), /^写一条只读 SQL/);
  assert.ok(await composer.evaluate(el => document.activeElement === el));
  await click('工作台', page.locator('.cb-navigation'));
  await splitter.waitFor();
}

async function installLocalDriver() {
  await desktop.evaluate(({dialog}, file) => {
    dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[file] });
  }, join(project, 'examples', 'optional', 'mysql.cbp'));
  await click('导入连接器');
  const dialog = page.getByRole('dialog');
  await dialog.getByText('drivers.mysql',{exact:true}).waitFor();
  await dialog.getByRole('checkbox').check();
  await click('确认安装', dialog);
  await dialog.waitFor({state:'hidden'});
  await page.locator('[data-plugin="drivers.mysql"]').waitFor();
  await click('工作台', page.locator('.cb-navigation'));
  await page.locator('.cb-engines [data-connector="drivers.mysql"]').click();
  // Exercise long text without opening a socket. Only the disposable profile sees this name.
  const name = '本地开发 · ' + '订单归档与历史记录_'.repeat(5) + 'MySQL';
  await dialog.getByLabel('连接名称', {exact:true}).fill(name);
  await click('仅保存', dialog);
  await dialog.waitFor({state:'hidden'});
  await page.locator('.cb-saved').filter({hasText:name}).waitFor();
  await page.locator('.pointer-events-auto[role="status"]').first().waitFor({state:'hidden'});
}

try {
  await mkdir(output,{recursive:true});
  offlineProfile.createOfflineProfile(profile);
  desktop = await _electron.launch({
    executablePath, env, cwd:project, timeout:35000,
    args:['--user-data-dir=' + profile, '--disable-background-networking', ...(packaged ? [] : [project])],
  });
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  await desktop.evaluate(() => { globalThis.fetch = async () => { throw Error('Offline check'); }; });
  page = await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(10000);
  page.on('pageerror', err=>errors.push(err.message));
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor();
  await page.getByText('还没有安装连接器',{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.nexusApi.tools.list()),[]);
  await inspect(1440, 860, false, 'empty');
  await inspect(1024, 660, false, 'compact');
  await quickJump();
  await toggle('dark');
  await inspect(1024, 660, false);
  await inspect(1440, 860, false, 'dark');
  console.log('PASS — empty workbench, Ctrl+K and Escape, dark and light, 1440 × 860 and 1024 × 660');
  await installLocalDriver();
  await inspect(1024, 660, true);
  await toggle('light');
  await inspect(1024, 660, true);
  await inspect(1440, 860, true, 'ready');
  await verifyNavigation();
  console.log('PASS — sidebar resize and reset, search, keyboard selection, focus restore and AI navigation');
  assert.deepEqual(errors,[]);
  console.log('PASS — local MySQL import and save-only, long connection name, no horizontal overflow');
} finally {
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}
