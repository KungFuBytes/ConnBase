// Requires CONNBASE_TEST_MYSQL_HOME. Creates a fresh MySQL instance, SSH hosts and
// Electron profile. No saved user profile, public endpoint or real SSH key is used.
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';
import { createConnection } from 'mysql2/promise';
import { startIsolatedMysql } from '../tests/fixtures/isolatedMysql.mjs';
import { startJumpHost } from '../tests/fixtures/jumpHost.mjs';

const { createOfflineProfile } = offlineProfile;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const qa = resolve(process.env.CONNBASE_TEST_EVIDENCE||join(root,'release','qa'));
const profile = await mkdtemp(join(tmpdir(), 'connbase-connection-ui-'));
const packaged = process.env.CONNBASE_TEST_EXE;
const devPackages = process.env.CONNBASE_TEST_DEV_CBP_DIR;
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NEXUS_|DEEPSEEK_)/i.test(key)) delete env[key];
}
const errors = [];
let desktop, page, mysql, jump, replacement, refuseHandshake = false;
const held=createServer(socket=>socket.destroy());
let fixedPort;
async function occupy(port=0){
  held.listen(port,'127.0.0.1');
  await once(held,'listening');
  return held.address().port;
}
async function release(){
  if(held.listening)await new Promise(done=>held.close(done));
}
async function portClosed(){
  assert.equal(await occupy(fixedPort),fixedPort);
  await release();
}
async function externalQuery(){
  const client=await createConnection({...mysql.limited,host:'127.0.0.1',port:fixedPort,connectTimeout:3500});
  try{
    const [rows]=await client.query('SELECT DATABASE() AS db, 73 AS result');
    assert.deepEqual(rows.map(r=>[r.db,r.result]),[['shop',73]]);
  }finally{await client.end();}
}
const sockets = new Set();
const endpoint = createServer(socket => {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
  socket.on('error', () => socket.destroy());
  if (refuseHandshake) socket.end();
});
const tunnelName = '内网只读', directName = '直连只读';
const button = (name, context = page) => context.getByRole('button', { name, exact:true });
const click = (name, context) => button(name, context).click();
const field = text => page.locator('label').filter({hasText:text}).locator('..').locator('input');
const row = name => page.locator('.cb-saved > .cb-row').filter({hasText:name});
const pass = () => page.locator('input[type="password"]');
const newForm = () => page.locator('.cb-engines [data-connector="drivers.mysql"]').click();
const successful = () => page.getByText(/连接测试通过/);
const notice = () => page.getByRole('alert').filter({hasText:'连接测试失败'});
async function waitForSocket(count) {
  const deadline = Date.now() + 5000;
  while (sockets.size !== count && Date.now() < deadline) await delay(30);
  assert.equal(sockets.size,count,'Pending handshake socket did not reach expected state');
}
async function start(unlock) {
  desktop = await _electron.launch({
    executablePath:packaged ? resolve(packaged) : createRequire(import.meta.url)('electron'),
    cwd:root, env, timeout:35000, args:['--user-data-dir='+profile, ...(packaged ? [] : [root])],
  });
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))), resolve(profile));
  await desktop.evaluate(() => { globalThis.fetch=async()=>{ throw Error('Isolated verification'); }; });
  page = await desktop.firstWindow({timeout:20000});
  page.on('pageerror',error=>errors.push(error.name));
  page.setDefaultTimeout(12000);
  await page.context().setOffline(true);
  if (unlock) {
    await page.getByLabel('主密码 *',{exact:true}).fill(unlock);
    await click('解锁');
  }
  await page.getByText('连接工作台',{exact:true}).waitFor();
}
async function install() {
  await page.getByText('还没有安装连接器',{exact:true}).waitFor();
  await click('扩展中心');
  for (const name of ['mysql','ssh']) {
    await desktop.evaluate(({dialog},file)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
    },join(devPackages || join(root,'examples','optional'),name+'.cbp'));
    await click('导入本地插件');
    const preview=page.getByRole('dialog');
    await preview.getByText('drivers.'+name,{exact:true}).waitFor();
    assert.match(await preview.innerText(), /已验签/);
    await preview.getByRole('checkbox').check();
    await click('确认安装',preview);
    await preview.waitFor({state:'hidden'});
  }
  await click('工作台');
  await page.locator('.cb-engines [data-connector="drivers.ssh"]').waitFor();
  assert.equal(await page.locator('.cb-engines [data-connector]').count(), 2);
}
async function fillDatabase(tunnel) {
  const {host,port,user,password,database}=mysql.limited;
  await field('连接名称').fill(tunnel?tunnelName:directName);
  await field('主机地址').fill(tunnel?'mysql.internal.test':host);
  await field('端口').fill(String(tunnel?3306:port));
  await page.getByLabel('用户名',{exact:true}).fill(user);
  await pass().fill(password);
  await field('默认数据库').fill(database);
  await page.getByRole('checkbox',{name:/只读/}).check();
}
async function confirmQuery(name) {
  await button('已连接',row(name)).waitFor();
  const checked=await page.evaluate(async name=>{
    const {connections,sql}=window.nexusApi;
    const config=(await connections.list()).connections.find(c=>c.name===name);
    if(!config || !config.readOnly) throw Error('Missing read-only connection');
    const state=(await connections.getStatuses())[config.id];
    if(state.status!=='connected') throw Error('Saved session is not connected');
    const out=await sql.executeQuery(config.id,'SELECT 1 AS ok',config.database);
    if(out.hasError || Number(out.results[0]?.rows?.[0]?.ok)!==1) throw Error('Read query failed');
    const tree=await sql.getSchemaTree(config.id);
    return {id:config.id, version:state.serverVersion, viaSSH:state.sshActive,
      hostKey:config.ssh.hostFingerprint, schema:tree.databases.some(d=>d.name==='shop')};
  },name);
  assert.equal(checked.viaSSH,name!==directName);
  assert.equal(checked.hostKey,name!==directName?jump.fingerprint:undefined);
  assert.match(checked.version,/MySQL 8\./);
  assert.ok(checked.schema);
  return checked.id;
}
async function checkLanDecline(id){
  const lan={address:'192.168.137.5',peer:'192.168.137.10'};
  // Isolate adapter enumeration and decline at the OS dialog boundary. No LAN socket opens here.
  await desktop.evaluate(({BrowserWindow,dialog},address)=>{
    const os=process.getBuiltinModule('node:os');
    const original=os.networkInterfaces,originalDialog=dialog.showMessageBox;
    globalThis.restoreAdapters=()=>{os.networkInterfaces=original;dialog.showMessageBox=originalDialog;};
    os.networkInterfaces=()=>({qa:[{address,netmask:'255.255.255.0',family:'IPv4',internal:false}]});
    globalThis.lanDialogs=[];
    dialog.showMessageBox=async(owner,options)=>{
      const {title,message,detail,defaultId,cancelId,buttons,signal}=options;
      globalThis.lanDialogs.push({title,message,detail,defaultId,cancelId,buttons,live:signal?.aborted===false});
      return {response:0};
    };
    BrowserWindow.getAllWindows()[0].setSize(960,600);
  },lan.address);
  try{
    assert.deepEqual(await page.evaluate(()=>window.nexusApi.connections.lanAddresses()),[lan.address]);
    const dark=page.locator('button[title="切换深色主题"]');
    if(await dark.count())await dark.click();
    await page.locator('button[title="切换浅色主题"]').waitFor();
    await click('编辑连接 '+tunnelName,row(tunnelName));
    await click('SSH 隧道');
    await page.getByRole('checkbox',{name:/允许指定局域网设备/}).check();
    await page.getByLabel('本机局域网地址',{exact:true}).selectOption(lan.address);
    await field('获准设备 IPv4').fill(lan.peer);
    await click('刷新网卡');
    await page.getByRole('option',{name:lan.address,exact:true}).waitFor({state:'attached'});
    await field('获准设备 IPv4').focus();
    assert.equal(await field('获准设备 IPv4').inputValue(),lan.peer);
    const dialog=page.getByRole('dialog').last();
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().bottom<=innerHeight+1));
    await dialog.screenshot({path:join(qa,'connection-lan-dark.png'),animations:'disabled',scale:'css'});
    await click('仅保存');
    await dialog.waitFor({state:'hidden'});
    for(let n=1;n<=2;n++){
      const code=await page.evaluate(async id=>(await window.nexusApi.connections.connect(id)).diagnostic?.code,id);
      assert.equal(code,'SSH_LAN_DECLINED');
      const prompts=await desktop.evaluate(()=>globalThis.lanDialogs);
      assert.equal(prompts.length,n);
      const {title,message,detail,buttons,defaultId,cancelId,live}=prompts[n-1];
      assert.equal(title,'确认局域网转发');
      assert.deepEqual(buttons,['取消连接','仅本次允许']);
      assert.deepEqual([defaultId,cancelId,live],[0,0,true]);
      assert.ok(message.includes(lan.peer)&&detail.includes(lan.address+':'+fixedPort)&&detail.includes('mysql.internal.test:3306'));
      assert.ok(![mysql.limited.password,jump.config.password].some(secret=>(message+detail).includes(secret)));
      assert.ok(await page.evaluate(async id=>!(await window.nexusApi.connections.getStatuses())[id],id));
      await portClosed();
    }
    console.log('PASS dark small-window LAN selection, refresh and save, two default declines, no session or advertised port');
  }finally{await desktop.evaluate(()=>globalThis.restoreAdapters());}
}
async function testCancellation(edit) {
  await click('测试连接');
  await page.getByText('正在连接数据库服务…',{exact:true}).waitFor();
  await waitForSocket(1);
  assert.ok(await button('保存并连接').isDisabled());
  if(edit) await field('连接名称').fill('诊断演示');
  else await click('取消测试');
  await waitForSocket(0);
  await button('测试连接').waitFor();
  // Let the cancelled IPC response reach React before asserting no old result appears.
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true)))));
  assert.equal(await page.getByText(/连接测试通过|连接测试失败|连接已取消/).count(),0);
}

// A held table lock keeps SELECT pending without a busy loop, sleep function or
// fixed delay. Observe the exact statement on the server before and after cancel.
async function testQueryCancellation(connectionId) {
  const statement='SELECT id FROM qa_wait';
  const locked=await createConnection(mysql.options);
  let observer;
  try {
    observer=await createConnection(mysql.limited);
    await locked.query('CREATE TABLE qa_wait (id INT PRIMARY KEY)');
    await locked.query('INSERT INTO qa_wait VALUES (17042)');
    await locked.query('LOCK TABLES qa_wait WRITE');
    const getActive=async()=>{
      const [rows]=await observer.query('SHOW PROCESSLIST');
      return rows.find(r=>r.Info?.trim()===statement);
    };
    await click('已连接',row(tunnelName));
    await page.getByTitle('新建查询 (Ctrl+T)').click();
    const editor=page.locator('.cm-content[contenteditable="true"]:visible');
    await editor.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText(statement);
    assert.equal((await editor.innerText()).trim(),statement);
    const session=async()=>page.evaluate(async id=>(await window.nexusApi.connections.getStatuses())[id],connectionId);
    const before=await session();
    assert.ok(before?.connectedAt && before.sshActive);
    await click('运行');
    await button('取消查询').waitFor();
    const deadline=Date.now()+5000;
    let running;
    while(!(running=await getActive()) && Date.now()<deadline) await delay(40);
    assert.ok(running,'Long query was not observed on the test server');
    await click('取消查询');
    await page.getByText(/已取消查询/).first().waitFor({timeout:6500});
    assert.equal(await page.getByText('AI 一键修复此 SQL',{exact:true}).count(),0);
    await button('取消查询').waitFor({state:'hidden'});
    assert.ok(!await getActive(),'Cancelled query still running on the server');
    await locked.query('UNLOCK TABLES');
    // Run from the same editor. The server must accept the next request and return the seeded row.
    await click('运行');
    await page.getByRole('cell',{name:'17042',exact:true}).waitFor();
    assert.equal((await session())?.connectedAt,before.connectedAt);
    const rows=await page.evaluate(async ({id,statement})=>{
      const {workspace,sql}=window.nexusApi;
      const query=await sql.executeQuery(id,'SELECT 1 AS ok');
      const history=(await workspace.getHistory()).filter(h=>h.connectionId===id&&h.statement===statement);
      return {count:history.length,ok:!query.hasError && Number(query.results[0]?.rows[0]?.ok)===1};
    },{id:connectionId,statement});
    assert.ok(rows.ok && rows.count===2,'The same session must remain usable and record both attempts');
    console.log('PASS — cancelled an actual blocked query from the SQL editor, confirmed server-side stop, then queried again on the same SSH session.');
  } finally {
    await observer?.end().catch(()=>{});
    await locked.end().catch(()=>{});
  }
}

try {
  await mkdir(qa,{recursive:true});
  endpoint.listen(0,'127.0.0.1');
  await once(endpoint,'listening');
  fixedPort=await occupy();
  mysql=await startIsolatedMysql();
  jump=await startJumpHost(mysql.limited.port);
  createOfflineProfile(profile);
  await start();
  await install();
  await newForm();
  await field('连接名称').fill('回环诊断');
  await field('主机地址').fill('127.0.0.1');
  await field('端口').fill(String(endpoint.address().port));
  await page.getByLabel('用户名',{exact:true}).fill('');
  await testCancellation(false);
  await testCancellation(true);
  console.log('PASS — explicit cancellation and editing a pending test both close the socket and discard late results.');

  refuseHandshake=true;
  await click('测试连接');
  await notice().waitFor();
  const diagnostic=await notice().innerText();
  assert.match(diagnostic,/收到数据库握手前对端已断开/);
  assert.doesNotMatch(diagnostic,/密码|拒绝了当前账号|127\.0\.0\.1/);
  await notice().screenshot({path:join(qa,'connection-handshake.png'),animations:'disabled',scale:'css'});
  // Observe the generated diagnostic without modifying the user's clipboard.
  await page.evaluate(()=>{
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      writeText:async text=>{window.copiedDiagnostic=text;},
    }});
  });
  await click('复制诊断信息');
  const copied=await page.evaluate(()=>window.copiedDiagnostic);
  assert.match(copied,/mysql · handshake · (PROTOCOL_CONNECTION_LOST|ECONNRESET)/);
  assert.doesNotMatch(copied,/诊断演示|127\.0\.0\.1|cb_read|shop/);
  await click('配置 SSH 隧道');
  assert.ok(await page.getByRole('checkbox',{name:/通过 SSH 跳板机/}).isChecked());
  assert.equal(await notice().count(),0);
  await page.getByPlaceholder('bastion.company.com').fill(jump.config.host);
  await field('SSH 端口').fill(String(jump.config.port));
  await page.getByPlaceholder('ubuntu / root').fill(jump.config.username);
  await pass().fill(jump.config.password);
  await click('常规配置');
  assert.equal(await field('连接名称').inputValue(),'诊断演示');
  assert.equal(await field('端口').inputValue(),String(endpoint.address().port));
  await fillDatabase(true);
  await click('SSL / TLS');
  await click('SSH 隧道');
  assert.equal(await field('SSH 端口').inputValue(),String(jump.config.port));
  assert.ok((await pass().inputValue())===jump.config.password,'SSH password lost on tab switch');
  await click('常规配置');
  assert.equal(await field('主机地址').inputValue(),'mysql.internal.test');
  assert.ok((await pass().inputValue())===mysql.limited.password,'Database password lost on tab switch');
  console.log('PASS — handshake failure identified, safe diagnostic copied in isolation, tabs preserve independent form fields.');

  await click('保存并连接');
  await button('指纹一致，信任此主机').waitFor();
  await page.getByText(jump.fingerprint,{exact:true}).waitFor();
  assert.equal(jump.observations.logins,0);
  assert.equal(jump.observations.forwards,0);
  assert.equal(await page.evaluate(async()=> (await window.nexusApi.connections.list()).connections.length),0);
  await click('指纹一致，信任此主机');
  await page.getByText('已核对主机指纹',{exact:true}).waitFor();
  if (devPackages) await page.getByRole('checkbox',{name:/共享此跳板机/}).check();
  const portField=field('本地端口');
  await portField.fill('65536');
  await page.getByText(/本地端口应为/).waitFor();
  await portField.fill(String(fixedPort));
  const share=page.getByRole('checkbox',{name:/允许指定局域网设备/});
  await share.check();
  await field('获准设备 IPv4').fill('0.0.0.0');
  await page.getByText(/请选择本机局域网地址/).waitFor();
  await share.uncheck();
  assert.equal(await portField.inputValue(),String(fixedPort));
  await portField.focus();
  await page.keyboard.press('Tab');
  assert.ok(await share.evaluate(el=>el===document.activeElement));
  await portField.scrollIntoViewIfNeeded();
  await page.getByRole('dialog').last().screenshot({path:join(qa,'connection-port.png'),animations:'disabled',scale:'css'});
  await click('测试连接');
  await successful().waitFor();
  assert.equal(jump.observations.logins,1);
  assert.equal(held.address().port,fixedPort);
  await release();
  await click('保存并连接');
  const tunnelId=await confirmQuery(tunnelName);
  assert.ok(jump.observations.forwards>=2);
  await externalQuery();
  assert.equal(await page.evaluate(async id=>(await window.nexusApi.connections.getStatuses())[id].sshForward.port,tunnelId),fixedPort);
  console.log('PASS fixed local port, temporary test on occupied port, independent MySQL client via SSH');
  console.log('PASS — first-use fingerprint displayed before authentication, trust, test, save, SSH MySQL query.');

  await newForm();
  await fillDatabase(false);
  await click('测试连接');
  await successful().waitFor();
  await field('连接名称').fill('临时直连');
  assert.equal(await successful().count(),0);
  await field('连接名称').fill(directName);
  await click('测试连接');
  await successful().waitFor();
  await click('保存并连接');
  const directId=await confirmQuery(directName);
  assert.notEqual(tunnelId,directId);
  await desktop.close();
  desktop=undefined;
  const disk=await readFile(join(profile,'nexusdb-store.json'),'utf8');
  assert.ok(!disk.includes(mysql.limited.password) && !disk.includes(jump.config.password),'Test credential persisted without encryption');
  assert.equal(JSON.parse(disk).version,2);
  assert.ok(!JSON.parse(disk).connections && !disk.includes(directName) && !disk.includes(tunnelName));

  await start();
  const {connections:saved}=await page.evaluate(()=>window.nexusApi.connections.list());
  assert.equal(saved.length,2);
  assert.ok(saved.every(c=>!c.password && c.savedSecrets?.includes('password')));
  const tunnel=saved.find(c=>c.id===tunnelId);
  assert.deepEqual(tunnel.sshForward,{port:fixedPort});
  assert.ok(!tunnel.ssh.password && tunnel.savedSecrets?.includes('ssh.password'));
  for (const name of [directName,tunnelName]) {
    await click('连接',row(name));
    assert.equal(await confirmQuery(name),name===tunnelName?tunnelId:directId);
  }
  await externalQuery();
  jump.drop();
  await page.getByText('SSH 隧道已断开',{exact:true}).waitFor();
  await button('连接',row(tunnelName)).waitFor();
  assert.equal(await page.evaluate(async id=>!!(await window.nexusApi.connections.getStatuses())[id],tunnelId),false);
  await portClosed();
  await confirmQuery(directName);
  await click('连接',row(tunnelName));
  await confirmQuery(tunnelName);
  console.log('PASS — encrypted credentials, restart and reconnect both paths, dropped SSH session cleared, direct session unaffected.');

  replacement=await startJumpHost(mysql.limited.port);
  const changed=await page.evaluate(async ({id,port,password,jumpPassword})=>{
    const {connections}=window.nexusApi;
    const saved=(await connections.list()).connections.find(c=>c.id===id);
    const redirected={...saved,ssh:{...saved.ssh,port}};
    let refused=false;
    try { await connections.test(redirected); } catch (e) { refused=String(e).includes('原凭据'); }
    if (!refused) throw Error('更换跳板时必须阻止复用已保存凭据');
    const test=await connections.test({...redirected,password,savedSecrets:[],ssh:{...redirected.ssh,password:jumpPassword}});
    return {code:test.diagnostic?.code,prompt:!!test.diagnostic?.fingerprint,success:test.success};
  },{id:tunnelId,port:replacement.config.port,password:mysql.limited.password,jumpPassword:replacement.config.password});
  assert.deepEqual(changed,{code:'SSH_HOST_CHANGED',prompt:false,success:false});
  assert.equal(replacement.observations.logins,0);
  await confirmQuery(tunnelName);
  console.log('PASS — changed SSH host key refused, original saved tunnel still works.');
  await testQueryCancellation(tunnelId);
  await page.getByRole('button',{name:/^关闭标签页 查询/}).click();
  await click('放弃更改');
  const master = randomUUID();
  await page.evaluate(pass=>window.nexusApi.security.configure('',pass,15,true),master);
  await page.evaluate(()=>window.nexusApi.security.lock());
  await page.getByRole('heading',{name:'工作台已锁定'}).waitFor();
  await portClosed();
  await page.getByLabel('主密码 *',{exact:true}).fill(master);
  await click('解锁');
  await button('连接',row(tunnelName)).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.nexusApi.connections.getStatuses()),{});
  await click('连接',row(tunnelName));
  await confirmQuery(tunnelName);
  console.log('PASS — locking dropped both sessions, password unlock allowed SSH reconnection.');
  if (devPackages) {
    const childName='共享转发';
    const before=jump.observations.logins;
    await newForm();
    await fillDatabase(true);
    await field('连接名称').fill(childName);
    await field('主机地址').fill('second.internal.test');
    await click('SSH 隧道');
    await page.getByRole('checkbox',{name:'通过 SSH 跳板机连接'}).check();
    await page.getByLabel('跳板机配置',{exact:true}).selectOption(tunnelId);
    await page.getByText(jump.fingerprint,{exact:true}).waitFor();
    assert.equal(await pass().count(),0);
    await click('测试连接');
    await successful().waitFor();
    await click('保存并连接');
    const childId=await confirmQuery(childName);
    assert.equal(jump.observations.logins,before);
    const record=await page.evaluate(async id=>(await window.nexusApi.connections.list()).connections.find(c=>c.id===id),childId);
    assert.equal(record.ssh.sharedFrom,tunnelId);
    assert.equal(record.sshForward,undefined);
    assert.deepEqual(record.savedSecrets,['password']);
    await desktop.close();
    await start(master);
    await click('连接',row(childName));
    await confirmQuery(childName);
    await portClosed();
    await click('连接',row(tunnelName));
    await confirmQuery(tunnelName);
    await externalQuery();
    await confirmQuery(tunnelName);
    assert.equal(jump.observations.logins,before+1);
    jump.drop();
    for (const name of [childName,tunnelName]) await button('连接',row(name)).waitFor();
    console.log('PASS — shared SSH, independent MySQL queries, no duplicated login or jump secret, borrower-first restart and loss.');
  }
  if(!devPackages){
    jump.drop();
    await button('连接',row(tunnelName)).waitFor();
  }
  await checkLanDecline(tunnelId);
  assert.deepEqual(errors,[]);
} catch(error) {
  const sanitize=s=>[mysql?.limited.password,jump?.config.password,replacement?.config.password].filter(Boolean)
    .reduce((result,key)=>result.replaceAll(key,'[redacted]'),s);
  console.error(sanitize(String(error.stack||error)));
  process.exitCode=1;
} finally {
  if (process.exitCode && desktop) {
    // A failing test can leave a dirty synthetic SQL tab. Only close the isolated test profile.
    await desktop.evaluate(({app,BrowserWindow},dir)=>{
      if(app.getPath('userData')===dir) for(const win of BrowserWindow.getAllWindows()) win.destroy();
    },profile).catch(()=>{});
  }
  await desktop?.close().catch(()=>{});
  for (const socket of sockets) socket.destroy();
  endpoint.close();
  await release();
  await replacement?.close();
  await jump?.close();
  await mysql?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
