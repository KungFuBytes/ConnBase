// node scripts/verify-transfer-recovery-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp> <new-screens-directory>
// Use the real signed SQLite package, one disposable profile and separate desktop processes.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';

assert.equal(process.platform,'win32');
assert.equal(process.argv.length,5,'Pass ConnBase.exe, sqlite.cbp and a new screenshot directory');
const executablePath=await realpath(resolve(process.argv[2]));
const plugin=await realpath(resolve(process.argv[3]));
const evidence=resolve(process.argv[4]);
assert.equal(basename(executablePath).toLowerCase(),'connbase.exe');
assert.equal(basename(dirname(executablePath)).toLowerCase(),'win-unpacked');
assert.equal(basename(plugin).toLowerCase(),'sqlite.cbp');
const digest=createHash('sha256').update(await readFile(plugin)).digest('hex');
const env={...process.env};
for(const key of Object.keys(env)) {
  if(/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}

const root=await realpath(tmpdir());
const profile=await mkdtemp(join(root,'ConnBase-transfer-recovery-'));
const source=join(profile,'shop.sqlite'),target=join(profile,'archive.sqlite');
const configs=[['订单来源',source,true],['订单归档',target,false]];
const names=['products','prices','orders'];
const pairs=names.map(name=>name+'_source → archive_'+name);
const errors=[];
let desktop,page;
const button=(box,name)=>box.getByRole('button',{name,exact:true});
const field=(box,name)=>box.getByLabel(name,{exact:true});
const dialog=name=>page.getByRole('dialog',{name,exact:true});
const table=(box,name)=>box.getByRole('table',{name,exact:true});
const headings=box=>box.locator('strong').filter({hasText:/_source → archive_/}).allTextContents();

function change(file,sql) {
  assert.ok(!desktop,'Only edit fixtures with the desktop closed');
  const db=new DatabaseSync(file);
  try {db.exec('PRAGMA foreign_keys=ON; BEGIN;'+sql+'COMMIT;');}
  finally {db.close();}
}

function seed() {
  change(source,
    'CREATE TABLE products_source(id INTEGER PRIMARY KEY,label TEXT NOT NULL);'+
    'CREATE TABLE prices_source(id INTEGER PRIMARY KEY,price INTEGER NOT NULL);'+
    'CREATE TABLE orders_source(id INTEGER PRIMARY KEY,product_id INTEGER NOT NULL,note TEXT NOT NULL);'+
    "INSERT INTO products_source VALUES(10,'演示商品');"+
    'INSERT INTO prices_source VALUES(11,30),(12,-1);'+
    "INSERT INTO orders_source VALUES(21,10,'首次订单');");
  // Strict append preflights primary keys. The second table reaches its real
  // target CHECK at write time and must roll back even its valid first row.
  change(target,
    'CREATE TABLE archive_products(id INTEGER PRIMARY KEY,label TEXT NOT NULL);'+
    'CREATE TABLE archive_prices(id INTEGER PRIMARY KEY,price INTEGER NOT NULL CHECK(price>=0));'+
    'CREATE TABLE archive_orders(id INTEGER PRIMARY KEY,product_id INTEGER NOT NULL REFERENCES archive_products(id),memo TEXT NOT NULL);'+
    "INSERT INTO archive_products VALUES(1,'已有商品');"+
    'INSERT INTO archive_prices VALUES(1,5);'+
    "INSERT INTO archive_orders VALUES(1,1,'已有订单');");
}

function checkTarget(done) {
  const db=new DatabaseSync(target,{readOnly:true});
  try {
    const rows=name=>db.prepare('SELECT * FROM archive_'+name+' ORDER BY id').all().map(Object.values);
    assert.deepEqual(rows('products'),[[1,'已有商品'],[10,'演示商品']]);
    assert.deepEqual(rows('prices'),[[1,5]]);
    assert.deepEqual(rows('orders'),[[1,1,'已有订单'],...(done?[[21,10,'首次订单'],[22,10,'新增订单']]:[])]);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');
  } finally {db.close();}
}

async function unchanged(path,before) {
  assert.ok(before.equals(await readFile(path)),basename(path)+' changed unexpectedly');
}

async function capture(box,name) {
  const text=await box.innerText();
  assert.ok(!/密码|password|\b[a-z]:[\\/]|ConnBase-transfer-recovery-/i.test(text));
  assert.equal(await box.locator('[type=password]').count(),0);
  const png=await box.screenshot({animations:'disabled',scale:'css'});
  await writeFile(join(evidence,name+'.png'),png,{flag:'wx'});
}

async function launch() {
  desktop=await _electron.launch({executablePath,cwd:profile,env,timeout:45000,
    args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  page=await desktop.firstWindow({timeout:45000});
  const paths=await desktop.evaluate(({app})=>({
    packaged:app.isPackaged,exe:app.getPath('exe'),data:app.getPath('userData'),
    argument:app.commandLine.getSwitchValue('user-data-dir'),
  }));
  assert.ok(paths.packaged);
  assert.equal(await realpath(paths.exe),executablePath);
  assert.equal(await realpath(paths.data),profile);
  assert.equal(await realpath(paths.argument),profile);
  page.on('pageerror',error=>errors.push(error.name));
  page.setDefaultTimeout(45000);
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor();
  assert.equal(fileURLToPath(page.url()),join(dirname(executablePath),'resources','app.asar','dist','index.html'));
}

async function close() {
  await desktop.close();
  desktop=undefined;
}

async function install() {
  assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),0);
  await desktop.evaluate(({dialog},file)=>{
    const open=dialog.showOpenDialog;
    dialog.showOpenDialog=async()=>{dialog.showOpenDialog=open;return {canceled:false,filePaths:[file]};};
  },plugin);
  const ids=await page.evaluate(async({configs,digest})=>{
    const {tools,connections}=window.nexusApi;
    const preview=await tools.preview();
    if(preview.tool.id!=='drivers.sqlite' || preview.packageHash!==digest)throw Error('Unexpected package');
    const driver=(await tools.install(preview.token)).find(t=>t.id==='drivers.sqlite');
    if(!driver?.enabled || !['sql.stream-rows','sql.committed-stream','sql.verified-append']
      .every(cap=>driver.connector.profile.capabilities.includes(cap)))throw Error('SQLite transfer unavailable');
    const proof=await tools.verifyPackage(driver.id,driver.version);
    if(!proof.signed || proof.sha256!==digest)throw Error('Unverified SQLite package');
    const now=new Date().toISOString(),ids=[];
    for(const [name,filePath,readOnly] of configs) {
      const saved=await connections.save({
        id:crypto.randomUUID(),name,filePath,readOnly,type:'sqlite',env:'local',
        connectorId:driver.id,connectorSource:'local',host:'localhost',port:0,
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
      });
      ids.push(saved.id);
    }
    return ids;
  },{configs,digest});
  assert.notEqual(ids[0],ids[1]);
  await page.reload();
  return ids;
}

async function connect(ids) {
  const saved=await page.evaluate(async ids=>{
    const {connections}=await window.nexusApi.connections.list();
    if(connections.length!==2)throw Error('Unexpected saved profile');
    return ids.map(id=>{
      const item=connections.find(c=>c.id===id);
      if(item?.type!=='sqlite' || item.connectorId!=='drivers.sqlite')throw Error('Unexpected connector');
      return [item.name,item.filePath,item.readOnly];
    });
  },ids);
  assert.deepEqual(saved,configs);
  for(const [name] of configs) {
    const row=page.locator('.cb-saved > .cb-row').filter({hasText:name});
    await button(row,'连接').click();
    await button(row,'已连接').waitFor();
  }
}

async function checkRows(box,title,expected) {
  const rows=table(box,title).locator('tbody tr');
  await rows.first().waitFor();
  assert.equal(await rows.count(),expected.length);
  for(const [i,[pair,status,count]] of expected.entries()) {
    const cells=await rows.nth(i).getByRole('cell').allTextContents();
    assert.equal(cells[0],pair);
    assert.match(cells[1],/严格追加/);
    assert.equal(cells[2],status);
    if(count)assert.equal(cells[3],count);
  }
}

async function interrupt(targetId) {
  const before=await readFile(target);
  await field(page,'搜索数据源').fill('products_source');
  await page.getByRole('button',{name:/^打开 .*products_source$/}).click();
  await page.getByRole('cell',{name:'演示商品',exact:true}).waitFor();
  await button(page,'跨库传输').click();
  const single=dialog('跨库传输'),batch=dialog('多表传输');
  await field(single,'目标连接').selectOption(targetId);
  await field(single,'目标库').selectOption(basename(target));
  await field(single,'目标表').selectOption('archive_products');
  await button(single,'添加更多表').click();
  for(const name of names.slice(1)) {
    await field(batch,'新增源表').selectOption(name+'_source');
    await field(batch,'新增目标表').selectOption('archive_'+name);
    await button(batch,'读取字段').click();
    if(name==='orders')await field(batch,'note 的目标字段').selectOption('memo');
    await button(batch,'加入批次').click();
  }
  const save=field(batch,'在本机加密保存续做记录');
  assert.ok(!await save.isChecked());
  await save.check();
  await button(batch,'预检批次').click();
  const approve=field(batch,'确认逐表独立提交');
  await approve.waitFor();
  assert.deepEqual(await headings(batch),pairs.map((pair,i)=>(i+1)+'. '+pair));
  const commit=button(batch,'确认追加 3 张表');
  assert.ok(await save.isChecked() && !await approve.isChecked() && await commit.isDisabled());
  await unchanged(target,before);
  await approve.check();
  await commit.click();
  await checkRows(batch,'传输结果',[
    [pairs[0],'已提交','1 / 1'],[pairs[1],'失败','— / 2'],[pairs[2],'未执行','— / 1'],
  ]);
  await batch.getByText(/续做记录已加密保存在本机/).waitFor();
  await capture(batch,'interrupted');
  checkTarget(false);
  await button(batch,'关闭批次').click();
  await batch.waitFor({state:'hidden'});
}

async function history() {
  await page.getByTitle('查询与工具历史',{exact:true}).click();
  await button(page,'恢复多表传输').click();
  const list=dialog('恢复多表传输');
  await list.waitFor();
  return list;
}

async function checkHistory(list,done=false) {
  const card=list.getByRole('region',{name:'传输记录 1',exact:true});
  await card.waitFor();
  await list.getByText('正在核对续做记录…',{exact:true}).waitFor({state:'hidden'});
  assert.equal(await list.getByRole('table',{name:'批次执行状态'}).count(),1);
  await checkRows(card,'批次执行状态',[
    [pairs[0],'已提交'],[pairs[1],'失败'],[pairs[2],done?'已提交':'未执行'],
  ]);
  assert.doesNotMatch(await card.innerText(),/演示商品|首次订单|新增订单/);
}

async function resume(ids,before) {
  const list=await history();
  const open=button(list,'核对未执行表');
  await checkHistory(list);
  await list.getByText('请先连接来源和目标库。',{exact:true}).waitFor();
  assert.ok(await open.isDisabled());
  await capture(list,'disconnected');
  await button(list,'返回历史').click();
  await list.waitFor({state:'hidden'});
  await connect(ids);
  await history();
  await checkHistory(list);
  assert.ok(await open.isEnabled());
  await capture(list,'recovery');
  await unchanged(target,before);

  const batch=dialog('续做多表传输');
  const approve=field(batch,'确认逐表独立提交');
  const commit=button(batch,'确认追加 1 张表');
  async function preflight() {
    await open.click();
    const preview=button(batch,'重新预检 1 张未执行表');
    await preview.waitFor();
    assert.deepEqual(await headings(batch),['1. '+pairs[2]]);
    assert.equal(await commit.count(),0);
    assert.equal(await field(batch,'新增源表').count(),0);
    await preview.click();
    await approve.waitFor();
    assert.ok(!await approve.isChecked() && await commit.isDisabled());
    assert.deepEqual(await headings(batch),['1. '+pairs[2]]);
    await batch.getByText('整表 · 2 行',{exact:true}).waitFor();
    assert.match(await batch.innerText(),/批外父表\s+"main"\."archive_products"/);
    await unchanged(target,before);
  }

  // Closing an approved preview before clicking commit must not consume the
  // saved record or authorize writes in the next dialog.
  await preflight();
  await approve.check();
  assert.ok(await commit.isEnabled());
  await button(batch,'关闭批次').click();
  await checkHistory(list);
  await preflight();
  await batch.getByText('字段映射与预览样本',{exact:true}).click();
  const sample=field(batch,'第 1 张表预览记录');
  assert.equal(await sample.locator('option').count(),2);
  const notes=[];
  for(const index of ['0','1']) {
    await sample.selectOption(index);
    const mapped=table(batch,'字段与行值预览').getByRole('row').filter({hasText:'note → memo'});
    notes.push(await mapped.getByRole('cell').last().innerText());
  }
  assert.deepEqual(notes.sort(),['"首次订单"','"新增订单"'].sort());
  await capture(batch,'preview');
  await approve.check();
  await unchanged(target,before);
  await commit.click();
  await batch.getByText('本次各表已完成校验，写入 2 行。',{exact:true}).waitFor();
  await checkRows(batch,'传输结果',[[pairs[2],'已提交','2 / 2']]);
  checkTarget(true);
  await capture(batch,'success');
  await button(batch,'关闭批次').click();

  // The failed table stays available for manual inspection. No table may be replayed.
  await list.getByText('没有可续做的表，请回查传输结果。',{exact:true}).waitFor();
  await checkHistory(list,true);
  assert.ok(await open.isDisabled());
  await capture(list,'retained');
  const completed=await readFile(target);
  await button(list,'移除记录').click();
  await button(list,'取消移除').click();
  await checkHistory(list,true);
  await button(list,'移除记录').click();
  await button(list,'确认移除记录').click();
  await list.getByText('暂无续做记录。',{exact:true}).waitFor();
  await button(list,'返回历史').click();
  await list.waitFor({state:'hidden'});
  await unchanged(target,completed);
  return completed;
}

try {
  assert.equal(dirname(profile),root);
  assert.equal(await realpath(profile),profile);
  await mkdir(evidence,{recursive:true});
  seed();
  const original=await readFile(source);
  await launch();
  const ids=await install();
  await connect(ids);
  await interrupt(ids[1]);
  await close();
  await unchanged(source,original);
  checkTarget(false);
  const interrupted=await readFile(target);
  const disk=await readFile(join(profile,'nexusdb-store.json'),'utf8');
  const sealed=JSON.parse(disk);
  assert.ok(sealed.version===2 && sealed.payload && sealed.wrappedKey);
  assert.ok(!/transferRecoveries|orders_source|archive_orders|订单归档|首次订单/.test(disk),'Plaintext batch details in workspace');
  console.log('PASS committed products, rolled back prices on CHECK, orders not started, workspace sealed');

  // Repair the failed input to make an accidental replay observable. Only
  // orders may resume, and their preview must include the new source row.
  change(source,"UPDATE prices_source SET price=15 WHERE id=12; INSERT INTO orders_source VALUES(22,10,'新增订单');");
  const revised=await readFile(source);
  await launch();
  const completed=await resume(ids,interrupted);
  await close();
  console.log('PASS reconnected, rechecked parent keys, fresh two-row preview, explicit approval, no replay');

  await launch();
  const empty=await history();
  await empty.getByText('暂无续做记录。',{exact:true}).waitFor();
  assert.equal(await table(empty,'批次执行状态').count(),0);
  await close();
  await unchanged(source,revised);
  await unchanged(target,completed);
  checkTarget(true);
  assert.deepEqual(errors,[]);
  console.log('PASS manual removal persisted after another restart, both databases verified independently');
} finally {
  try {await desktop?.close();}
  finally {
    assert.equal(await realpath(profile),profile);
    assert.equal(dirname(profile),root);
    assert.match(basename(profile),/^ConnBase-transfer-recovery-[a-zA-Z0-9]+$/);
    await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
  }
}
