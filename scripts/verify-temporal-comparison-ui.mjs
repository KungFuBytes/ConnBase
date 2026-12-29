// node scripts/verify-temporal-comparison-ui.mjs <win-unpacked/ConnBase.exe> <signed mysql.cbp> [screenshot-directory]
// Requires CONNBASE_TEST_MYSQL_HOME and OpenSSL (PATH or CONNBASE_TEST_OPENSSL).
// A fresh MySQL 8 data directory and a fresh desktop profile are the only allowed targets.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createConnection} from 'mysql2/promise';
import {_electron} from 'playwright';
import {startIsolatedMysql} from '../tests/fixtures/isolatedMysql.mjs';

assert.equal(process.platform,'win32');
assert.ok([4,5].includes(process.argv.length) && process.env.CONNBASE_TEST_MYSQL_HOME,
  'Set CONNBASE_TEST_MYSQL_HOME and pass ConnBase.exe, mysql.cbp and optionally a screenshot directory');
const executablePath=await realpath(resolve(process.argv[2]));
const plugin=await realpath(resolve(process.argv[3]));
const evidence=process.argv[4] && resolve(process.argv[4]);
assert.equal(basename(executablePath).toLowerCase(),'connbase.exe');
assert.equal(basename(dirname(executablePath)).toLowerCase(),'win-unpacked');
assert.equal(basename(plugin).toLowerCase(),'mysql.cbp');
const digest=createHash('sha256').update(await readFile(plugin)).digest('hex');
const env={...process.env};
for(const key of Object.keys(env)) {
  if(/^(CONNBASE_|NEXUS_|DEEPSEEK_|MYSQL|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}
const root=await realpath(tmpdir());
const profile=await mkdtemp(join(root,'ConnBase-temporal-ui-'));
const errors=[];
let desktop,page,fixture,observer;

async function launch() {
  assert.equal(dirname(profile),root);
  assert.equal(await realpath(profile),profile);
  desktop=await _electron.launch({executablePath,cwd:profile,env,timeout:45000,
    args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  const paths=await desktop.evaluate(({app})=>{
    globalThis.fetch=async()=>{throw Error('Offline verification');};
    return {packaged:app.isPackaged,exe:app.getPath('exe'),data:app.getPath('userData')};
  });
  assert.ok(paths.packaged);
  assert.equal(await realpath(paths.exe),executablePath);
  assert.equal(await realpath(paths.data),profile);
  page=await desktop.firstWindow({timeout:45000});
  page.on('pageerror',error=>errors.push(error.name));
  page.setDefaultTimeout(45000);
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor();
  assert.equal(fileURLToPath(page.url()),join(dirname(executablePath),'resources','app.asar','dist','index.html'));
  assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),0);
  await desktop.evaluate(({dialog},file)=>{
    const open=dialog.showOpenDialog;
    dialog.showOpenDialog=async()=>{dialog.showOpenDialog=open;return {canceled:false,filePaths:[file]};};
  },plugin);
  const receipt=await page.evaluate(async digest=>{
    const {tools}=window.nexusApi;
    const preview=await tools.preview();
    if(preview.tool.id!=='drivers.mysql' || preview.packageHash!==digest) throw Error('Unexpected package');
    const installed=await tools.install(preview.token);
    const driver=installed.find(item=>item.id==='drivers.mysql');
    if(!driver?.enabled || driver.connector?.driver!=='mysql') throw Error('MySQL connector unavailable');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {signed,sha256,version:driver.version};
  },digest);
  assert.ok(receipt.signed && receipt.sha256===digest);
  console.log('PASS packaged app, empty profile and signed MySQL connector',receipt.version);
}

// ID 2 differs by only one microsecond. ID 3 is the only approved write.
const ms=[
  [1,'2024-02-29 23:59:59.123','同一时刻'],[2,'2025-01-01 00:00:00.012','保留微秒'],
  [3,'2025-05-18 12:14:15.007','调整时间'],[4,null,'尚未发生'],
];
const us=[
  [1,'2024-02-29 23:59:59.123000','同一时刻'],[2,'2025-01-01 00:00:00.012001','保留微秒'],
  [3,'2025-05-18 12:14:15.321000','调整时间'],[4,null,'尚未发生'],
];
const proposed='2025-05-18 12:14:15.007000';
async function readback(committed=false) {
  // mysql2 text protocol with dateStrings avoids JS Date millisecond truncation.
  const rows=async sql=>(await observer.query(sql))[0].map(Object.values);
  assert.deepEqual(await rows('SELECT id,event_ms,note FROM clock_source ORDER BY id'),ms);
  const expected=structuredClone(us);
  if(committed) expected[2][1]=proposed;
  assert.deepEqual(await rows('SELECT id,event_us,note FROM clock_target ORDER BY id'),expected);
  assert.deepEqual(await rows('SELECT id,MICROSECOND(event_us) FROM clock_target WHERE id IN (2,3) ORDER BY id'),
    [[2,12001],[3,committed?7000:321000]]);
}

async function setup() {
  fixture=await startIsolatedMysql({activity:true,logging:false,binlogTls:true});
  const {options,caPath}=fixture;
  assert.ok(options.host==='127.0.0.1' && options.database==='shop' && options.user==='cb_test');
  observer=await createConnection({...options,dateStrings:true,
    ssl:{ca:await readFile(caPath,'utf8'),rejectUnauthorized:true,verifyIdentity:true}});
  const [[identity]]=await observer.query('SELECT @@datadir AS path');
  assert.equal(await realpath(identity.path),await realpath(fixture.dataDir));
  await observer.query('CREATE TABLE clock_source(id INT PRIMARY KEY,event_ms DATETIME(3),note VARCHAR(32)) ENGINE=InnoDB');
  await observer.query('CREATE TABLE clock_target(id INT PRIMARY KEY,event_us DATETIME(6),note VARCHAR(32)) ENGINE=InnoDB');
  await observer.query('INSERT INTO clock_source VALUES ?',[ms]);
  await observer.query('INSERT INTO clock_target VALUES ?',[us]);
  await readback();
  const id=await page.evaluate(async({options,caPath})=>{
    const {connections}=window.nexusApi;
    const id=crypto.randomUUID(),now=new Date().toISOString();
    const saved=await connections.save({
      id,name:'事件时间对比',connectorId:'drivers.mysql',connectorSource:'local',type:'mysql',env:'local',
      host:options.host,port:options.port,username:options.user,password:options.password,database:options.database,
      readOnly:false,ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:true,rejectUnauthorized:true,caPath},createdAt:now,updatedAt:now,
    });
    if(saved.id!==id || saved.password || (await connections.connect(id)).status!=='connected')
      throw Error('Isolated TLS connection failed');
    return id;
  },{options,caPath}).catch(()=>{throw Error('Could not save and connect the temporary MySQL profile');});
  await page.reload();
  return id;
}

async function verify(id) {
  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  const choose=page.getByRole('dialog',{name:'对比表数据',exact:true});
  const dialog=page.getByRole('dialog',{name:'大表全量对比',exact:true});
  const click=name=>button(dialog,name).click();
  const field=name=>dialog.getByLabel(name,{exact:true});
  async function capture(name) {
    if(!evidence)return;
    const text=await dialog.innerText();
    assert.ok(![fixture.options.password,fixture.options.user,fixture.options.host,profile].some(s=>text.includes(s))
      && !/密码|password|[a-z]:[\\/]/i.test(text) && !(await dialog.locator('[type=password]').count()),
      'Refusing to capture connection details');
    await mkdir(evidence,{recursive:true});
    const png=await dialog.screenshot({animations:'disabled',scale:'css'});
    await writeFile(join(evidence,name+'.png'),png,{flag:'wx'});
  }
  async function compare(reverse) {
    const source=reverse?'clock_target':'clock_source';
    const target=reverse?'clock_source':'clock_target';
    const change=reverse?'datetime(6) → datetime(3)':'datetime(3) → datetime(6)';
    await page.getByLabel('搜索数据源',{exact:true}).fill(source);
    await page.getByRole('button',{name:new RegExp('^打开 .*'+source+'$')}).click();
    await page.getByRole('cell',{name:'同一时刻',exact:true}).waitFor();
    await button(page,'对比表数据').click();
    assert.equal(await choose.getByLabel('右方连接',{exact:true}).inputValue(),id);
    assert.equal(await choose.getByLabel('数据库',{exact:true}).inputValue(),'shop');
    await choose.getByLabel('右方表',{exact:true}).selectOption(target);
    await button(choose,'大表全量对比').click();
    await click('字段映射');
    await field('映射匹配方式').selectOption('primary');
    assert.ok(!await field('允许类型转换').isChecked() && await button(dialog,'应用映射').isDisabled());
    await field('允许类型转换').check();
    await field(reverse?'右方列 event_us':'右方列 event_ms').selectOption(reverse?'event_ms':'event_us');
    await dialog.getByText('类型变化 · '+change,{exact:true}).waitFor();
    await dialog.getByText(/仅调整小数秒位数，不转换时区。缩短精度时只能移除末尾的零/).waitFor();
    assert.ok(await button(dialog,'应用映射').isDisabled());
    await field('已核对类型变化').check();
    if(!reverse)await capture('mapping');
    await click('应用映射');
    await click('开始全表对比');
  }

  await compare(true);
  const blocked=dialog.getByRole('alert').filter({hasText:/精度|无损/});
  await blocked.waitFor();
  assert.doesNotMatch(await blocked.innerText(),/012001/);
  assert.equal(await dialog.locator('[aria-label="全表对比统计"]').count(),0);
  assert.equal(await button(dialog,'预览同步').count(),0);
  await capture('blocked');
  await readback();
  await click('返回表格');
  await dialog.waitFor({state:'hidden'});
  console.log('PASS DATETIME(6) to DATETIME(3) blocked on one non-zero microsecond, both tables unchanged');

  await compare(false);
  await dialog.getByText('匹配 2 条',{exact:true}).waitFor();
  const counts=await dialog.locator('[aria-label="全表对比统计"] > span').allTextContents();
  assert.deepEqual(counts.sort(),['仅左方 0','仅右方 0','相同 2','值不同 2'].sort());
  const label='event_ms → event_us（datetime(3) → datetime(6)）';
  const row=dialog.getByRole('row').filter({has:page.getByRole('cell',{name:'{"id":2}',exact:true})});
  assert.deepEqual(await row.locator('pre').allTextContents(),
    [ms[1][1],us[1][1]].map(value=>label+' = '+JSON.stringify(value)));
  await field('同步 {"id":3}').check();
  assert.ok(!await field('同步 {"id":2}').isChecked());
  await field('更新字段 note').uncheck();
  await click('预览同步');
  await dialog.getByRole('heading',{name:'核对同步 · 新增 0 · 更新 1'}).waitFor();
  await dialog.getByText('完整主键 {"id":3}',{exact:true}).waitFor();
  assert.match(await dialog.innerText(),/右方目标 · .*clock_target/);
  const review=dialog.getByRole('table',{name:'同步写入值'});
  assert.deepEqual(await review.locator('thead th').allTextContents(),['左方列 → 右方写入列','右方原值','左方原值','拟写值']);
  assert.deepEqual(await review.locator('tbody td').allTextContents(),
    [label,...[us[2][1],ms[2][1],proposed].map(v=>JSON.stringify(v))]);
  const commit=button(dialog,'确认同步 1 行');
  assert.ok(await commit.isDisabled());
  await capture('review');
  await readback();
  await field('已核对右方目标、主键和写入值').check();
  await commit.click();
  await dialog.getByText(/已同步 1 行 · 新增 0 · 更新 1/).waitFor();
  await capture('success');
  await click('返回表格');
  await page.evaluate(id=>window.nexusApi.connections.disconnect(id),id);
  await readback(true);
  assert.deepEqual(errors,[]);
  console.log('PASS DATETIME(3) to DATETIME(6) preview and SQL readback: .007000 written, .012001 preserved');
}

try {
  await launch();
  await verify(await setup());
} finally {
  try {
    await desktop?.close();
  } finally {
    observer?.destroy();
    try {await fixture?.close();}
    finally {
      assert.equal(await realpath(profile),profile);
      assert.equal(dirname(profile),root);
      assert.match(basename(profile),/^ConnBase-temporal-ui-[a-zA-Z0-9]+$/);
      await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
    }
  }
}
