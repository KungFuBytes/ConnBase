// Run after building the desktop with CONNBASE_TEST_MYSQL_HOME, CONNBASE_TEST_DEV_CBP_DIR and CONNBASE_TEST_EXE.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import mysql from 'mysql2/promise';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import {startIsolatedMysql} from '../tests/fixtures/isolatedMysql.mjs';

const {CONNBASE_TEST_EXE:exe,CONNBASE_TEST_DEV_CBP_DIR:packages}=process.env;
assert.ok(process.env.CONNBASE_TEST_MYSQL_HOME && exe && packages);
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_PATH|NODE_OPTIONS)/i.test(key))delete env[key];
}
const profile=await mkdtemp(join(tmpdir(),'connbase-mcp-cancel-'));
const query='SELECT qty FROM cb_cancel_probe';
const id=randomUUID();
const init={jsonrpc:'2.0',method:'initialize',params:{},id:1};
const call=n=>({jsonrpc:'2.0',method:'tools/call',id:n,params:{
  name:'sql_readonly_query',arguments:{connectionId:id,database:'shop',sql:query}}});
const cancel={jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:2}};
const check=message=>assert.deepEqual(JSON.parse(message.result.content[0].text).rows,[{qty:17}]);
let desktop,db,writer,monitor,child;
async function waitForQuery(expected){
  const until=Date.now()+5000;
  do{
    const [[row]]=await monitor.query("SELECT COUNT(*) AS total FROM information_schema.PROCESSLIST WHERE INFO LIKE 'SELECT qty FROM cb_cancel_probe%'");
    if(Number(row.total)===expected)return;
    await delay(45);
  }while(Date.now()<until);
  throw Error(expected?'The read did not reach MySQL':'MySQL did not stop the read');
}
async function whileLocked(run){
  await writer.query('LOCK TABLES cb_cancel_probe WRITE');
  try{await run();}finally{await writer.query('UNLOCK TABLES');}
}
try{
  db=await startIsolatedMysql();
  writer=await mysql.createConnection(db.options);
  monitor=await mysql.createConnection(db.limited);
  await writer.query('CREATE TABLE cb_cancel_probe (qty INT NOT NULL)');
  await writer.query('INSERT INTO cb_cancel_probe VALUES (17)');
  await offlineProfile.createOfflineProfile(profile);
  desktop=await _electron.launch({executablePath:resolve(exe),env,cwd:profile,timeout:35000,
    args:['--user-data-dir='+profile,'--disable-background-networking']});
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  assert.equal(await desktop.evaluate(({app})=>app.isPackaged),true);
  await desktop.evaluate(({dialog},file)=>{
    globalThis.fetch=async()=>{throw Error('offline');};
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
  },resolve(packages,'mysql.cbp'));
  const page=await desktop.firstWindow({timeout:25000});
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor({timeout:25000});
  const bridge=await page.evaluate(async({id,options})=>{
    const {tools,connections,mcp,agent}=window.nexusApi;
    const plugin=(await tools.install((await tools.preview()).token)).find(t=>t.id==='drivers.mysql');
    if(!plugin?.enabled || !(await tools.verifyPackage(plugin.id,plugin.version)).signed)throw Error('Expected signed MySQL');
    const now=new Date().toISOString();
    await connections.save({
      id,name:'只读验收',connectorId:plugin.id,connectorSource:'local',type:'mysql',env:'local',
      host:options.host,port:options.port,username:options.user,password:options.password,database:'shop',
      readOnly:true,ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    if((await connections.connect(id)).status!=='connected')throw Error('Temporary connection failed');
    await agent.saveConfig({schemaOnlyPrivacy:false,offlineMode:true});
    return mcp.updateConfig({enabled:true,port:0,allowedConnectionIds:[id]});
  },{id,options:db.limited});
  assert.ok(bridge.running);
  assert.equal(resolve(bridge.bridgeFilePath),resolve(profile,'bridge.json'));
  const {token:mcpToken}=await page.evaluate(()=>window.nexusApi.mcp.changeClient({kind:'create',
    policy:{name:'Test',connections:['*'],tools:['builtin:*','plugin:*'],discovery:'flat'}}));
  const send=(body,session)=>fetch(bridge.mcpEndpoint,{
    headers:{Authorization:'Bearer '+mcpToken,'Content-Type':'application/json',...(session?{'Mcp-Session-Id':session}:{})},
    method:body?'POST':'DELETE',body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000),
  });
  const open=async()=>{
    const reply=await send(init);
    assert.equal(reply.status,200);
    const session=reply.headers.get('Mcp-Session-Id');
    assert.ok(session);
    return session;
  };
  const a=await open(),b=await open();
  await whileLocked(async()=>{
    const active=send(call(2),a);
    await waitForQuery(1);
    assert.equal((await send(cancel,b)).status,202);
    await waitForQuery(1);
    assert.equal((await send(cancel,a)).status,202);
    assert.equal((await active).status,204);
    await waitForQuery(0);
  });
  check(await (await send(call(3),a)).json());
  assert.equal((await send(undefined,a)).status,204);
  assert.equal((await send(undefined,b)).status,204);
  console.log('PASS signed MySQL, HTTP cancellation scoped to the client, database query stopped before unlocking and next read succeeded');

  child=spawn(process.execPath,[bridge.cliScriptPath,'mcp','--bridge-file',bridge.bridgeFilePath],{
    env:{...env,NEXUS_BRIDGE_TOKEN:mcpToken},windowsHide:true,cwd:profile,timeout:20000,
  });
  const closed=new Promise(resolve=>child.once('close',resolve));
  let stdout='';
  child.stdout.setEncoding('utf8').on('data',chunk=>{stdout+=chunk;});
  const write=body=>child.stdin.write(JSON.stringify(body)+'\n');
  await whileLocked(async()=>{
    write(init);write(call(2));
    await waitForQuery(1);
    write(cancel);
    await waitForQuery(0);
  });
  write(call(3));
  child.stdin.end();
  assert.equal(await closed,0);
  const lines=stdout.trim().split(/\r?\n/).map(s=>JSON.parse(s));
  assert.deepEqual(lines.map(reply=>reply.id),[1,3]);
  check(lines[1]);
  const logs=await page.evaluate(()=>window.nexusApi.agent.getAuditLogs());
  const calls=logs.filter(l=>l.toolName==='[MCP] sql_readonly_query');
  assert.equal(calls.filter(c=>!c.success).length,2);
  assert.equal(calls.filter(c=>c.success).length,2);
  console.log('PASS packaged stdio active cancellation, read stopped before unlocking, only the new result delivered and both cancellations audited');
}finally{
  if(child && child.exitCode===null)child.kill();
  try{await desktop?.close();}finally{
    monitor?.destroy();
    writer?.destroy();
    try{await db?.close();}finally{await rm(profile,{recursive:true,force:true,maxRetries:6,retryDelay:250});}
  }
}
