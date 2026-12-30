// node scripts/verify-packaged-app.mjs "path/to/installed/ConnBase.exe"
// Run the actual desktop executable, not its installer. All writes use a fresh profile.
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { _electron } from 'playwright';

const target = process.argv[2] ?? process.env.CONNBASE_TEST_EXE;
assert.ok(target, 'Pass the packaged ConnBase executable or set CONNBASE_TEST_EXE');
const executablePath = await realpath(resolve(target));
const image = process.platform === 'linux' && executablePath.endsWith('.AppImage');
if (!image) assert.equal(basename(executablePath).toLowerCase(), process.platform === 'win32' ? 'connbase.exe' : 'connbase');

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
    chromiumSandbox: true,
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
  assert.ok(new URL(page.url()).pathname.toLowerCase().endsWith('/resources/app.asar/dist/index.html'));
  // The AppImage mount exists only while the desktop is running.
  const runtime = await desktop.evaluate(({ app, BrowserWindow }) => ({
    packaged: app.isPackaged, resources: process.resourcesPath, image: process.env.APPIMAGE,
    sandbox: !app.commandLine.hasSwitch('no-sandbox') &&
      BrowserWindow.getAllWindows().every(window => window.webContents.getLastWebPreferences().sandbox === true),
  }));
  assert.ok(runtime.packaged && runtime.sandbox, 'Expected packaged desktop with sandbox enabled');
  if (image) assert.equal(await realpath(runtime.image), executablePath);
  const bundles = await readdir(join(runtime.resources, 'bundled-plugins'));
  const expected = bundles.filter(file => file.endsWith('.cbp')).sort();
  assert.ok(expected.includes('sqlite.cbp') && expected.includes('json.cbp'));
  assert.ok(!expected.includes('dameng.cbp'), 'Do not distribute the Dameng driver');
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
    button('在独立窗口打开', page.locator('[data-plugin="tools.json"]')).click(),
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
  assert.ok(installed.capabilities.includes('sql.verified-merge'));
  assert.ok(installed.capabilities.includes('sql.committed-stream'));
  assert.ok(installed.capabilities.includes('sql.stream-rows'));
  assert.ok(installed.capabilities.includes('sql.bound-query'));
  console.log('PASS signed SQLite update in isolated desktop profile',installed.version);
  for(const name of ['postgresql','kingbase','opengauss','oceanbase','mssql']) {
    await desktop.evaluate(({dialog},file)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
    },resolve(candidates,name+'.cbp'));
    const version=await page.evaluate(async name=>{
      const {tools}=window.nexusApi;
      const preview=await tools.preview();
      const installed=await tools.install(preview.token);
      const driver=installed.find(t=>t.id==='drivers.'+name);
      const receipt=await tools.verifyPackage(driver.id,driver.version);
      if(!receipt.signed || !driver.connector.profile.capabilities.includes('sql.bound-query')) throw Error('Missing binding capability');
      return driver.version;
    },name);
    console.log('PASS signed binding capability and installation receipt',name,version);
  }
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
    const template='SELECT id, label FROM source_data WHERE id=:id AND label=:text';
    const original=await sql.executeQuery(first.id,template,'main',crypto.randomUUID(),args);
    if(original.hasError || original.results.length!==1 || original.results[0].sql!==template ||
       original.results[0].message!==undefined || original.results[0].rows.length!==1)
      throw Error('Bound SELECT failed or exposed connector diagnostics');
    if(original.results[0].rows[0]?.label!==args[0].value) throw Error('Prepared text changed');
    const id=original.results[0].snapshotSource;
    const proof=await sql.prepareQueryEdit(id,0);
    if(proof.keys.length!==1 || proof.keys[0].name!=='id' || proof.keys[0].value!==1)
      throw Error('Bound SELECT returned unexpected edit target');
    await sql.applyQueryEdit({source:id,row:0,token:proof.token,changes:[{name:'label',value:'001'}]});
    const edited=await run(source,'SELECT id,label FROM source_data ORDER BY id');
    if(edited.length!==2 || edited[0].id!==1 || edited[0].label!=='001' || edited[1].id!==2 || edited[1].label!==null)
      throw Error('Bound SELECT edit readback did not match the selected row');
    await run(target,'CREATE TABLE archived (k INTEGER PRIMARY KEY, name TEXT)');
    const plan=await io.transferData({action:'preview',mode:'append',requestId:crypto.randomUUID(),source,target,
      mapping:[{source:'id',target:'k'},{source:'label',target:'name'}]});
    if (plan.preview?.total!==2) throw Error('Transfer preview failed');
    const result=await io.transferData({requestId:crypto.randomUUID(),action:'apply',token:plan.preview.token,confirmTable:'archived'});
    if(result.rowCount!==2) throw Error('Transfer failed');
    await run(source,"UPDATE source_data SET label='revised' WHERE id=1");
    await run(source,"INSERT INTO source_data VALUES(3,'third')");
    await run(target,"INSERT INTO archived VALUES(4,'keep')");
    const merge=async()=>io.transferData({action:'preview',mode:'upsert',requestId:crypto.randomUUID(),source,target,
      mapping:[{source:'id',target:'k'},{source:'label',target:'name'}]});
    const review=(await merge()).preview;
    if (review?.counts.insert!==1 || review.counts.update!==1 || review.counts.unchanged!==1 ||
        review.decisions[0]?.before?.name!=='001') throw Error('Wrong merge plan');
    const apply=token=>io.transferData({requestId:crypto.randomUUID(),action:'apply',token,confirmTable:'archived'});
    if((await apply(review.token)).rowCount!==2) throw Error('Merge did not write the planned 2 rows');
    const repeat=(await merge()).preview;
    if(repeat?.counts.unchanged!==3 || (await apply(repeat.token)).rowCount!==0) throw Error('Repeated merge was not a no-op');
    await connections.disconnect(copy.id);
    if ((await connections.connect(copy.id)).status!=='connected') throw Error('Cannot reconnect to target');
    return run(target,'SELECT * FROM archived ORDER BY k');
  },join(profile,'归档.sqlite'));
  assert.deepEqual(data,[{k:1,name:'revised'},{k:2,name:null},{k:3,name:'third'},{k:4,name:'keep'}]);
  console.log('PASS packaged SQLite bound INSERT and SELECT edit, append, merge, no-op replay, reconnect and readback');
}

async function temporaryWriteInPackage() {
  const {startIsolatedMysql}=await import('../tests/fixtures/isolatedMysql.mjs');
  const mysql=await import('mysql2/promise');
  const db=await startIsolatedMysql({activity:true,slowLog:true});
  let setup;
  try {
    setup=await mysql.createConnection({...db.options,database:'shop'});
    await setup.query('CREATE TABLE qa_edit (id INT PRIMARY KEY, label VARCHAR(40))');
    await setup.query("INSERT INTO qa_edit VALUES (1,'original')");
    await desktop.evaluate(({dialog},file)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
      dialog.showMessageBox=async(_win,opts)=>{
        if(opts.title!=='临时写入授权' || opts.defaultId!==0 || opts.cancelId!==0) throw Error('Unexpected unlock');
        return {response:1};
      };
    },resolve(candidates,'mysql.cbp'));
    const result=await page.evaluate(async options=>{
      const {tools,connections,sql}=window.nexusApi;
      const preview=await tools.preview();
      const packages=await tools.install(preview.token);
      const driver=packages.find(d=>d.id==='drivers.mysql');
      const proof=await tools.verifyPackage(driver.id,driver.version);
      if(!proof.signed || !driver.connector.profile.capabilities.includes('sql.bound-query')) throw Error('Bad signature or capability');
      const now=new Date().toISOString();
      const config=await connections.save({id:crypto.randomUUID(),name:'临时只读验收',connectorId:driver.id,connectorSource:'local',
        type:'mysql',env:'local',host:options.host,port:options.port,username:options.user,password:options.password,database:'shop',
        readOnly:true,ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now});
      if((await connections.connect(config.id)).status!=='connected') throw Error('Cannot open read-only session');
      try {
        const scope={tab:crypto.randomUUID(),connectionId:config.id,database:'shop'};
        const {token}=await sql.openTemporaryWrite({...scope,minutes:1});
        const req={...scope,token,requestId:crypto.randomUUID(),sql:'UPDATE qa_edit SET label=:v WHERE id=1',
          params:[{name:'v',type:'text',value:"Q'1; --"}]};
        const write=await sql.executeTemporaryWrite(req);
        await sql.revokeTemporaryWrite(token);
        const rejected=await sql.executeTemporaryWrite({...req,requestId:crypto.randomUUID()}).then(()=>false,()=>true);
        const ro=await sql.executeQuery(config.id,'DELETE FROM qa_edit','shop').then(r=>r.hasError,()=>true);
        const read=await sql.executeQuery(config.id,'SELECT label FROM qa_edit WHERE id=1','shop');
        return {version:driver.version,written:write.results[0].affectedRows,rejected,ro,label:read.results[0].rows[0]?.label};
      } finally { await connections.disconnect(config.id); }
    },db.options);
    assert.deepEqual(result,{version:result.version,written:1,rejected:true,ro:true,label:"Q'1; --"});
    assert.equal((await setup.query('SELECT label FROM qa_edit WHERE id=1'))[0][0].label,result.label);
    // Rehydrate the history from the main process, including the cancelled attempt.
    await page.reload();
    await button('历史').click();
    const receipt=page.getByText('临时写入 · shop · 已提交',{exact:true});
    await receipt.waitFor();
    assert.match(await receipt.locator('..').innerText(),/1 行/);
    assert.doesNotMatch(await receipt.locator('..').innerText(),/qa_edit|Q'1|:v/);
    console.log('PASS persisted temporary write receipt, committed status and redaction');
    console.log('PASS signed MySQL update, temporary write, original read-only connection, revocation and external readback',result.version);
    await activityInPackage(setup,db,mysql);
  } finally {
    try {await setup?.end();} finally {await db.close();}
  }
}

// Exercise the real ten-second timer. The two writers belong to the disposable
// database and are always rolled back. The desktop only has a read-only session.
async function activityInPackage(holder,{options,dataDir},mysql) {
  await page.reload();
  const connection=page.getByRole('complementary').getByTitle(/^临时只读验收 · /);
  await connection.click();
  await connection.locator('..').getByRole('button',{name:/^浏览对象 · /}).waitFor();
  await page.getByTitle('新建查询 (Ctrl+T)').click();
  await page.waitForFunction(()=>document.querySelector('select[aria-label="当前数据库"]')?.value==='shop');
  const history=()=>page.evaluate(async()=>JSON.stringify(await window.nexusApi.workspace.getHistory()));
  const before=await history();
  const dialog=page.getByRole('dialog',{name:'会话诊断',exact:true});
  const choice=label=>button(label,dialog);
  await button('会话诊断').click();
  await choice('锁等待 0').click();
  await choice('采样记录 1').click();
  const entries=dialog.getByRole('table',{name:'采样记录'}).locator('tbody tr');
  const locks=dialog.getByRole('table',{name:'锁等待',exact:true});
  const waiter=await mysql.createConnection({...options,database:'shop'});
  try {
    await waiter.beginTransaction();
    await holder.beginTransaction();
    let pending;
    try {
      await holder.query("UPDATE qa_edit SET label='qa-private-holder' WHERE id=1");
      pending=waiter.query("UPDATE qa_edit SET label='qa-private-waiter' WHERE id=1")
        .then(([result])=>result.affectedRows===1,()=>false);
      await choice('开始连续采样').click();
      await choice('采样记录 2').waitFor({timeout:30000});
      await choice('锁等待 1').waitFor();
      await button(String(holder.threadId),locks).waitFor();
      await button(String(waiter.threadId),locks).waitFor();
    } finally {
      await holder.rollback();
    }
    assert.equal(await pending,true);
    await waiter.rollback();
    await choice('采样记录 3').waitFor({timeout:30000});
    await choice('锁等待 0').waitFor();
    await entries.nth(1).getByRole('button').click();
    await choice('开始连续采样').waitFor();
    await button(String(waiter.threadId),locks).waitFor();
    await button(String(holder.threadId),locks).click();
    await dialog.getByRole('table',{name:'长事务'}).waitFor();
    assert.doesNotMatch(await dialog.innerText(),/qa_edit|qa-private|127\.0\.0\.1|[0-9a-f]{64}/);
    // The blocked statement completed normally before its transaction rolled
    // back. Check the exact log line, not just the presence of an UPDATE.
    await holder.query('FLUSH SLOW LOGS');
    const snapshot=join(profile,'wait-snapshot.log');
    await copyFile(join(dataDir,'slow-test.log'),snapshot);
    const lines=(await readFile(snapshot,'utf8')).split(/\r?\n/);
    const writeLine=lines.findIndex(line=>line.startsWith("UPDATE qa_edit SET label='qa-private-waiter'"));
    assert.ok(writeLine>0);
    const header=lines.slice(0,writeLine).findLastIndex(line=>line.startsWith('# Query_time:'));
    assert.ok(header>=0 && Number(/^# Query_time:\s*(\S+)/.exec(lines[header])?.[1])>=5);
    const time=lines.slice(0,header).findLast(line=>line.startsWith('# Time: '));
    const stamp=new Date(time.slice(8)).toISOString();
    await desktop.evaluate(({dialog},file)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
    },snapshot);
    await dialog.getByLabel('慢日志时间范围').selectOption('1');
    await choice('核对同一时段慢日志').click();
    const log=page.getByRole('dialog',{name:'同一时段慢日志',exact:true});
    await button('选择慢日志文件',log).click();
    const match=log.getByRole('table',{name:'慢日志指纹'}).getByRole('row').filter({hasText:'UPDATE'})
      .filter({hasText:new RegExp('第\\s*'+(header+1)+'\\s*行')});
    await match.locator('time[datetime="'+stamp+'"]').first().waitFor();
    assert.doesNotMatch(await log.innerText(),/qa_edit|qa-private|wait-snapshot|127\.0\.0\.1|[0-9a-f]{64}/);
    await button('关闭日志',log).click();
    await choice('开始连续采样').waitFor();
    await dialog.getByRole('table',{name:'长事务'}).waitFor();
    console.log('PASS historical lock sample matched a completed UPDATE by timestamp and physical slow log line');
    await choice('返回最新').click();
    await choice('锁等待 0').waitFor();
    await choice('关闭诊断').click();
    assert.ok(await history()===before);
    assert.equal((await holder.query('SELECT label FROM qa_edit WHERE id=1'))[0][0].label,"Q'1; --");
    console.log('PASS packaged continuous sampling, real MySQL lock and release, historical blocker, unchanged row and history');
  } finally {
    waiter.destroy();
  }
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
  await page.keyboard.press('ControlOrMeta+a');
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
  if (candidates && process.env.CONNBASE_TEST_MYSQL_HOME) await temporaryWriteInPackage();
  assert.deepEqual(errors, []);
  console.log('PASS restart, saved connection, persisted data and SQL editor results');
} finally {
  await desktop?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
