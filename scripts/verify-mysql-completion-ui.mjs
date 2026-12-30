// node scripts/verify-mysql-completion-ui.mjs <win-unpacked/ConnBase.exe> <signed mysql.cbp>
// Requires CONNBASE_TEST_MYSQL_HOME and OpenSSL (PATH or CONNBASE_TEST_OPENSSL).
// A fresh MySQL 8 data directory and a fresh desktop profile are the only allowed targets.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createConnection} from 'mysql2/promise';
import {_electron} from 'playwright';
import {startIsolatedMysql} from '../tests/fixtures/isolatedMysql.mjs';

assert.equal(process.platform,'win32');
assert.ok(process.argv.length===4 && process.env.CONNBASE_TEST_MYSQL_HOME,
  'Set CONNBASE_TEST_MYSQL_HOME and pass ConnBase.exe, mysql.cbp');
const executablePath=await realpath(resolve(process.argv[2]));
const plugin=await realpath(resolve(process.argv[3]));
assert.equal(basename(executablePath).toLowerCase(),'connbase.exe');
assert.equal(basename(dirname(executablePath)).toLowerCase(),'win-unpacked');
assert.equal(basename(plugin).toLowerCase(),'mysql.cbp');
const digest=createHash('sha256').update(await readFile(plugin)).digest('hex');
const env={...process.env};
for(const key of Object.keys(env)) {
  if(/^(CONNBASE_|NEXUS_|DEEPSEEK_|MYSQL|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}
const root=await realpath(tmpdir());
const profile=await mkdtemp(join(root,'ConnBase-mysql-completion-'));
const errors=[];
let desktop,page,fixture,holder,editing=false;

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
  page.setDefaultTimeout(12000);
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

async function setup() {
  fixture=await startIsolatedMysql({secondDatabase:true,binlogTls:true});
  const {options,caPath}=fixture;
  assert.ok(options.host==='127.0.0.1' && options.database==='shop' && options.user==='cb_test');
  const native={...options,
    ssl:{ca:await readFile(caPath,'utf8'),rejectUnauthorized:true,verifyIdentity:true}};
  holder=await createConnection(native);
  const [[identity]]=await holder.query('SELECT @@datadir AS path');
  assert.equal(await realpath(identity.path),await realpath(fixture.dataDir));
  await holder.query('CREATE TABLE shop.items (id INT PRIMARY KEY, price INT)');
  await holder.query('CREATE TABLE shopmirror.items (id INT PRIMARY KEY, archived_price INT)');
  await holder.query('INSERT INTO shop.items VALUES(7,29)');
  await holder.query('INSERT INTO shopmirror.items VALUES(7,53)');
  await page.evaluate(async({options,caPath})=>{
    const {connections}=window.nexusApi;
    const id=crypto.randomUUID(),now=new Date().toISOString();
    const saved=await connections.save({
      id,name:'跨库核对',deferCatalog:true,connectorId:'drivers.mysql',connectorSource:'local',type:'mysql',env:'local',
      host:options.host,port:options.port,username:options.user,password:options.password,database:'',
      readOnly:true,ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:true,rejectUnauthorized:true,caPath},createdAt:now,updatedAt:now,
    });
    if(saved.id!==id || saved.password || !saved.deferCatalog)
      throw Error('Isolated TLS connection failed');
  },{options,caPath}).catch(()=>{throw Error('Could not save and connect the temporary MySQL profile');});
  await page.reload();
}

const button=(box,name)=>box.getByRole('button',{name,exact:true});
const history=()=>page.evaluate(()=>window.nexusApi.workspace.getHistory());
async function inspect(database,column) {
  await button(page,'在线查找').click();
  const dialog=page.getByRole('dialog',{name:'对象浏览器 · 跨库核对',exact:true});
  await dialog.getByLabel('数据库 *',{exact:true}).selectOption(database);
  const query=dialog.getByRole('searchbox',{name:'查找内容'});
  await query.fill('items');
  await query.press('Enter');
  const row=dialog.getByRole('table',{name:'在线查找结果'}).getByRole('row').filter({
    has:page.getByRole('cell',{name:database+' / items',exact:true}),
  });
  await button(row,'详情').click();
  await dialog.getByText(/^列 2 · 索引 /).click();
  await dialog.getByRole('cell',{name:column,exact:true}).waitFor();
  await button(dialog,'关闭').click();
  await dialog.waitFor({state:'hidden'});
}

async function verify() {
  await page.getByRole('complementary').getByTitle(/^跨库核对 · /).click();
  await button(page,'加载完整目录').waitFor();
  await inspect('shop','price');
  await inspect('shopmirror','archived_price');
  await button(page,'加载完整目录').waitFor();
  console.log('PASS verified the two real table structures without loading a full tree');
  const baseline=await history();
  await page.getByTitle('新建查询 (Ctrl+T)').click();
  const editor=page.locator('.cm-content[contenteditable="true"]:visible');
  const database=page.getByLabel('当前数据库');
  await database.selectOption('shop');
  const complete=async(text,detail)=>{
    const index=text.indexOf('|');
    await editor.focus();
    editing=true;
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText(text.replace('|',''));
    await page.keyboard.press('Home');
    for(let i=0;i<index;i++)await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Control+Space');
    if(text.startsWith('SELECT id|'))
      await page.getByRole('button',{name:/本地检查.*多个对象/}).waitFor();
    const hit=page.locator('.cm-completionDetail').filter({hasText:detail});
    await hit.first().click();
    return editor.textContent();
  };
  const join=' FROM shop.items JOIN shopmirror.items ON shop.items.id=shopmirror.items.id';
  const query=await complete('SELECT id|, price, archived_price'+join,/^shopmirror\.items\.id/);
  assert.equal(query,'SELECT `shopmirror`.`items`.`id`, price, archived_price'+join);
  await page.getByRole('button',{name:/本地检查/}).waitFor({state:'hidden'});
  assert.deepEqual(await history(),baseline);
  await editor.focus();
  await page.keyboard.press('Control+Enter');
  const result=page.locator('table[aria-rowcount="2"] tbody tr[aria-rowindex="2"]');
  await result.waitFor();
  assert.deepEqual(await result.locator('td span').allTextContents(),['7','29','53']);
  assert.equal((await history()).length,baseline.length+1);
  console.log('PASS ambiguous id, fully qualified completion, no automatic execution, explicit JOIN returned 7,29,53');
  const nested=await complete('SELECT b.arch| FROM (SELECT * FROM shopmirror.items) b',/^b · /);
  assert.equal(nested,'SELECT b.`archived_price` FROM (SELECT * FROM shopmirror.items) b');
  await database.selectOption('shopmirror');
  const active=await complete('SELECT t.arch| FROM items t',/^shopmirror\.items · /);
  assert.equal(active,'SELECT t.`archived_price` FROM items t');
  assert.equal((await history()).length,baseline.length+1);
  const close=page.getByRole('button',{name:/关闭标签页 查询/});
  await close.click();
  await button(page.getByRole('dialog').filter({hasText:'脚本尚未保存'}),'放弃更改').click();
  await close.waitFor({state:'detached'});
  editing=false;
  assert.deepEqual(errors,[]);
  console.log('PASS derived table and active database change used only the expected columns');
}

try {
  await launch();
  await setup();
  await verify();
} finally {
  try {
    if(editing) await desktop?.evaluate(({app})=>app.exit(1)).catch(()=>{});
    else await desktop?.close();
  } finally {
    holder?.destroy();
    try {await fixture?.close();}
    finally {
      assert.equal(await realpath(profile),profile);
      assert.equal(dirname(profile),root);
      assert.match(basename(profile),/^ConnBase-mysql-completion-[a-zA-Z0-9]+$/);
      await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
    }
  }
}
