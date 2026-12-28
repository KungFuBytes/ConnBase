// node scripts/verify-windows-app.mjs "path/to/installed/ConnBase.exe"
// Run the actual desktop executable, not its installer. All writes use a fresh profile.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { _electron } from 'playwright';

const target = process.argv[2] ?? process.env.CONNBASE_TEST_EXE;
assert.ok(target, 'Pass the installed ConnBase.exe or set CONNBASE_TEST_EXE');
const executablePath = resolve(target);
assert.equal(basename(executablePath).toLowerCase(), 'connbase.exe');
const bundles = await readdir(join(dirname(executablePath), 'resources', 'bundled-plugins'));
const expected = bundles.filter(file => file.endsWith('.cbp')).sort();
assert.ok(expected.includes('sqlite.cbp') && expected.includes('json.cbp'));
assert.ok(!expected.includes('dameng.cbp'), 'Do not distribute the Dameng driver');

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}
const profile = await mkdtemp(join(tmpdir(), 'ConnBase 验收 '));
const candidates = process.env.CONNBASE_TEST_DEV_CBP_DIR;
const filePath = join(profile, '示例 数据库.sqlite');
const name = '本机验收';
const errors = [];
let desktop, page;
let launches = 0;
const button = (label, root = page) => root.getByRole('button', { name: label, exact: true });
const row = () => page.locator('.cb-saved > .cb-row').filter({ hasText: name });

async function launch() {
  const start = performance.now();
  desktop = await _electron.launch({
    executablePath, cwd: profile, env, timeout: 35000,
    args: ['--user-data-dir=' + profile],
  });
  // Check the loaded renderer and profile on disk after startup. The inspector
  // can drop an evaluation sent to the main process before the first window.
  page = await desktop.firstWindow({ timeout: 35000 });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  await page.context().setOffline(true);
  await page.getByText('连接工作台', { exact: true }).waitFor();
  await page.locator('.cb-engines [data-connector="drivers.sqlite"]').waitFor();
  const readyMs = Math.round(performance.now()-start);
  const processes = await desktop.evaluate(({app})=>app.getAppMetrics().map(p=>p.memory.workingSetSize));
  console.log('MEASURE',JSON.stringify({
    launch:++launches,readyMs,processes:processes.length,
    workingSetMiB:Math.round(processes.reduce((a,b)=>a+b,0)/1024*10)/10,
  }));
  assert.equal(new URL(page.url()).protocol, 'file:');
  assert.ok(new URL(page.url()).pathname.endsWith('/resources/app.asar/dist/index.html'));
  const index = await readFile(join(profile, 'plugins', 'plugins.json'), 'utf8');
  assert.ok(index.includes('drivers.sqlite') && index.includes('tools.json'));
  const enabled = await page.evaluate(async () => (await window.nexusApi.tools.list())
    .filter(tool => tool.enabled).map(tool => tool.id));
  assert.deepEqual(enabled.map(id => id.split('.')[1] + '.cbp').sort(), expected);
  assert.ok(enabled.includes('drivers.sqlite') && enabled.includes('tools.json'));
  console.log('PASS packaged desktop and', enabled.length, 'enabled bundled plugins');
  const receipts=await page.evaluate(async()=>{
    const {tools}=window.nexusApi;
    const catalog=await tools.official();
    return Promise.all(catalog.map(async entry=>{
      if (!entry.tool || entry.problem) throw Error('Missing packaged release '+entry.id);
      const proof=await tools.verifyPackage(entry.id,entry.version);
      if(proof.sha256!==entry.sha256 || proof.signed!==!!entry.tool.connector) throw Error('Package mismatch '+entry.id);
      return entry.id;
    }));
  });
  assert.deepEqual(receipts.sort(),enabled.sort());
  console.log('PASS verified release catalog and installed package receipts from packaged resources');
}

async function checkJson() {
  await button('扩展中心').click();
  const [panel] = await Promise.all([
    desktop.waitForEvent('window', { timeout: 15000 }),
    button('打开面板', page.locator('[data-plugin="tools.json"]')).click(),
  ]);
  panel.setDefaultTimeout(15000);
  panel.on('pageerror', error => errors.push(error.message));
  const frame = panel.frameLocator('iframe');
  await frame.getByLabel('输入文本', { exact: true }).fill('{"answer":42}');
  await button('格式化', frame).click();
  const output = frame.getByLabel('转换结果', { exact: true });
  await output.evaluate(node => new Promise((done, reject) => {
    const end = Date.now() + 10000;
    function read() {
      if (node.value) done();
      else if (Date.now() > end) reject(new Error('JSON formatter produced no output'));
      else setTimeout(read, 50);
    }
    read();
  }));
  assert.deepEqual(JSON.parse(await output.inputValue()), { answer: 42 });
  await panel.close();
  await button('工作台').click();
  console.log('PASS offline JSON formatting in plugin panel');
}

// Optional second pass for local dev packages. Never touch the stable resource
// directory. The app must validate the new CBP via its own install flow.
async function upgradeSqlite() {
  await desktop.evaluate(({dialog},file)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
  },resolve(candidates,'ssh.cbp'));
  const ssh=await page.evaluate(async()=>{
    const {tools}=window.nexusApi;
    const preview=await tools.preview();
    if(!preview.warning?.includes('ssh.shared-tunnel')) throw Error('Missing permission change warning');
    const result=await tools.install(preview.token);
    const driver=result.find(t=>t.id==='drivers.ssh');
    return {version:driver.version,proof:await tools.verifyPackage(driver.id,driver.version)};
  });
  assert.equal(ssh.proof.signed,true);
  console.log('PASS verified shared-tunnel upgrade warning, signature and receipt',ssh.version);
  await desktop.evaluate(({dialog},file)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
  },resolve(candidates,'sqlite.cbp'));
  const installed=await page.evaluate(async()=>{
    const {tools}=window.nexusApi;
    const preview=await tools.preview();
    const result=await tools.install(preview.token);
    const driver=result.find(t=>t.id==='drivers.sqlite');
    return {version:driver.version,capabilities:driver.connector.profile.capabilities};
  });
  assert.ok(installed.capabilities.includes('sql.verified-append'));
  assert.ok(installed.capabilities.includes('sql.stream-rows'));
  assert.ok(installed.capabilities.includes('sql.bound-query'));
  console.log('PASS signed SQLite update in isolated Windows profile',installed.version);
}

async function transferInPackage() {
  const data=await page.evaluate(async targetFile=>{
    const {connections,io,sql}=window.nexusApi;
    const [first]=(await connections.list()).connections;
    const copy=await connections.save({...first,id:crypto.randomUUID(),filePath:targetFile,name:'验收目标'});
    if ((await connections.connect(copy.id)).status!=='connected') throw Error('Cannot open target');
    const source={connectionId:first.id,database:'main',table:'source_data'};
    const target={connectionId:copy.id,database:'main',table:'archived'};
    const run=async (on,text)=>{
      const result=await sql.executeQuery(on.connectionId,text,'main');
      if(result.hasError) throw Error('Unexpected SQL failure in transfer fixture');
      return result.results.at(-1).rows;
    };
    await run(source,'CREATE TABLE source_data (id INTEGER PRIMARY KEY, label TEXT)');
    const args=[{name:'text',value:"O'Neil; --",type:'text'},{name:'id',value:'1',type:'number'}];
    const added=await sql.executeQuery(first.id,'INSERT INTO source_data VALUES (:id,:text)','main',crypto.randomUUID(),args);
    if(added.hasError) throw Error('Prepared insert failed');
    await run(source,"INSERT INTO source_data VALUES (2,NULL)");
    const original=await sql.executeQuery(first.id,'SELECT * FROM source_data WHERE id=1','main');
    if(original.results[0].rows[0]?.label!==args[0].value) throw Error('Prepared text changed');
    const id=original.results[0].snapshotSource;
    const proof=await sql.prepareQueryEdit(id,0);
    await sql.applyQueryEdit({source:id,row:0,token:proof.token,changes:[{name:'label',value:'001'}]});
    await run(target,'CREATE TABLE archived (k INTEGER PRIMARY KEY, name TEXT)');
    const plan=await io.transferData({action:'preview',requestId:crypto.randomUUID(),source,target,
      mapping:[{source:'id',target:'k'},{source:'label',target:'name'}]});
    if (plan.preview?.total!==2) throw Error('Transfer preview failed');
    const result=await io.transferData({requestId:crypto.randomUUID(),action:'apply',token:plan.preview.token,confirmTable:'archived'});
    if(result.rowCount!==2) throw Error('Transfer failed');
    await connections.disconnect(copy.id);
    if ((await connections.connect(copy.id)).status!=='connected') throw Error('Cannot reconnect to target');
    return run(target,'SELECT * FROM archived ORDER BY k');
  },join(profile,'归档.sqlite'));
  assert.deepEqual(data,[{k:1,name:'001'},{k:2,name:null}]);
  console.log('PASS packaged host → updated SQLite → bound INSERT, result edit, transfer, reconnect and exact readback');
}

async function query(statement) {
  return page.evaluate(async ({ name, filePath, statement }) => {
    const { connections, sql } = window.nexusApi;
    const saved = (await connections.list()).connections;
    if (saved.length !== 1 || saved[0].name !== name || saved[0].filePath !== filePath ||
        saved[0].type !== 'sqlite') throw new Error('Unexpected SQLite connection');
    const result = await sql.executeQuery(saved[0].id, statement);
    if (result.hasError) throw new Error('Failed SQLite statement: ' + statement);
    return result.results[0]?.rows;
  }, { name, filePath, statement });
}

try {
  await launch();
  assert.equal(await page.evaluate(async () => (await window.nexusApi.connections.list()).connections.length), 0);
  await checkJson();
  await page.locator('.cb-engines [data-connector="drivers.sqlite"]').click();
  const field = text => page.locator('label').filter({ hasText: text }).locator('..').locator('input');
  await field('连接名称').fill(name);
  await field('数据库文件').fill(filePath);
  await button('测试连接').click();
  await page.getByText(/连接测试通过/).waitFor();
  await button('保存并连接').click();
  await button('已连接', row()).waitFor();
  await query('CREATE TABLE smoke (value INTEGER NOT NULL)');
  await query('INSERT INTO smoke (value) VALUES (17042)');
  const select = 'SELECT value FROM smoke';
  assert.deepEqual(await query(select), [{ value: 17042 }]);
  await desktop.close();
  desktop = undefined;
  assert.equal((await readFile(filePath)).subarray(0, 15).toString(), 'SQLite format 3');
  console.log('PASS SQLite UI setup, connection test, save, CREATE, INSERT and SELECT');

  await launch();
  if (candidates) await upgradeSqlite();
  await button('连接', row()).click();
  await button('已连接', row()).waitFor();
  assert.deepEqual(await query(select), [{ value: 17042 }]);
  await page.getByTitle('新建查询 (Ctrl+T)').click();
  const editor = page.locator('.cm-content[contenteditable="true"]:visible');
  await editor.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText(select);
  await button('运行').click();
  await page.getByRole('cell', {name:'17042',exact:true}).waitFor();
  const closeQuery=page.getByRole('button',{name:/关闭标签页 查询/});
  await closeQuery.click();
  const review=page.getByRole('dialog').filter({hasText:'脚本尚未保存'});
  await button('取消',review).click();
  assert.equal(await editor.innerText(),select);
  await closeQuery.click();
  await button('放弃更改',review).click();
  await closeQuery.waitFor({state:'detached'});
  console.log('PASS SQL draft prompt, cancel and discard in the temporary profile');
  if (candidates) await transferInPackage();
  assert.deepEqual(errors, []);
  console.log('PASS restart, saved connection, persisted data and SQL editor results');
} finally {
  await desktop?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
