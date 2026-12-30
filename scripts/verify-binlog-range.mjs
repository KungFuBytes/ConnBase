// After building the desktop, run node scripts/verify-binlog-range.mjs [--mysql8].
// --mysql8 provisions a disposable MySQL process from CONNBASE_TEST_MYSQL_HOME.
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import { _electron } from 'playwright';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import mysql from 'mysql2/promise';
import { startIsolatedMysql } from '../tests/fixtures/isolatedMysql.mjs';
import { startBinlogServer } from '../tests/fixtures/mysql-binlog.cjs';
import { installBinlogPackage } from './binlog-packages.mjs';
import {installTaskView,verifyTaskReport} from './verify-binlog-task.mjs';

const { createOfflineProfile } = offlineProfile;
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const packaged=process.env.CONNBASE_TEST_EXE;
const real=process.argv.includes('--mysql8');
const taskView=process.argv.includes('--task-view');
// For release testing use the packages seeded by the actual executable, without an offline seed profile.
const bundled=!!packaged && real;
const profile=await mkdtemp(join(tmpdir(),'connbase-range-test-'));
const evidence=join(root,'release','qa');
const destination=join(profile,'summary.json');
const env={...process.env};
for(const name of Object.keys(env)) if(/^(CONNBASE_|VITE_DEV_SERVER_URL|ELECTRON_RUN_AS_NODE|NEXUS_)/i.test(name)) delete env[name];
let app, page, fixture, start=4, end=606, file='mysql-bin.000001';
const errors=[];
const reader=()=>page.locator('.bl-reader:visible');
const button=(name,scope=reader())=>scope.getByRole('button',{name,exact:true});
const label=name=>reader().getByLabel(name,{exact:true});
const click=async(name,scope)=>button(name,scope).click();
const listCommand='SHOW BINARY LOGS';
const sampleCommand="SHOW BINLOG EVENTS IN 'mysql-bin.000001' FROM 4 LIMIT 1";
let issue='disabled';
const commands=[];
function beforeBinlog(sql) {
  commands.push(sql);
  if (issue==='disabled') return 1381;
  if (issue==='list-denied' || (issue==='read-denied' && sql!==listCommand)) return 1227;
}
async function launch() {
  app=await _electron.launch({
    env,cwd:root,executablePath:packaged?resolve(packaged):createRequire(import.meta.url)('electron'),
    timeout:45000,args:['--user-data-dir='+profile,...(packaged?[]:[root])],
  });
  page=await app.firstWindow({timeout:30000});
  assert.equal(resolve(await app.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  await app.evaluate(({dialog},filePath)=>{
    globalThis.fetch=async()=>{throw Error('Offline integration check');};
    dialog.showSaveDialog=async()=>({canceled:false,filePath});
  },destination);
  page.on('pageerror',err=>errors.push(err.message));
  page.setDefaultTimeout(12000);
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor();
}
async function setup() {
  fixture=real?await startIsolatedMysql({binlogTls:true}):await startBinlogServer({pageDelayMs:700,beforeBinlog});
  if (!real) return;
  const writer=await mysql.createConnection(fixture.options);
  try {
    const latest=async()=>(await writer.query('SHOW BINARY LOGS'))[0].at(-1);
    await writer.query('CREATE TABLE orders (id INT PRIMARY KEY, amount INT NOT NULL)');
    await writer.query('FLUSH BINARY LOGS');
    const log=await latest();
    file=log.Log_name;
    start=Number(log.File_size);
    await writer.beginTransaction();
    await writer.query('INSERT INTO orders VALUES (1,10),(2,11),(3,12)');
    await writer.query('UPDATE orders SET amount=13 WHERE id=1');
    await writer.query('DELETE FROM orders WHERE id IN (2,3)');
    await writer.commit();
    end=Number((await latest()).File_size);
  } finally {await writer.end();}
}
async function installUnrelatedDriver() {
  // SQLite must remain usable in the workbench but must not appear in a Binlog connection form.
  await app.evaluate(({dialog},path)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
  },join(root,'examples','optional','sqlite.cbp'));
  await click('导入本地插件',page);
  const preview=page.getByRole('dialog');
  await preview.getByText('drivers.sqlite',{exact:true}).waitFor();
  await preview.getByRole('checkbox').check();
  await click('确认安装',preview);
  await preview.waitFor({state:'hidden'});
  await page.locator('[data-plugin="drivers.sqlite"]').waitFor();
}

async function createFromTool() {
  const tool=page.locator('article.ct-row').filter({hasText:'Binlog 分析'});
  const form=page.getByRole('dialog',{name:'新建 MySQL 连接',exact:true});
  await click('新建连接',tool);
  await form.getByText(/用于「Binlog 分析」/).waitFor();
  assert.equal(await form.getByLabel('选择连接器').count(),0);
  await click('取消',form);
  await form.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),0);
  await click('新建连接',tool);
  await fillReader(form,'日志分析账号');
  await click('仅保存',form);
  await reader().getByText('连接后自动检测 Binlog',{exact:true}).waitFor();
  await button('连接 MySQL').waitFor();
  const saved=await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections);
  assert.equal(saved.length,1);
  assert.equal(saved[0].connectorId,'drivers.mysql');
  assert.equal(saved[0].readOnly,true);
  assert.equal(saved[0].savedSecrets?.length ?? 0,0);
  assert.equal(await label('切换 MySQL 连接').inputValue(),saved[0].id);
  assert.equal(fixture.connectionCount,0);
  console.log('PASS — tool-scoped creation excludes SQLite, cancel is clean, save returns without connecting');
}

async function fillReader(form,name) {
  const field=label=>form.getByLabel(label,{exact:true});
  await field('连接名称').fill(name);
  await field('主机地址').fill('127.0.0.1');
  await field('端口').fill(String(fixture.port));
  await field('用户名').fill('demo');
  await field('默认数据库').fill('shop');
  await field('只读模式').check();
}

async function verifySwitch() {
  const original=await label('切换 MySQL 连接').inputValue();
  const form=page.getByRole('dialog',{name:'新建 MySQL 连接',exact:true});
  commands.length=0;
  issue='read-denied';
  await click('新建连接');
  await fillReader(form,'只读事件分析连接 · 用于核对较长的名称和权限检查提示');
  await click('保存并连接',form);
  await reader().getByRole('alert').filter({hasText:'REPLICATION SLAVE'}).waitFor();
  assert.notEqual(await label('切换 MySQL 连接').inputValue(),original);
  assert.deepEqual(commands.splice(0),[listCommand,sampleCommand]);
  assert.equal(await label('日志文件').count(),0);
  await page.locator('button[title="切换深色主题"]').click();
  await page.locator('button[title="切换浅色主题"]').waitFor();
  await button('重新检测').focus();
  assert(await button('重新检测').evaluate(el=>document.activeElement===el));
  assert(await reader().evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.screenshot({path:join(evidence,'binlog-check.png'),scale:'css',animations:'disabled'});
  await page.locator('button[title="切换浅色主题"]').click();
  issue='ready';
  await label('切换 MySQL 连接').selectOption(original);
  await reader().getByRole('status').filter({hasText:'检测通过'}).waitFor();
  assert.equal(await label('切换 MySQL 连接').inputValue(),original);
  console.log('PASS — save and connect, isolated grants per session, theme, focus and switching back');
}

async function verifyChecks() {
  const selected=await label('切换 MySQL 连接').inputValue();
  for (const [reason,next,expected] of [
    ['未开启二进制日志','list-denied',[listCommand]],
    ['REPLICATION CLIENT','read-denied',[listCommand]],
    ['REPLICATION SLAVE','ready',[listCommand,sampleCommand]],
  ]) {
    const alert=reader().getByRole('alert').filter({hasText:reason});
    await alert.waitFor();
    assert.doesNotMatch(await alert.innerText(),/private-fixture-error/);
    assert.equal(await label('日志文件').count(),0);
    assert.equal(await button('读取事件').count(),0);
    assert.equal(await button('范围扫描').count(),0);
    assert.deepEqual(commands.splice(0),expected);
    issue=next;
    await click('重新检测');
  }
  await reader().getByRole('status').filter({hasText:'检测通过'}).waitFor();
  assert.equal(await label('切换 MySQL 连接').inputValue(),selected);
  assert.deepEqual(commands,[listCommand,sampleCommand]);
  console.log('PASS — disabled logging, list/read grants and retry on one connection with one-event probes');
}

async function prepareConnector() {
  const tools=await page.evaluate(()=>window.nexusApi.tools.list());
  if (bundled) {
    assert.equal(tools.filter(t=>t.enabled).length,16);
    const driver=tools.find(t=>t.id==='drivers.mysql' && t.enabled);
    const lock = JSON.parse(await readFile(join(root, 'bundled-plugins.lock.json'), 'utf8'));
    assert.equal(driver?.version, lock.plugins.find(p => p.id === 'drivers.mysql').version);
    assert.ok(driver.connector.profile.capabilities.includes('mysql.binlog.read'));
    assert.ok(tools.some(t=>t.id==='tools.binlog' && t.enabled && t.script==='mysql-binlog'));
    console.log('PASS — fresh profile uses the packaged MySQL ' + driver.version + ' driver and Binlog tool');
    return {connectorId:driver.id, connectorSource:'local', type:driver.connector.driver};
  }
  assert.deepEqual(tools,[]);
  await click('扩展中心',page);
  await page.getByRole('region', { name: '已安装插件', exact: true }).waitFor();
  if (!real) await installUnrelatedDriver();
  await installBinlogPackage(app,page,'binlog');
  await click('工具箱',page);
  await click('导入 MySQL 连接器',page);
  await page.getByLabel('处理插件依赖').filter({hasText:'drivers.mysql'}).waitFor();
  const connector=await installBinlogPackage(app,page,'mysql');
  await click('返回原任务',page);
  await page.locator('article.ct-row').filter({hasText:'Binlog 分析'}).waitFor();
  console.log('PASS — missing connector, offline import and return to original Binlog task');
  return connector;
}

async function seed() {
  const connector=await prepareConnector();
  if (!real) await createFromTool();
  for(const id of real ? ['limited','listing','reader'] : []){
    const account=fixture[id];
    await page.evaluate(async({id,port,user,password,connector,caPath})=>{
      const now=new Date().toISOString();
      await window.nexusApi.connections.save({
        id,name:id==='limited'?'普通查询账号':id==='listing'?'仅列举账号':'日志分析账号',...connector,env:'local',groupId:'grp-local',
        host:'127.0.0.1',port,username:user,password,database:'shop',
        readOnly:true,ssh:{enabled:false,port:22,username:'',host:'',authMethod:'password'},
        ssl:{enabled:true,rejectUnauthorized:true,caPath},createdAt:now,updatedAt:now,
      });
    },{id,port:account.port,user:account.user,password:account.password,connector,caPath:fixture.caPath});
  }
  if(taskView)await installTaskView({root,profile,app,page,env});
  await page.reload();
  await page.locator('.cb-saved').waitFor();
}

try {
  await mkdir(evidence,{recursive:true});
  if (!bundled) createOfflineProfile(profile);
  await setup();
  await launch();
  await seed();
  const row=page.locator('.cb-saved .cb-row').filter({hasText:real?'普通查询账号':'日志分析账号'});
  await click('连接',row);
  await click('Binlog 分析',row);
  if (real) {
    await reader().getByRole('alert').filter({hasText:'REPLICATION CLIENT'}).waitFor();
    await button('打开 SQL 查询').waitFor();
    assert.equal(await button('读取事件').count(),0);
    await label('切换 MySQL 连接').selectOption('listing');
    await click('连接 MySQL');
    await reader().getByRole('alert').filter({hasText:'REPLICATION SLAVE'}).waitFor();
    assert.equal(await button('读取事件').count(),0);
    await label('切换 MySQL 连接').selectOption('reader');
    await click('连接 MySQL');
    console.log('PASS — limited and list-only MySQL accounts blocked, reader selected in-place');
  } else {
    await verifyChecks();
    await verifySwitch();
  }
  await reader().getByRole('status').filter({hasText:'检测通过'}).waitFor();
  await label('日志文件').selectOption(file);
  await label('起始位置').fill(String(start));
  await click('范围扫描');
  assert.equal(await label('结束位置').inputValue(),String(end));
  if (!real) {
    await click('开始扫描');
    await click('取消扫描');
    await reader().getByText('已取消 · 部分结果',{exact:true}).waitFor();
    assert(await button('导出脱敏摘要').isDisabled());
    console.log('PASS — cancelled a delayed server read, no unconfirmed data can be exported');
  }
  await label('最多事件数').fill('2');
  await click('开始扫描');
  await reader().getByText('达到扫描上限 · 部分结果',{exact:true}).waitFor();
  await label('最多事件数').fill('5000');
  await click('开始扫描');
  await reader().getByText('扫描完成',{exact:true}).waitFor();
  const rows=reader().getByRole('table',{name:'变更事件汇总'}).locator('tbody tr');
  assert.equal(await rows.count(),3);
  const operations=await rows.locator('[data-op]').allTextContents();
  assert.deepEqual(operations,['INSERT','UPDATE','DELETE']);
  await page.screenshot({path:join(evidence,real?'binlog-mysql8-range.png':'binlog-range.png'),scale:'css',animations:'disabled'});
  await click('导出脱敏摘要');
  await page.getByText('脱敏摘要已导出',{exact:true}).waitFor();
  const json=await readFile(destination,'utf8');
  assert(!json.includes(file));
  assert.doesNotMatch(json,/orders|shop|reader|INSERT INTO|table_id/);
  assert.deepEqual(JSON.parse(json).counts,{INSERT:1,UPDATE:1,DELETE:1});
  await click('查看首条',rows.nth(1));
  await reader().getByText(/核对位置/).waitFor();
  await click('读取事件');
  await reader().locator('aside').filter({hasText:'shop.orders'}).waitFor();
  await reader().locator('tr[aria-selected=true] [data-op=UPDATE]').waitFor();
  console.log('PASS — scan cap, complete range, sanitized report and Table_map to first UPDATE');
  if(taskView)await verifyTaskReport({app,page});
  await app.close();
  app=undefined;
  await launch();
  await click('扩展中心',page);
  await page.getByRole('region', { name: '已安装插件', exact: true }).waitFor();
  const tool=page.locator('[data-plugin="tools.binlog"]');
  await click('停用',tool);
  await button('启用',tool).waitFor();
  await click('工作台',page);
  await page.getByTitle('查询与工具历史',{exact:true}).click();
  await page.locator('pre').filter({hasText:'扫描完成'}).first().click();
  await page.getByLabel('处理插件依赖').filter({hasText:'tools.binlog'}).waitFor();
  await click('启用',tool);
  await click('返回原任务',page);
  await click('连接 MySQL');
  await label('日志文件').locator('option:checked').filter({hasText:file}).waitFor({state:'attached'});
  assert.equal(await label('起始位置').inputValue(),String(start));
  assert.equal(await label('结束位置').inputValue(),String(end));
  await click('开始扫描');
  await reader().getByText('扫描完成',{exact:true}).waitFor();
  console.log('PASS — restart, history, reconnect and replay in isolated desktop profile');
  await click('扩展中心',page);
  await page.getByRole('region', { name: '已安装插件', exact: true }).waitFor();
  await click('停用',tool);
  await button('启用',tool).waitFor();
  await click('工作台',page);
  await click('检查 Binlog 工具',page.locator('.ct-tree:visible').first());
  await page.getByLabel('处理插件依赖').filter({hasText:'tools.binlog'}).waitFor();
  await click('启用',tool);
  await click('返回原任务',page);
  await label('日志文件').locator('option:checked').filter({hasText:file}).waitFor({state:'attached'});
  assert.deepEqual(errors,[]);
  console.log('PASS — disabled tool guide from connected MySQL and return without reconnecting');
} finally {
  await app?.close().catch(()=>{});
  await fixture?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:200});
}
