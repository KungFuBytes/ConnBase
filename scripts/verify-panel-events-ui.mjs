// Test a packaged desktop or development build with an offline, disposable user profile.
import {strict as assert} from 'node:assert';
import {createRequire} from 'node:module';
import {mkdtemp,readFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const profile=await mkdtemp(join(tmpdir(),'cb-panel-events-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.activity-monitor';
let desktop,page;
const button=(name,root=page)=>root.getByRole('button',{name,exact:true});
const card=key=>page.locator('[data-plugin="'+key+'"]');
async function library(){
  await button('扩展中心').click();
  await page.getByRole('region',{name:'已安装插件',exact:true}).waitFor();
}
async function start(){
  desktop=await _electron.launch({executablePath,cwd:project,env,timeout:35000,
    args:['--user-data-dir='+profile,...(exe?[]:[project])]});
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  await desktop.evaluate(()=>{globalThis.fetch=async()=>{throw Error('offline');};});
  page=await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(10000);
  await page.context().setOffline(true);
  await library();
}
const topics={connections:'连接事件',queries:'查询事件',transfers:'传输事件',ai:'模型事件',plugins:'插件事件'};
const categories=Object.values(topics);
const evidence=join(project,'release','qa','events');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  if(!await page.evaluate(async()=> (await window.nexusApi.tools.list()).some(tool=>tool.id==='drivers.sqlite'))){
    await setPicker(join(project,'examples/optional/sqlite.cbp'));
    const signed=await page.evaluate(async()=>{
      const {tools}=window.nexusApi;
      const rows=await tools.install((await tools.preview()).token);
      const driver=rows.find(row=>row.id==='drivers.sqlite');
      return (await tools.verifyPackage(driver.id,driver.version)).signed;
    });
    assert.equal(signed,true);
  }
  await setPicker(join(project,'examples/sdk/observe.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  for(const key of Object.keys(topics))assert.ok(text.includes('events:'+key));
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}
async function permit(name,enabled,accept=true){
  await desktop.evaluate(({dialog},{name,accept})=>{
    dialog.showMessageBox=async(_owner,opts)=>({
      response:accept && opts.message==='允许此插件订阅'+name+'？' && opts.detail.includes('本工作区所有连接')?1:0,
      checkboxChecked:false
    });
  },{name,accept});
  await button('调用权限',card(id)).click();
  const perms=page.getByRole('dialog',{name:'调用权限'});
  await button((enabled?'授权':'撤销')+' '+name,perms).click();
  await button((enabled&&accept?'撤销':'授权')+' '+name,perms).waitFor();
  await button('完成',perms).click();
  const grants=await page.evaluate(key=>window.nexusApi.plugins.getAccess(key),id);
  assert.deepEqual([grants.ai,grants.cli,grants.mcp],[false,false,false]);
  const key=Object.keys(topics).find(key=>topics[key]===name);
  assert.equal(grants['events:'+key],enabled&&accept);
}
async function open(){
  const opening=desktop.context().waitForEvent('page',{timeout:10000});
  await button('在工作台打开面板',card(id)).click();
  const child=await opening;
  child.setDefaultTimeout(10000);
  const frame=child.frameLocator('iframe');
  await frame.locator('body').evaluate(()=>{
    window.received=[];
    window.addEventListener('message',event=>{
      if(event.source===parent && event.data.type==='connbase.events')window.received.push(event.data);
    });
  });
  return {child,frame};
}
const evidenceFrom=frame=>frame.locator('body').evaluate(()=>window.received);
const event=(frame,kind)=>frame.locator('[data-kind="'+kind+'"]').first().waitFor({state:'attached'});
const stats=frame=>frame.locator('tbody tr').count();
const query=connection=>page.evaluate(async connection=>{
  const response=await window.nexusApi.sql.executeQuery(connection,"SELECT 'private-observe-input' AS privateResult",'main',crypto.randomUUID());
  return response.results[0].rows[0].privateResult;
},connection);

try{
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  await start();
  await install();
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1024,660));
  await permit('查询事件',true,false);
  const {child,frame}=await open();
  await button('订阅查询事件',frame).click();
  await frame.getByText('请先在调用权限中授权此类事件',{exact:true}).waitFor();
  assert.equal(await stats(frame),0);
  await library();
  for(const name of categories)await permit(name,true);
  await button('在工作台打开面板',card(id)).click();
  for(const name of categories){
    await button('订阅'+name,frame).click();
    await button('停止'+name,frame).waitFor();
  }
  await frame.getByText('已订阅 5 类',{exact:true}).waitFor();
  console.log('PASS user denial and five explicit event permissions, no AI invocation, MCP or CLI grant');
  await library();
  const cfg=await page.evaluate(async filePath=>{
    const {connections}=window.nexusApi;
    const now=new Date().toISOString();
    const saved=await connections.save({id:crypto.randomUUID(),type:'sqlite',env:'local',
      name:'private-observe-connection',filePath,connectorId:'drivers.sqlite',connectorSource:'local',
      host:'localhost',port:0,readOnly:false,ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now});
    if((await connections.connect(saved.id)).status!=='connected')throw Error('Cannot connect to SQLite fixture');
    return saved.id;
  },join(profile,'private-observe.sqlite'));
  await event(frame,'connection.opened');
  assert.equal(await query(cfg),'private-observe-input');
  await event(frame,'query.finished');
  const output=join(profile,'private-observe-output.json');
  await desktop.evaluate(({dialog},filePath)=>{
    dialog.showSaveDialog=async()=>({canceled:false,filePath});
  },output);
  const result=await page.evaluate(async connectionId=>{
    const {sql,io,agent}=window.nexusApi;
    const sqlText="CREATE TABLE private_observe (id INTEGER PRIMARY KEY, note TEXT);INSERT INTO private_observe VALUES(1,'private-observe-value')";
    const setup=await sql.executeQuery(connectionId,sqlText,'main',crypto.randomUUID());
    if(setup.hasError || setup.results.length!==2)throw Error('Fixture setup failed');
    const failed=await sql.executeQuery(connectionId,'SELECT * FROM private_observe_missing','main',crypto.randomUUID());
    if(!failed.hasError)throw Error('Expected SQL failure');
    const report=await io.exportData({scope:'table',dbType:'sqlite',connectionId,database:'main',
      tableOrCollection:'private_observe',format:'json'},crypto.randomUUID());
    await agent.run({runId:crypto.randomUUID(),profileId:'offline-fixture-missing',messages:[]});
    return report.rowCount;
  },cfg);
  assert.equal(result,1);
  assert.match(await readFile(output,'utf8'),/private-observe-value/);
  await event(frame,'transfer.progress');
  await event(frame,'ai.error');
  await setPicker(join(project,'examples/sdk/word-panel.cbp'));
  await page.evaluate(async()=>{
    const {tools}=window.nexusApi;
    await tools.install((await tools.preview()).token);
    await tools.setEnabled('example.word-panel',false);
    await tools.setEnabled('example.word-panel',true);
    await tools.uninstall('example.word-panel');
  });
  await event(frame,'plugin.removed');
  await button('在工作台打开面板',card(id)).click();
  const raw=await evidenceFrom(frame);
  const items=raw.flatMap(batch=>batch.events);
  assert.equal(new Set(items.map(e=>e.id)).size,items.length);
  assert.equal(new Set(raw.map(batch=>batch.service)).size,5);
  const batches=items.filter(e=>e.kind==='query.finished' && e.payload.scope==='batch');
  assert.deepEqual(batches.map(e=>e.payload.status),['ok','ok','error']);
  assert.equal(batches[1].payload.completedStatements,2);
  assert.equal(items.filter(e=>e.kind==='query.started').length,3);
  for(const text of ['private-observe','private_observe','privateResult','SELECT','localhost',profile,cfg,'example.word-panel','offline-fixture-missing']){
    assert.ok(!JSON.stringify(raw).includes(text),'event contained a forbidden field');
  }
  assert.ok(await frame.locator('body').evaluate(el=>el.scrollWidth<=innerWidth));
  await child.screenshot({path:join(evidence,'subscriptions.png')});
  await page.locator('button[title="切换深色主题"]').click();
  await frame.locator('html[data-cb-theme="dark"]').waitFor();
  await frame.getByText('已订阅 5 类',{exact:true}).waitFor();
  await child.screenshot({path:join(evidence,'subscriptions-dark.png')});
  console.log('PASS real SQLite query batches and failure, export, offline model failure, plugin lifecycle and redaction');
  await button('停止查询事件',frame).click();
  await button('订阅查询事件',frame).waitFor();
  const seen=async()=> (await evidenceFrom(frame)).filter(b=>b.service==='events:queries').length;
  const count=await seen();
  await query(cfg);
  await page.evaluate(cfg=>window.nexusApi.connections.disconnect(cfg),cfg);
  await event(frame,'connection.closed');
  assert.equal(await seen(),count);
  await button('订阅查询事件',frame).click();
  await button('停止查询事件',frame).waitFor();
  await library();
  await permit('查询事件',false);
  await button('在工作台打开面板',card(id)).click();
  await frame.getByText('查询事件权限已撤销').waitFor();
  await frame.getByText('已订阅 4 类',{exact:true}).waitFor();
  const connected=await page.evaluate(cfg=>window.nexusApi.connections.connect(cfg),cfg);
  assert.equal(connected.status,'connected');
  await query(cfg);
  await page.evaluate(cfg=>window.nexusApi.connections.disconnect(cfg),cfg);
  await frame.locator('[data-kind="connection.closed"]').nth(1).waitFor();
  assert.equal(await seen(),count);
  const opens=(await evidenceFrom(frame)).flatMap(b=>b.events).filter(e=>e.kind==='connection.opened');
  assert.equal(opens.length,2);
  assert.notEqual(opens[0].payload.session,opens[1].payload.session);
  await button('关闭标签页 工作区动态 · 面板').click();
  await library();
  const next=await open();
  await next.frame.getByText('未订阅',{exact:true}).waitFor();
  assert.equal(await stats(next.frame),0);
  console.log('PASS stop, re-subscribe, independent revoke, reconnect with new alias, close and zero history on reopen');
}finally{
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}
