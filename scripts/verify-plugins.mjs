// Run after pnpm build and pnpm build:sdk. CONNBASE_ELECTRON_EXE can select a packaged executable.
// No network, database or existing profile is required.
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import { checkPanelTheme, packPanel } from '../tests/fixtures/panelTheme.mjs';
import { _electron } from 'playwright';
import {strFromU8,unzipSync} from 'fflate';
import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { createOfflineProfile } = offlineProfile;
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packaged = process.env.CONNBASE_ELECTRON_EXE || process.env.CONNBASE_TEST_EXE;
const executablePath = packaged ? resolve(packaged) : createRequire(import.meta.url)('electron');
const evidence = join(project, 'release', 'qa');
const env = { ...process.env };
for (const k of Object.keys(env)) {
  if (/^(CONNBASE_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(k)) delete env[k];
}

const profile = await mkdtemp(join(tmpdir(), 'connbase-plugins-'));
const id = 'drivers.postgresql';
const errors = [];
let desktop, page;
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const click = (name, root) => button(name, root).click();
const card = key => page.locator('[data-plugin="' + key + '"]');
const engine = key => page.locator('.cb-engines [data-connector="' + key + '"]');
const shot = name => page.screenshot({ path: join(evidence, 'plugins-' + name + '.png'), animations: 'disabled', scale: 'css' });

async function start(count) {
  desktop = await _electron.launch({
    executablePath, env, cwd: project, timeout: 35000,
    args: ['--user-data-dir=' + profile, ...(packaged ? [] : [project])],
  });
  assert.equal(resolve(await desktop.evaluate(({ app }) => app.getPath('userData'))), resolve(profile));
  await desktop.evaluate(()=>{globalThis.fetch=async()=>{throw new Error('Offline test');};});
  page = await desktop.firstWindow({ timeout: 20000 });
  page.setDefaultTimeout(10000);
  page.on('pageerror', err => errors.push(err.message));
  await page.context().setOffline(true);
  await checkHome(count);
}

async function checkHome(count) {
  if (count) await page.locator('.cb-engines [data-connector]').nth(count - 1).waitFor();
  else await page.getByText(/^(还没有安装连接器|连接器已停用或不可用)$/).waitFor();
  assert.equal(await page.locator('.cb-engines [data-connector]').count(), count);
}

async function library() {
  await click('扩展中心');
  await page.getByRole('region', {name:'已安装插件', exact:true}).waitFor();
}

async function importPlugin(name, key) {
  const archive = name === 'json' ? packPanel(project,profile,name,env) : join(project,'examples','optional',name+'.cbp');
  await desktop.evaluate(({dialog},path)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
  },archive);
  await click('导入本地插件');
  const preview=page.getByRole('dialog');
  await preview.getByText(key,{exact:true}).waitFor();
  await preview.getByRole('checkbox').check();
  await click('确认安装',preview);
  await preview.waitFor({state:'hidden'});
  await card(key).waitFor();
}

async function verifyForm() {
  const active = page.getByRole('dialog');
  await active.waitFor();
  const picker = active.getByRole('combobox', { name:'选择连接器' });
  if (await picker.count()) assert.equal(await picker.inputValue(), id);
  else await active.getByRole('heading', { name:'编辑 Postgres 连接' }).waitFor();
  assert.equal(await active.getByLabel('端口', {exact:true}).inputValue(), '5432');
  assert.equal(await active.getByLabel('用户名', {exact:true}).inputValue(), 'postgres');
  await shot(await picker.count() ? 'form' : 'form-edit');
  await click('取消');
  await active.waitFor({state:'hidden'});
}

try {
  await mkdir(evidence, { recursive: true });
  createOfflineProfile(profile);
  const obsolete = join(profile, 'plugins.json');
  const oldIndex = JSON.stringify([{ id:'legacy.mysql', connector:{ driver:'mysql', defaultPort:3306 } }]);
  await writeFile(obsolete, oldIndex, { flag:'wx' });
  await start(0);
  assert.deepEqual(await page.evaluate(()=>window.nexusApi.tools.list()),[]);
  await page.getByText('还没有安装连接器',{exact:true}).waitFor();
  await shot('home');
  await desktop.evaluate(({dialog})=>{ dialog.showOpenDialog=async()=>({canceled:true,filePaths:[]}); });
  await click('导入连接器');
  await button('导入连接器').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.nexusApi.tools.list()),[]);
  await library();
  await page.getByText('还没有安装插件',{exact:true}).waitFor();
  assert.equal(await page.locator('[data-plugin]').count(),0);
  assert.ok(await button('导入本地插件').isEnabled());
  await shot('library');
  console.log('PASS — zero connectors and tools in a new profile; manual import available');
  await importPlugin('json','tools.json');
  await importPlugin('mysql','drivers.mysql');
  await importPlugin('binlog','tools.binlog');
  await click('停用',card('drivers.mysql'));
  await button('启用',card('drivers.mysql')).waitFor();
  await page.locator('button[title="切换深色主题"]').click();
  await page.waitForFunction(async()=> (await window.nexusApi.workspace.getSettings()).theme==='dark');
  await desktop.close();
  desktop=undefined;
  await start(0);
  await library();
  assert.equal(await page.locator('[data-plugin]').count(),3);
  await click('启用',card('drivers.mysql'));
  await button('新建连接',card('drivers.mysql')).waitFor();
  const [panel]=await Promise.all([desktop.waitForEvent('window'),click('在独立窗口打开',card('tools.json'))]);
  const frame=panel.frameLocator('iframe');
  const dark = await checkPanelTheme(page,frame,'dark');
  await frame.getByLabel('输入文本',{exact:true}).fill('{"value":42}');
  await click('格式化',frame);
  const output=frame.getByLabel('转换结果',{exact:true});
  await output.evaluate(node=>new Promise((resolve,reject)=>{
    let attempts=200;
    const timer=setInterval(()=>{
      if(node.value){clearInterval(timer);resolve();}
      else if(!--attempts){clearInterval(timer);reject(new Error('no output'));}
    },50);
  }));
  assert.deepEqual(JSON.parse(await output.inputValue()),{value:42});
  await panel.screenshot({path:join(evidence,'plugins-json-dark.png')});
  await page.locator('button[title="切换浅色主题"]').click();
  const light = await checkPanelTheme(page,frame,'light');
  assert.notEqual(dark,light);
  assert.deepEqual(JSON.parse(await output.inputValue()),{value:42});
  assert.equal(await frame.getByLabel('输入文本',{exact:true}).inputValue(),'{"value":42}');
  console.log('PASS — saved theme on first panel paint, live theme switch keeps JSON input and result');
  await panel.screenshot({path:join(evidence,'plugins-json.png')});
  await panel.close();
  console.log('PASS — only user imports persist, enabled state survives restart, JSON panel works');

  // Only the OS picker is stubbed. Preview, validation, installation and persistence use the real IPC.
  const connector=join(project,'examples','optional','postgresql.cbp');
  const files=unzipSync(await readFile(connector),{filter:file=>file.name==='manifest.json'});
  const manifest=JSON.parse(strFromU8(files['manifest.json']));
  assert.equal(manifest.id,id);
  await desktop.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[path] });
  }, connector);
  await click('导入本地插件');
  const review = page.getByRole('dialog');
  await review.getByText('核对连接器与驱动').waitFor();
  assert.match(await review.innerText(), /Postgres/);
  assert.ok((await review.innerText()).split(/\s+/).includes('v'+manifest.version));
  assert.match(await review.innerText(), /已验签/);
  assert.match(await review.innerText(), /5432/);
  assert.doesNotMatch(await review.innerText(), /筛选条件/);
  assert.ok(await button('确认安装').isDisabled());
  await review.getByRole('checkbox').check();
  await shot('install');
  await click('确认安装');
  await review.waitFor({ state:'hidden' });
  await card(id).waitFor();
  await shot('installed');
  await click('新建连接', card(id));
  await verifyForm();
  await click('工作台');
  await checkHome(2);
  await engine(id).click();
  await verifyForm();
  await engine(id).click();
  const passwordBox = page.locator('input[type="password"]');
  await passwordBox.fill('temporary-only');
  const picker = page.getByRole('combobox', { name:'选择连接器' });
  await picker.selectOption('drivers.mysql');
  assert.equal(await passwordBox.inputValue(),'');
  await picker.selectOption(id);
  await click('仅保存');
  await page.locator('.cb-saved').waitFor();
  const saved=await page.evaluate(async ()=>(await window.nexusApi.connections.list()).connections);
  assert.equal(saved.length,1);
  assert.equal(saved[0].connectorId,id);
  assert.equal(saved[0].connectorSource,'local');
  assert.equal(saved[0].port,5432);
  await library();
  await click('停用', card(id));
  await button('启用', card(id)).waitFor();
  await click('工作台');
  await checkHome(1);
  assert.equal(await engine(id).count(), 0);
  await page.locator('.cb-saved').getByText(/已停用/).click();
  await page.getByRole('region', {name:'已安装插件', exact:true}).waitFor();
  const remaining=await page.evaluate(async ()=>(await window.nexusApi.connections.list()).connections);
  assert.equal(remaining[0].id,saved[0].id);
  await click('启用', card(id));
  await button('新建连接', card(id)).waitFor();
  await click('工具箱');
  await click('专项工具');
  await page.locator('article.ct-row').filter({hasText:/Binlog/i}).first().waitFor();
  assert.equal(await page.locator('article.ct-row').filter({hasText:'Postgres'}).count(), 0);
  console.log('PASS — install, form defaults, home card and enable/disable external connector');

  await library();
  await click('卸载 Postgres',card(id));
  await click('确认卸载',review);
  await card(id).waitFor({state:'hidden'});
  await click('工作台');
  await checkHome(1);
  await page.locator('.cb-saved').getByText(/缺少原连接器/).click();
  await click('导入本地插件');
  await review.getByRole('checkbox').check();
  await click('确认安装');
  await card(id).waitFor();
  await click('工作台');
  await checkHome(2);
  await page.locator('.cb-saved [title="编辑连接"]').click();
  await verifyForm();
  const restored = await page.evaluate(async () => (await window.nexusApi.connections.list()).connections);
  assert.equal(restored.length,1);
  assert.equal(restored[0].id,saved[0].id);
  assert.deepEqual(errors, []);
  console.log('PASS — uninstall preserved the connection, reinstall restored its original binding');
  assert.equal(await readFile(obsolete, 'utf8'), oldIndex);
  const installed = JSON.parse(await readFile(join(profile, 'plugins', 'plugins.json'), 'utf8'));
  assert.equal(installed.length, 4);
  console.log('PASS — isolated plugin storage leaves the retired index untouched');

  const backup = join(profile, 'connections-export.json');
  await desktop.evaluate(({dialog},path)=>{
    dialog.showSaveDialog=async()=>({canceled:false,filePath:path});
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
  },backup);
  const exported = await page.evaluate(()=>window.nexusApi.connections.exportConfigs());
  assert.equal(exported.count, 1);
  const current = await readFile(backup, 'utf8');
  await writeFile(backup, JSON.stringify(JSON.parse(current).connections));
  const rejected = await page.evaluate(()=>window.nexusApi.connections.importConfigs());
  assert.equal(rejected.success, false);
  assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),1);
  await writeFile(backup, current);
  const imported = await page.evaluate(()=>window.nexusApi.connections.importConfigs());
  assert.equal(imported.importedCount, 1);
  await desktop.close();
  await start(2);
  assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),2);
  console.log('PASS — current connection backup round trip survives restart; obsolete array rejected without writes');
} catch (error) {
  if (page && !page.isClosed()) {
    console.error((await page.locator('body').innerText().catch(() => '')).slice(-1150));
    await shot('failure').catch(() => {});
  }
  throw error;
} finally {
  await desktop?.close();
  await rm(profile, {recursive:true, force:true, maxRetries:5, retryDelay:400});
}
