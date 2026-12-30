// node scripts/verify-transfer-tree-ui.mjs <win-unpacked/ConnBase.exe> <sqlite.cbp> [screenshot-directory]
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
const profile=await mkdtemp(join(temporaryRoot,'ConnBase-transfer-tree-'));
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

  // Only the target enforces parent_id. Reading in PK order returns the grandchild first.
  const pathsDb={source:join(profile,'folders.sqlite'),target:join(profile,'tree.sqlite')};
  function seed(file,sql) {
    const db=new DatabaseSync(file);
    try { db.exec('PRAGMA foreign_keys=ON;'+sql); }
    finally { db.close(); }
  }
  seed(pathsDb.source,`
    CREATE TABLE folder_source(id INTEGER PRIMARY KEY, parent_id INTEGER, label TEXT);
    INSERT INTO folder_source VALUES
      (1,999,'待归档'),(2,3,'草稿甲'),(3,2,'草稿乙'),
      (10,20,'安装指南'),(20,90,'使用文档'),(30,80,'发版记录'),(90,NULL,'项目资料');`);
  seed(pathsDb.target,`
    CREATE TABLE folder_tree(id INTEGER PRIMARY KEY, parent_id INTEGER, label TEXT,
      FOREIGN KEY(parent_id) REFERENCES folder_tree(id));
    INSERT INTO folder_tree VALUES(80,NULL,'历史版本');`);
  const initialSource=await readFile(pathsDb.source);
  const initialTarget=await readFile(pathsDb.target);
  const unchanged=async()=>{
    assert.deepEqual(await readFile(pathsDb.source),initialSource);
    assert.deepEqual(await readFile(pathsDb.target),initialTarget);
  };

  const {source,target}=await page.evaluate(async files=>{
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
    const source=await create('目录来源',files.source,true);
    const target=await create('目录归档',files.target,false);
    return {source,target};
  },pathsDb);
  assert.notEqual(source.id,target.id);
  assert.equal(source.database,basename(pathsDb.source));
  assert.equal(target.database,basename(pathsDb.target));
  assert.deepEqual(source.tables,['folder_source']);
  assert.deepEqual(target.tables,['folder_tree']);
  await page.reload();

  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  const field=(root,name)=>root.getByLabel(name,{exact:true});
  const single=page.getByRole('dialog',{name:'跨库传输',exact:true});
  const click=name=>button(single,name).click();
  const screenshot=async name=>{
    if (!evidence) return;
    const text=await single.innerText();
    assert.ok(!/[a-z]:[\\/]|\\\\|password|密码|ConnBase-transfer-tree-/i.test(text),'Unexpected private information in dialog');
    assert.equal(await single.locator('input[type=password]').count(),0);
    await mkdir(evidence,{recursive:true});
    const png=await single.screenshot({animations:'disabled',scale:'css'});
    await writeFile(join(evidence,name+'.png'),png,{flag:'wx'});
  };

  await field(page,'搜索数据源').fill('folder_source');
  await page.getByRole('button',{name:/^打开 .*folder_source$/}).click();
  const cell=name=>page.getByRole('cell',{name,exact:true});
  await cell('待归档').waitFor();
  await cell('草稿甲').waitFor();
  const preview=async (where,visible,excluded)=>{
    await field(page,'WHERE').fill(where);
    await button(page,'筛选').click();
    await cell(excluded).waitFor({state:'hidden'});
    await cell(visible).waitFor();
    await button(page,'跨库传输').click();
    assert.equal(await field(single,'数据范围').inputValue(),'matching');
    await single.getByText('WHERE '+where,{exact:true}).waitFor();
    await field(single,'目标连接').selectOption(target.id);
    await field(single,'目标库').selectOption(target.database);
    await field(single,'目标表').selectOption('folder_tree');
    assert.equal(await field(single,'写入策略').inputValue(),'append');
    for (const name of ['id','parent_id','label']) {
      assert.equal(await field(single,name+' 的目标字段').inputValue(),name);
    }
    await click('预览传输');
  };
  const blocked=async (reason,capture)=>{
    const error=single.getByRole('alert').filter({hasText:reason});
    await error.waitFor();
    assert.doesNotMatch(await error.innerText(),/999|待归档|草稿甲|草稿乙|安装指南|使用文档|发版记录|项目资料|历史版本/);
    assert.equal(await single.getByRole('checkbox').count(),0);
    assert.equal(await single.getByRole('button',{name:/^确认|^复核并生成报告/}).count(),0);
    assert.equal(await field(single,'预览记录').count(),0);
    await unchanged();
    if (capture) await screenshot('blocked');
    await click('取消');
    await single.waitFor({state:'hidden'});
  };
  // Isolate the missing key from the cycle so neither error can mask the other.
  await preview('id = 1','待归档','草稿甲');
  await blocked(/父键/,true);
  await preview('id >= 2','草稿甲','待归档');
  await blocked(/循环/,false);
  console.log('PASS missing parent and cycle independently rejected, no approval, value leak or file changes');

  // Four rows contain three references. One resolves against existing row 80.
  await preview('id >= 10','安装指南','草稿甲');
  const approve=field(single,'确认向目标表追加');
  const apply=button(single,'确认追加 4 行');
  await approve.waitFor();
  const review=await single.innerText();
  assert.match(review,/先写父行/);
  assert.match(review,/已核对父键 3 次/);
  for (const text of ['自引用 · 先写父行，再写子行','已核对父键 3 次']) {
    assert.ok(await single.getByText(text,{exact:true}).evaluate(node=>
      node.scrollHeight<=parseFloat(getComputedStyle(node).lineHeight)+1),'Split reference review');
  }
  assert.match(review,/预计写入 4 行/);
  assert.doesNotMatch(review,/999|待归档|草稿甲|草稿乙/);
  assert.ok(!await approve.isChecked() && await apply.isDisabled());
  await unchanged();
  await screenshot('review');

  const samples=field(single,'预览记录');
  assert.equal(await samples.locator('option').count(),4);
  const labels=[];
  for (const index of ['0','1','2','3']) {
    await samples.selectOption(index);
    labels.push(await single.getByText(/^"(安装指南|使用文档|发版记录|项目资料)"$/).textContent());
  }
  assert.deepEqual(labels.sort(),['"安装指南"','"使用文档"','"发版记录"','"项目资料"'].sort());
  await approve.check();
  assert.ok(await apply.isEnabled());
  await unchanged();
  await apply.click();
  await single.getByText(/^已追加 4 行至 .*目录归档.*tree\.sqlite.*folder_tree$/).waitFor();
  await screenshot('success');
  await click('返回表格');
  await single.waitFor({state:'hidden'});
  await page.evaluate(async ids=>{
    for(const id of ids) await window.nexusApi.connections.disconnect(id);
  },[target.id,source.id]);
  assert.deepEqual(await readFile(pathsDb.source),initialSource);
  const db=new DatabaseSync(pathsDb.target,{readOnly:true});
  try {
    const rows=sql=>db.prepare(sql).all().map(Object.values);
    assert.deepEqual(rows('PRAGMA quick_check'),[['ok']]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_check'),[]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_list(folder_tree)'),
      [[0,0,'folder_tree','parent_id','id','NO ACTION','NO ACTION','NONE']]);
    assert.deepEqual(rows('SELECT id,parent_id,label FROM folder_tree ORDER BY id'),[
      [10,20,'安装指南'],[20,90,'使用文档'],[30,80,'发版记录'],[80,null,'历史版本'],[90,null,'项目资料'],
    ]);
  } finally { db.close(); }
  assert.deepEqual(errors,[]);
  console.log('PASS four inserted folders, preserved existing root, exact self-reference and unchanged source');
} finally {
  try { await desktop?.close(); }
  finally {
    assert.equal(await realpath(profile),profile);
    assert.equal(dirname(profile),temporaryRoot);
    assert.ok(/^ConnBase-transfer-tree-[a-zA-Z0-9]+$/.test(basename(profile)));
    await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
  }
}
