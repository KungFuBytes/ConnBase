// node scripts/verify-transfer-mutual-ui.mjs <win-unpacked/ConnBase.exe> <sqlite.cbp> [screenshot-directory]
// Real packaged Electron, signed SQLite connector and UI. Never use an existing profile.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';

assert.equal(process.platform,'win32');
assert.ok([4,5].includes(process.argv.length),'Pass win-unpacked/ConnBase.exe and sqlite.cbp, optionally a screenshot directory');
const evidence=process.argv[4] && resolve(process.argv[4]);
const executablePath=await realpath(resolve(process.argv[2]));
const plugin=await realpath(resolve(process.argv[3]));
assert.equal(basename(executablePath).toLowerCase(),'connbase.exe');
assert.equal(basename(dirname(executablePath)).toLowerCase(),'win-unpacked');
assert.equal(basename(plugin).toLowerCase(),'sqlite.cbp');
const digest=createHash('sha256').update(await readFile(plugin)).digest('hex');
const env={...process.env};
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}

const temporaryRoot=await realpath(tmpdir());
const profile=await mkdtemp(join(temporaryRoot,'ConnBase-transfer-mutual-'));
assert.equal(dirname(profile),temporaryRoot);
assert.equal(await realpath(profile),profile);
let desktop;
try {
  desktop=await _electron.launch({
    executablePath, cwd:profile, env, timeout:45000,
    args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  const page=await desktop.firstWindow({timeout:45000});
  const paths=await desktop.evaluate(({app})=>({
    profile:app.getPath('userData'), argument:app.commandLine.getSwitchValue('user-data-dir'),
    exe:app.getPath('exe'), packaged:app.isPackaged,
  }));
  assert.ok(paths.packaged);
  assert.equal(await realpath(paths.profile),profile);
  assert.equal(await realpath(paths.argument),profile);
  assert.equal(await realpath(paths.exe),executablePath);
  console.log('PASS packaged executable and isolated temporary profile verified');
  await page.context().setOffline(true);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(45000);
  await page.getByText('连接工作台',{exact:true}).waitFor();
  assert.equal(fileURLToPath(page.url()),join(dirname(executablePath),'resources','app.asar','dist','index.html'));
  assert.equal(await page.evaluate(async()=> (await window.nexusApi.connections.list()).connections.length),0);

  // Supply one path to the native file picker. Installation, verification and all
  // data transfer steps go through the packaged application's own code.
  await desktop.evaluate(({dialog},file)=>{
    const original=dialog.showOpenDialog;
    dialog.showOpenDialog=async()=>{
      dialog.showOpenDialog=original;
      return {canceled:false,filePaths:[file]};
    };
  },plugin);
  const receipt=await page.evaluate(async()=>{
    const {tools}=window.nexusApi;
    const preview=await tools.preview();
    const toolsAfterInstall=await tools.install(preview.token);
    const driver=toolsAfterInstall.find(t=>t.id==='drivers.sqlite');
    if (!driver?.enabled || !['sql.stream-rows','sql.committed-stream','sql.verified-append'].every(c=>driver.connector.profile.capabilities.includes(c)))
      throw Error('SQLite transfer capability unavailable');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS SQLite',receipt.version,'verified signature, package digest and transfer capabilities');

  // Two destinations share the same circular schema. Only company.sqlite
  // contains an existing manager, who is not part of the filtered staff import.
  const pathsDb={source:join(profile,'org.sqlite'),empty:join(profile,'empty.sqlite'),target:join(profile,'company.sqlite')};
  function seed(file,sql) {
    const db=new DatabaseSync(file);
    try { db.exec('PRAGMA foreign_keys=ON;'+sql); }
    finally { db.close(); }
  }
  seed(pathsDb.source,`
    CREATE TABLE staff_source(id INTEGER PRIMARY KEY, dept_id INTEGER, name TEXT);
    CREATE TABLE dept_source(id INTEGER PRIMARY KEY, manager_id INTEGER, name TEXT);
    INSERT INTO staff_source VALUES(1,10,'负责人'),(2,10,'开发工程师'),(3,10,'测试工程师');
    INSERT INTO dept_source VALUES(10,1,'研发部');`);
  const schema=`
    CREATE TABLE staff_archive(id INTEGER PRIMARY KEY, dept_id INTEGER, name TEXT,
      FOREIGN KEY(dept_id) REFERENCES dept_archive(id));
    CREATE TABLE dept_archive(id INTEGER PRIMARY KEY, manager_id INTEGER, name TEXT,
      FOREIGN KEY(manager_id) REFERENCES staff_archive(id));`;
  seed(pathsDb.empty,schema);
  seed(pathsDb.target,schema+"INSERT INTO staff_archive VALUES(1,NULL,'负责人');");
  const initialSource=await readFile(pathsDb.source);
  const initialEmpty=await readFile(pathsDb.empty);
  const initialTarget=await readFile(pathsDb.target);
  const unchanged=async()=>{
    assert.deepEqual(await readFile(pathsDb.source),initialSource);
    assert.deepEqual(await readFile(pathsDb.empty),initialEmpty);
    assert.deepEqual(await readFile(pathsDb.target),initialTarget);
  };

  const {source,empty,target}=await page.evaluate(async files=>{
    const {connections,sql}=window.nexusApi;
    async function create(name,filePath,readOnly) {
      const now=new Date().toISOString();
      const cfg=await connections.save({
        id:crypto.randomUUID(),type:'sqlite',env:'local',name,filePath,
        connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly,
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
      });
      if (cfg.filePath!==filePath || cfg.type!=='sqlite') throw Error('Unexpected fixture target');
      const connected=await connections.connect(cfg.id);
      if (connected.status!=='connected') throw Error('Unable to open local fixture');
      const {databases}=await sql.getSchemaTree(cfg.id);
      if (databases.length!==1) throw Error('Ambiguous SQLite database');
      return {id:cfg.id,database:databases[0].name,tables:databases[0].tables.map(t=>t.name)};
    }
    const source=await create('组织来源',files.source,true);
    const empty=await create('空白组织',files.empty,false);
    const target=await create('组织归档',files.target,false);
    return {source,empty,target};
  },pathsDb);
  assert.equal(new Set([source.id,empty.id,target.id]).size,3);
  for (const [key,connection] of Object.entries({source,empty,target})) {
    assert.equal(connection.database,basename(pathsDb[key]));
    assert.deepEqual(connection.tables,key==='source'?['dept_source','staff_source']:['dept_archive','staff_archive']);
  }
  await page.reload();

  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  const field=(root,name)=>root.getByLabel(name,{exact:true});
  const single=page.getByRole('dialog',{name:'跨库传输',exact:true});
  const batch=page.getByRole('dialog',{name:'多表传输',exact:true});
  const click=name=>button(batch,name).click();
  const screenshot=async name=>{
    if (!evidence) return;
    assert.ok(!/[a-z]:[\\/]|\\\\|password|密码|ConnBase-transfer-mutual-/i.test(await batch.innerText()),
      'Unexpected private information in batch');
    assert.equal(await batch.locator('input[type=password]').count(),0);
    await mkdir(evidence,{recursive:true});
    const png=await batch.screenshot({animations:'disabled',scale:'css'});
    await writeFile(join(evidence,name+'.png'),png,{flag:'wx'});
  };

  const staff='staff_source → staff_archive';
  const department='dept_source → dept_archive';
  const approve=field(batch,'确认逐表独立提交');
  const apply=button(batch,'确认追加 2 张表');
  const headings=batch.locator('strong').filter({hasText:/_source → \w+_archive/});
  const where=batch.getByText('WHERE id > 1',{exact:true});
  const prepare=async (destination,filtered)=>{
    await button(page,'跨库传输').click();
    if (filtered) assert.equal(await field(single,'数据范围').inputValue(),'matching');
    else await single.getByText('范围 · 整表',{exact:true}).waitFor();
    await field(single,'目标连接').selectOption(destination.id);
    await field(single,'目标库').selectOption(destination.database);
    await field(single,'目标表').selectOption('staff_archive');
    assert.equal(await field(single,'dept_id 的目标字段').inputValue(),'dept_id');
    await button(single,'添加更多表').click();
    await field(batch,'新增源表').selectOption('dept_source');
    await field(batch,'新增目标表').selectOption('dept_archive');
    await click('读取字段');
    assert.equal(await field(batch,'manager_id 的目标字段').inputValue(),'manager_id');
    await click('加入批次');
    assert.deepEqual(await headings.allTextContents(),['1. '+staff,'2. '+department]);
    assert.equal(await batch.getByText('整表',{exact:true}).count(),filtered?1:2);
    assert.equal(await where.count(),filtered?1:0);
    await unchanged();
  };

  // Both tables would need a newly inserted row from the other table.
  await field(page,'搜索数据源').fill('staff_source');
  await page.getByRole('button',{name:/^打开 .*staff_source$/}).click();
  const manager=page.getByRole('cell',{name:'负责人',exact:true});
  await manager.waitFor();
  await prepare(empty,false);
  await click('预检批次');
  await batch.getByRole('alert').filter({hasText:/循环/}).waitFor();
  assert.doesNotMatch(await batch.innerText(),/负责人|研发部|开发工程师|测试工程师/);
  assert.equal(await batch.getByRole('checkbox').count(),2);
  assert.equal(await field(batch,'整批事务').isChecked(),false);
  assert.equal(await field(batch,'在本机加密保存续做记录').isChecked(),false);
  assert.equal(await batch.getByRole('checkbox',{name:/^确认/}).count(),0);
  assert.equal(await batch.getByRole('button',{name:/^确认|^复核并生成报告/}).count(),0);
  assert.equal(await batch.getByText('字段映射与预览样本',{exact:true}).count(),0);
  await unchanged();
  await screenshot('blocked');
  await click('关闭批次');
  await batch.waitFor({state:'hidden'});
  console.log('PASS actual circular dependency blocked before approval, no samples, no writes to either destination');

  // The department manager is already present in company.sqlite. The two
  // incoming staff rows still need department 10 to be committed first.
  await field(page,'WHERE').fill('id > 1');
  await button(page,'筛选').click();
  await manager.waitFor({state:'hidden'});
  await page.getByRole('cell',{name:'开发工程师',exact:true}).waitFor();
  await prepare(target,true);
  await click('预检批次');
  await approve.waitFor();
  assert.deepEqual(await headings.allTextContents(),['1. '+department,'2. '+staff]);
  assert.ok(await where.isVisible());
  const review=await batch.innerText();
  assert.match(review,/无需等待的批内父表\s+staff_archive/);
  assert.match(review,/需先处理的批内父表\s+dept_archive/);
  assert.deepEqual(await batch.getByText(/^已核对父键 \d+ 次$/).allTextContents(),['已核对父键 1 次','已核对父键 2 次']);
  assert.ok(!await approve.isChecked() && await apply.isDisabled());
  await unchanged();
  await screenshot('review');

  const summaries=batch.getByText('字段映射与预览样本',{exact:true});
  await summaries.nth(0).click();
  await batch.getByText('"研发部"',{exact:true}).waitFor();
  await summaries.nth(0).click();
  await summaries.nth(1).click();
  const samples=field(batch,'第 2 张表预览记录');
  assert.equal(await samples.locator('option').count(),2);
  await batch.getByText('"开发工程师"',{exact:true}).waitFor();
  await samples.selectOption('1');
  await batch.getByText('"测试工程师"',{exact:true}).waitFor();
  await summaries.nth(1).click();
  await approve.check();
  assert.ok(await apply.isEnabled());
  await unchanged();
  await apply.click();
  await batch.getByText('本次各表已完成校验，写入 3 行。',{exact:true}).waitFor();
  const results=batch.getByRole('table',{name:'传输结果',exact:true}).locator('tbody tr');
  assert.equal(await results.count(),2);
  for(const [i,label] of [department,staff].entries()) {
    const [pair,mode,status,count]=await results.nth(i).getByRole('cell').allTextContents();
    assert.equal(pair,label);
    assert.match(mode,/严格追加/);
    assert.equal(status,'已提交');
    assert.equal(count,(i+1)+' / '+(i+1));
  }
  await screenshot('success');

  await click('关闭批次');
  await batch.waitFor({state:'hidden'});
  await page.evaluate(async ids=>{
    for (const id of ids) await window.nexusApi.connections.disconnect(id);
  },[target.id,empty.id,source.id]);
  assert.deepEqual(await readFile(pathsDb.source),initialSource);
  assert.deepEqual(await readFile(pathsDb.empty),initialEmpty);
  const db=new DatabaseSync(pathsDb.target,{readOnly:true});
  try {
    const rows=sql=>db.prepare(sql).all().map(Object.values);
    assert.deepEqual(rows('PRAGMA quick_check'),[['ok']]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_check'),[]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_list(staff_archive)'),
      [[0,0,'dept_archive','dept_id','id','NO ACTION','NO ACTION','NONE']]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_list(dept_archive)'),
      [[0,0,'staff_archive','manager_id','id','NO ACTION','NO ACTION','NONE']]);
    assert.deepEqual(rows('SELECT * FROM dept_archive ORDER BY id'),[[10,1,'研发部']]);
    assert.deepEqual(rows('SELECT * FROM staff_archive ORDER BY id'),
      [[1,null,'负责人'],[2,10,'开发工程师'],[3,10,'测试工程师']]);
  } finally { db.close(); }
  assert.deepEqual(errors,[]);
  console.log('PASS existing manager preserved, department committed before filtered staff, both FKs and all files verified');
} finally {
  try { await desktop?.close(); }
  finally {
    assert.equal(await realpath(profile),profile);
    assert.equal(dirname(profile),temporaryRoot);
    assert.ok(/^ConnBase-transfer-mutual-[a-zA-Z0-9]+$/.test(basename(profile)));
    await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
  }
}
