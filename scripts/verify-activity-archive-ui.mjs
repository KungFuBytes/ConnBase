// node scripts/verify-activity-archive-ui.mjs <win-unpacked/ConnBase.exe> <signed mysql.cbp> [screenshot-directory]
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
const profile=await mkdtemp(join(root,'ConnBase-activity-ui-'));
const errors=[];
let desktop,page,fixture,holder,waiter;

async function launch(restart=false) {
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
  assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),restart?1:0);
  if(restart)return;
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

async function setup() {
  fixture=await startIsolatedMysql({activity:true,logging:false,binlogTls:true});
  const {options,caPath}=fixture;
  assert.ok(options.host==='127.0.0.1' && options.database==='shop' && options.user==='cb_test');
  const native={...options,
    ssl:{ca:await readFile(caPath,'utf8'),rejectUnauthorized:true,verifyIdentity:true}};
  holder=await createConnection(native);
  waiter=await createConnection(native);
  const [[identity]]=await holder.query('SELECT @@datadir AS path');
  assert.equal(await realpath(identity.path),await realpath(fixture.dataDir));
  await holder.query('CREATE TABLE dispatch(id INT PRIMARY KEY,marker INT NOT NULL) ENGINE=InnoDB');
  await holder.query('INSERT INTO dispatch VALUES (1,0)');
  const id=await page.evaluate(async({options,caPath})=>{
    const {connections}=window.nexusApi;
    const id=crypto.randomUUID(),now=new Date().toISOString();
    const saved=await connections.save({
      id,name:'仓库调度',connectorId:'drivers.mysql',connectorSource:'local',type:'mysql',env:'local',
      host:options.host,port:options.port,username:options.user,password:options.password,database:options.database,
      readOnly:true,ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:true,rejectUnauthorized:true,caPath},createdAt:now,updatedAt:now,
    });
    if(saved.id!==id || saved.password || (await connections.connect(id)).status!=='connected')
      throw Error('Isolated TLS connection failed');
    return id;
  },{options,caPath}).catch(()=>{throw Error('Could not save and connect the temporary MySQL profile');});
  await page.reload();
  return id;
}

const button=(box,name)=>box.getByRole('button',{name,exact:true});
async function open(id,restart=false) {
  if(restart){
    assert.equal(await page.evaluate(async id=>(await window.nexusApi.connections.connect(id)).status,id),'connected');
    await page.reload();
  }
  const row=page.locator('.cb-saved > .cb-row').filter({hasText:'仓库调度'});
  await button(row,'已连接').waitFor();
  await page.getByRole('complementary').getByTitle(/^仓库调度 · /).click();
  await page.getByTitle('新建查询 (Ctrl+T)').click();
  await page.waitForFunction(()=>document.querySelector('select[aria-label="当前数据库"]')?.value==='shop');
  await button(page,'会话诊断').click();
  const exam=page.getByRole('dialog',{name:'会话诊断',exact:true});
  await button(exam,'本机摘要').click();
  return {exam,archive:page.getByRole('dialog',{name:'本机采样摘要',exact:true})};
}

async function capture(dialog,name) {
  if(!evidence)return;
  const text=await dialog.innerText();
  assert.ok(![fixture.options.password,fixture.options.user,fixture.options.host,profile].some(s=>text.includes(s))
    && !/密码|password|[a-z]:[\\/]|dispatch|UPDATE|marker|[0-9a-f]{64}/i.test(text)
    && !(await dialog.locator('[type=password]').count()),'Refusing to capture details');
  await mkdir(evidence,{recursive:true});
  await writeFile(join(evidence,name+'.png'),await dialog.screenshot({animations:'disabled',scale:'css'}),{flag:'wx'});
}

async function record(id) {
  const {exam,archive}=await open(id);
  await archive.getByText(/从下一次采样开始/).waitFor();
  await button(archive,'开启本库留存').click();
  await button(archive,'停止留存').waitFor();
  await button(archive,'返回诊断').click();
  const refresh=button(exam,'刷新诊断');
  await holder.beginTransaction();
  await waiter.beginTransaction();
  let pending;
  try {
    await holder.query('UPDATE dispatch SET marker=1 WHERE id=1');
    pending=waiter.query('UPDATE dispatch SET marker=2 WHERE id=1').then(([r])=>r.affectedRows===1,()=>false);
    let seen=false;
    const until=Date.now()+20000;
    do {
      const [[row]]=await holder.query('SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits');
      if(Number(row.n)>0){seen=true;break;}
      await new Promise(resolve=>setTimeout(resolve,150));
    }while(Date.now()<until);
    assert.ok(seen);
    await new Promise(resolve=>setTimeout(resolve,1200));
    await refresh.click();
    await exam.getByText('留存中 · 1 次',{exact:true}).waitFor();
    await button(exam,'锁等待 1').click();
    const live=exam.getByRole('table',{name:'锁等待'});
    assert.equal(await live.getByRole('button',{name:String(holder.threadId),exact:true}).count(),1);
    assert.equal(await live.getByRole('button',{name:String(waiter.threadId),exact:true}).count(),1);
  }finally{
    await holder.rollback();
    const written=await pending;
    await waiter.rollback();
    assert.ok(written);
  }
  await refresh.click();
  await exam.getByText('留存中 · 2 次',{exact:true}).waitFor();
  await button(exam,'锁等待 0').waitFor();
  await button(exam,'本机摘要').click();
  const rows=archive.getByRole('table',{name:'本机采样记录'}).locator('tbody tr');
  await rows.nth(1).waitFor();
  assert.equal(await rows.count(),2);
  const time=await rows.nth(1).locator('time').getAttribute('datetime');
  assert.ok(Number.isFinite(Date.parse(time)));
  await capture(archive,'before-close');
  return time;
}
async function recover(id,time) {
  const {archive}=await open(id,true);
  const rows=archive.getByRole('table',{name:'本机采样记录'}).locator('tbody tr');
  await rows.nth(2).waitFor();
  assert.equal(await rows.count(),3);
  await archive.getByLabel('只看锁等待').check();
  assert.equal(await rows.count(),1);
  assert.equal(await rows.locator('time').getAttribute('datetime'),time);
  assert.equal(await rows.locator('td').nth(3).innerText(),'1');
  assert.ok(Number(await rows.locator('td').nth(4).innerText())>=1);
  await capture(archive,'after-restart');
  await rows.getByRole('button').click();
  const logs=page.getByRole('dialog',{name:'同一时段慢日志',exact:true});
  const times=logs.getByRole('group',{name:'核对时间范围'}).locator('time[datetime]');
  await times.first().waitFor();
  const anchor=Date.parse(time);
  assert.deepEqual(await times.evaluateAll(nodes=>nodes.map(t=>Date.parse(t.dateTime))),[anchor,anchor-300000,anchor+300000]);
  await button(logs,'关闭日志').click();
  await button(archive,'停止留存').click();
  await button(archive,'开启本库留存').waitFor();
  await button(archive,'清除本库摘要').click();
  await button(archive,'确认清除').click();
  await archive.getByText(/从下一次采样开始/).waitFor();
  assert.equal(await rows.count(),0);
}
async function shutdown(){
  await desktop.close();
  desktop=undefined;
  const text=await readFile(join(profile,'nexusdb-store.json'),'utf8');
  assert.ok(!text.includes('activityArchives')&&!text.includes('仓库调度')&&!text.includes(fixture.options.password));
}
try {
  await launch();
  const id=await setup();
  const time=await record(id);
  await shutdown();
  console.log('PASS opted in, retained two samples, released live InnoDB wait, rolled back both writes');
  await launch(true);
  await recover(id,time);
  await shutdown();
  console.log('PASS restarted app, matched earlier wait, checked slow log range and cleared retention');
  await launch(true);
  const {archive}=await open(id,true);
  await archive.getByText(/从下一次采样开始/).waitFor();
  assert.equal(await archive.locator('tbody tr').count(),0);
  const [[{marker}]]=await holder.query('SELECT marker FROM dispatch WHERE id=1');
  assert.equal(marker,0);
  assert.deepEqual(errors,[]);
  console.log('PASS second restart with no previous samples, no automatic retention, original row intact');
} finally {
  try {
    await desktop?.close();
  } finally {
    holder?.destroy();
    waiter?.destroy();
    try {await fixture?.close();}
    finally {
      assert.equal(await realpath(profile),profile);
      assert.equal(dirname(profile),root);
      assert.match(basename(profile),/^ConnBase-activity-ui-[a-zA-Z0-9]+$/);
      await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
    }
  }
}
