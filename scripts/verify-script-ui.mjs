// End-to-end check of an SDK-built CBP through the desktop UI. No database or account required.
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import { execFileSync } from 'node:child_process';
import { _electron } from 'playwright';
import { strict as assert } from 'node:assert';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { createOfflineProfile } = offlineProfile;
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packaged = process.env.CONNBASE_ELECTRON_EXE || process.env.CONNBASE_TEST_EXE;
const executablePath = packaged ? resolve(packaged) : createRequire(import.meta.url)('electron');
const example = join(project, 'examples', 'sdk', 'text-stats.cbp');
const evidence = join(project, 'release', 'qa');
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key)) delete env[key];
}
await access(example);
const profile = await mkdtemp(join(tmpdir(), 'connbase-script-'));
let desktop, page;
const click = (name, root = page) => root.getByRole('button', { name, exact: true }).click();
const shot = name => page.screenshot({ path: join(evidence, 'script-' + name + '.png'), animations:'disabled', scale:'css' });
try {
  await mkdir(evidence, { recursive: true });
  createOfflineProfile(profile);
  desktop = await _electron.launch({
    executablePath, env, cwd: project, timeout: 35000,
    args: ['--user-data-dir=' + profile, ...(packaged ? [] : [project])],
  });
  assert.equal(resolve(await desktop.evaluate(({ app }) => app.getPath('userData'))), resolve(profile));
  await desktop.evaluate(()=>{globalThis.fetch=async()=>{throw new Error('Offline test');};});
  page = await desktop.firstWindow({ timeout: 20000 });
  page.setDefaultTimeout(12000);
  await page.context().setOffline(true);
  // Stub only the operating-system picker. Installation and execution use the real SDK package.
  await desktop.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, example);

  await click('扩展中心');
  await page.getByRole('region', { name: '已安装插件', exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.nexusApi.tools.list()),[]);
  assert.equal(await page.getByRole('alert').count(), 0);
  await click('导入本地插件');
  const dialog = page.getByRole('dialog');
  const importError=page.locator('.ct-error[role="alert"]');
  await dialog.or(importError).first().waitFor();
  if(await importError.isVisible())throw Error(await importError.innerText());
  await dialog.waitFor();
  await dialog.getByRole('checkbox').check();
  await shot('preview');
  await click('确认安装', dialog);
  await dialog.waitFor({state:'hidden'});
  const installed=await page.evaluate(()=>window.nexusApi.tools.list());
  assert.deepEqual(installed.map(tool=>tool.id),['example.text-stats']);
  assert.equal(installed[0].connector,undefined);
  await click('打开', page.getByRole('article').filter({ hasText:'example.text-stats' }));
  await page.getByLabel('输入文本', { exact: true }).fill('one two one');
  await click('运行');
  const table = page.getByRole('table', { name:'插件输出' });
  const error=page.getByRole('alert');
  await table.or(error).first().waitFor();
  if (await error.isVisible()) throw Error(await error.innerText());
  const rows = await table.locator('tbody tr').evaluateAll(items => items.map(row =>
    Array.from(row.cells, cell => cell.textContent)));
  assert.deepEqual(rows.sort(), [['one','2'], ['two','1']]);
  await shot('result');
  console.log('PASS — a real SDK package installed and counted one twice and two once');

  // Use the external SDK to replace the algorithm. Upgrades must discard the old output.
  const cli=resolve(project,'dist-sdk/cli.cjs');
  const dir=join(profile,'author');
  const upgrade=join(profile,'upgrade.cbp');
  const command=(...args)=>execFileSync(process.execPath,[cli,...args],{env,cwd:profile,windowsHide:true});
  command('init',dir);
  const manifest = JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));
  await writeFile(join(dir,'manifest.json'),JSON.stringify({...manifest,version:'1.1.0'}));
  await writeFile(join(dir,'index.mjs'),"export function run({text}) { if(text==='wait') for (;;) {} return {type:'text', text:'v2 '+text} }");
  command('pack',dir,upgrade);
  await desktop.evaluate(({dialog},path)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
  },upgrade);
  await click('扩展中心');
  await click('导入本地插件');
  await dialog.getByRole('checkbox').check();
  await click('确认更新',dialog);
  await dialog.waitFor({state:'hidden'});
  const updated=await page.evaluate(()=>window.nexusApi.tools.list());
  assert.deepEqual(updated.map(tool=>[tool.id,tool.version]),[['example.text-stats','1.1.0']]);
  assert.notEqual(updated[0].scriptHash,installed[0].scriptHash);
  await rm(upgrade);
  await click('打开',page.getByRole('article').filter({hasText:'example.text-stats'}));
  const input=page.getByLabel('输入文本',{exact:true});
  await input.fill('wait');
  await click('运行');
  await click('停止');
  await page.getByText(/已停止，本次结果已丢弃/).waitFor();
  await input.fill('okay');
  await click('运行');
  await page.getByText('v2 okay',{exact:true}).waitFor();
  console.log('PASS — upgrade, delete source package, stop a busy guest and run again');
} catch (error) {
  if (page && !page.isClosed()) console.error((await page.locator('body').innerText().catch(() => '')).slice(-800));
  throw error;
} finally {
  await desktop?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
