// node scripts/verify-transfer-order-ui.mjs <win-unpacked/ConnBase.exe> <sqlite.cbp> [screenshot-directory]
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
const profile=await mkdtemp(join(temporaryRoot,'ConnBase-transfer-order-'));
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

  // Only the destination declares the FK. An alphabetical sort, a traversal
  // of source FKs or a replay in draft order would all choose the child first.
  const pathsDb={source:join(profile,'orders.sqlite'),target:join(profile,'archive.sqlite')};
  function seed(file,sql) {
    const db=new DatabaseSync(file);
    try { db.exec('PRAGMA foreign_keys=ON;'+sql); }
    finally { db.close(); }
  }
  seed(pathsDb.source,`
    CREATE TABLE orders_source(order_id INTEGER PRIMARY KEY, label TEXT NOT NULL);
    CREATE TABLE items_source(item_id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, sku TEXT NOT NULL);
    INSERT INTO orders_source VALUES(17,'演示订单');
    INSERT INTO items_source VALUES(100,999,'排除样本'),(101,17,'SKU-101'),(102,17,'SKU-102');`);
  seed(pathsDb.target,`
    CREATE TABLE archive_orders(id INTEGER PRIMARY KEY, label TEXT NOT NULL);
    CREATE TABLE archive_items(item_id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL, sku TEXT NOT NULL,
      FOREIGN KEY(parent_id) REFERENCES archive_orders(id));
    INSERT INTO archive_orders VALUES(8,'原有订单');`);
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
    const source=await create('订单来源',files.source,true);
    const target=await create('订单归档',files.target,false);
    return {source,target};
  },pathsDb);
  assert.notEqual(source.id,target.id);
  assert.equal(source.database,basename(pathsDb.source));
  assert.equal(target.database,basename(pathsDb.target));
  assert.deepEqual(source.tables,['items_source','orders_source']);
  assert.deepEqual(target.tables,['archive_items','archive_orders']);
  await page.reload();

  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  const field=(root,name)=>root.getByLabel(name,{exact:true});
  const single=page.getByRole('dialog',{name:'跨库传输',exact:true});
  const batch=page.getByRole('dialog',{name:'多表传输',exact:true});
  const click=name=>button(batch,name).click();
  const screenshot=async name=>{
    if (!evidence) return;
    await mkdir(evidence,{recursive:true});
    const png=await batch.screenshot({animations:'disabled',scale:'css'});
    await writeFile(join(evidence,name+'.png'),png,{flag:'wx'});
  };

  const parent='orders_source → archive_orders';
  const child='items_source → archive_items';
  const approve=field(batch,'确认逐表独立提交');
  const apply=button(batch,'确认追加 2 张表');
  const headings=batch.locator('strong').filter({hasText:/_source → archive_/});
  const prepare=async scope=>{
    await button(page,'跨库传输').click();
    if (scope==='matching') assert.equal(await field(single,'数据范围').inputValue(),'matching');
    else await single.getByText('范围 · 整表',{exact:true}).waitFor();
    await field(single,'目标连接').selectOption(target.id);
    await field(single,'目标库').selectOption(target.database);
    await field(single,'目标表').selectOption('archive_items');
    await field(single,'order_id 的目标字段').selectOption('parent_id');
    await button(single,'添加更多表').click();
    assert.ok(await button(batch,'预检批次').isDisabled());
    await field(batch,'新增源表').selectOption('orders_source');
    await field(batch,'新增目标表').selectOption('archive_orders');
    await click('读取字段');
    await field(batch,'order_id 的目标字段').selectOption('id');
    await click('加入批次');
  };

  // Order 999 is missing both in the target and in the incoming parent rows.
  // Reject the entire unfiltered batch before offering a review or any write.
  await field(page,'搜索数据源').fill('items_source');
  await page.getByRole('button',{name:/^打开 .*items_source$/}).click();
  const excluded=page.getByRole('cell',{name:'排除样本',exact:true});
  await excluded.waitFor();
  await prepare('table');
  assert.deepEqual(await headings.allTextContents(),['1. '+child,'2. '+parent]);
  assert.equal(await batch.getByText('整表',{exact:true}).count(),2);
  await click('预检批次');
  await batch.getByRole('alert').filter({hasText:/1 组父键无法匹配/}).waitFor();
  assert.doesNotMatch(await batch.innerText(),/999|排除样本|SKU-10[12]|演示订单|原有订单/);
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
  console.log('PASS missing parent blocked the entire batch, no row values, approval or file changes');

  // The remaining two children both reference the incoming order 17.
  await field(page,'WHERE').fill('item_id > 100');
  await button(page,'筛选').click();
  await excluded.waitFor({state:'hidden'});
  await page.getByRole('cell',{name:'SKU-101',exact:true}).waitFor();
  await prepare('matching');
  const order=async(first,second)=>{
    assert.deepEqual(await headings.allTextContents(),['1. '+first,'2. '+second]);
    assert.ok(await batch.getByText('WHERE item_id > 100',{exact:true}).isVisible());
  };
  await order(child,parent);
  await screenshot('draft');

  const preview=async()=>{
    await click('预检批次');
    await approve.waitFor();
    await order(parent,child);
    assert.match(await batch.innerText(),/批内父表\s+archive_orders/);
    assert.ok(await batch.getByText('已核对父键 2 次',{exact:true}).isVisible());
    assert.ok(!await approve.isChecked() && await apply.isDisabled());
    await unchanged();
  };
  await preview();
  await approve.check();
  assert.ok(await apply.isEnabled());
  await click('调整批次');
  await button(batch,'预检批次').waitFor();
  await order(child,parent);
  await preview();
  await screenshot('review');
  console.log('PASS child-first filter, reordered parent-first review, reset to original draft, fresh approval and zero writes');

  // Verify both preview samples follow the reordered mappings.
  const summaries=batch.getByText('字段映射与预览样本',{exact:true});
  await summaries.nth(0).click();
  await batch.getByText('"演示订单"',{exact:true}).waitFor();
  await summaries.nth(0).click();
  await summaries.nth(1).click();
  const samples=field(batch,'第 2 张表预览记录');
  assert.equal(await samples.locator('option').count(),2);
  const skus=[];
  for(const i of ['0','1']) {
    await samples.selectOption(i);
    skus.push(await batch.getByText(/^"SKU-10[12]"$/).textContent());
  }
  assert.deepEqual(skus.sort(),['"SKU-101"','"SKU-102"']);
  await summaries.nth(1).click();
  await approve.check();
  await unchanged();
  await apply.click();
  await batch.getByText('本次各表已完成校验，写入 3 行。',{exact:true}).waitFor();
  const results=batch.getByRole('table',{name:'传输结果',exact:true}).locator('tbody tr');
  assert.equal(await results.count(),2);
  for(const [i,label] of [parent,child].entries()) {
    const [pair,mode,status,count]=await results.nth(i).getByRole('cell').allTextContents();
    assert.equal(pair,label);
    assert.match(mode,/严格追加/);
    assert.equal(status,'已提交');
    assert.equal(count,(i+1)+' / '+(i+1));
  }
  await screenshot('success');

  const reportPath=join(profile,'transfer-checks.json');
  await desktop.evaluate(({dialog},filePath)=>{
    const original=dialog.showSaveDialog;
    dialog.showSaveDialog=async (_owner,options)=>{
      dialog.showSaveDialog=original;
      if(options.title!=='导出传输校验记录') throw Error('Unexpected native dialog');
      return {canceled:false,filePath};
    };
  },reportPath);
  await click('导出校验记录');
  await batch.getByText('已导出校验记录。',{exact:true}).waitFor();
  const report=JSON.parse(await readFile(reportPath,'utf8'));
  assert.equal(report.format,'connbase-transfer-checks');
  assert.equal(report.version,2);
  assert.ok(Number.isFinite(Date.parse(report.completedAt)));
  assert.deepEqual(Object.keys(report).sort(),['checks','completedAt','format','version']);
  assert.deepEqual(report.checks,['orders','items'].map((name,i)=>({
    sourceTable:name+'_source',targetTable:'archive_'+name,scope:i?'matching':'table',mode:'append',
    counts:{insert:i+1,update:0,skip:0,unchanged:0},expectedRows:i+1,verifiedRows:i+1,status:'committed',
  })));
  console.log('PASS matching sample values, committed parent then filtered child and exported exact value-free receipt');

  await click('关闭批次');
  await batch.waitFor({state:'hidden'});
  await page.evaluate(async ids=>{
    for(const id of ids) await window.nexusApi.connections.disconnect(id);
  },[target.id,source.id]);
  assert.deepEqual(await readFile(pathsDb.source),initialSource);
  const db=new DatabaseSync(pathsDb.target,{readOnly:true});
  try {
    const rows=sql=>db.prepare(sql).all().map(Object.values);
    assert.deepEqual(rows('PRAGMA quick_check'),[['ok']]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_check'),[]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_list(archive_items)'),
      [[0,0,'archive_orders','parent_id','id','NO ACTION','NO ACTION','NONE']]);
    assert.deepEqual(rows('SELECT * FROM archive_orders ORDER BY id'),[[8,'原有订单'],[17,'演示订单']]);
    assert.deepEqual(rows('SELECT * FROM archive_items ORDER BY item_id'),[[101,17,'SKU-101'],[102,17,'SKU-102']]);
  } finally { db.close(); }
  assert.deepEqual(errors,[]);
  console.log('PASS unchanged source, independent target records, preserved existing row, exact FK and file integrity');
} finally {
  try { await desktop?.close(); }
  finally {
    assert.equal(await realpath(profile),profile);
    assert.equal(dirname(profile),temporaryRoot);
    assert.ok(/^ConnBase-transfer-order-[a-zA-Z0-9]+$/.test(basename(profile)));
    await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
  }
}
