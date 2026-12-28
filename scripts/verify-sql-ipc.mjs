// Run after pnpm build with a signed candidate and a disposable MySQL test server.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import {startIsolatedMysql} from '../tests/fixtures/isolatedMysql.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
assert(process.env.CONNBASE_TEST_DEV_CBP_DIR && process.env.CONNBASE_TEST_MYSQL_HOME,
  'Set CONNBASE_TEST_DEV_CBP_DIR and CONNBASE_TEST_MYSQL_HOME for the isolated SQL test.');
const candidate=resolve(process.env.CONNBASE_TEST_DEV_CBP_DIR,'mysql.cbp');
const env = {...process.env};
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key)) delete env[key];
}
const profile=await mkdtemp(join(tmpdir(),'connbase-sql-ipc-'));
let desktop, db;
try {
  db=await startIsolatedMysql();
  await offlineProfile.createOfflineProfile(profile);
  desktop=await _electron.launch({
    executablePath:createRequire(import.meta.url)('electron'),env,cwd:root,timeout:35000,
    args:['--user-data-dir='+profile,'--disable-background-networking',root],
  });
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  await desktop.evaluate(({dialog},file)=>{
    globalThis.fetch=async()=>{throw Error('Offline test');};
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
  },candidate);
  const page=await desktop.firstWindow({timeout:20000});
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor({timeout:25000});
  const results=await page.evaluate(async ({id,options})=>{
    const {tools,connections,sql}=window.nexusApi;
    const preview=await tools.preview();
    await tools.install(preview.token);
    const now=new Date().toISOString();
    const saved=await connections.save({
      id,name:'Isolated',connectorId:'drivers.mysql',connectorSource:'local',type:'mysql',env:'local',
      host:options.host,port:options.port,username:options.user,password:options.password,database:'shop',
      readOnly:false,ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    const connectionId=saved.id;
    const state=await connections.connect(connectionId);
    if(state.status!=='connected')throw Error('Could not connect to test server');
    const opts=await sql.executionOptions(connectionId);
    const run=async text=>{
      const result=await sql.executeQuery(connectionId,text,'shop',crypto.randomUUID());
      if(result.hasError) throw Error('Isolated SQL failed');
      return result.results.at(-1).rows;
    };
    const read='SELECT id, label FROM ipc_data ORDER BY id';
    try {
      await run("CREATE TABLE ipc_data (id INT PRIMARY KEY, label VARCHAR(40)); INSERT INTO ipc_data VALUES(1,'before')");
      const plan=await sql.explainQuery(connectionId,read,'shop',crypto.randomUUID());
      const rejected=await sql.explainQuery(connectionId,read+'; DELETE FROM ipc_data','shop').then(()=>false,()=>true);
      const token=await sql.beginTransaction('tab1',connectionId,'shop');
      const update=await sql.executeTransaction(token,"UPDATE ipc_data SET label='pending' WHERE id=1",crypto.randomUUID());
      if(update.hasError)throw Error('Manual UPDATE failed');
      const isolated=await run(read);
      const pending=(await sql.executeTransaction(token,read,crypto.randomUUID())).results[0].rows;
      await sql.finishTransaction(token,false);
      const grid={connectionId,database:'shop',table:'ipc_data'};
      const snapshot=await sql.getTableData({...grid,page:1,pageSize:10});
      const change={type:'update',primaryKeys:{id:1},originalValues:{label:'before'},changes:{label:'updated'}};
      const savedGrid=await sql.applyMutations({...grid,mutations:[change]});
      const conflict=await sql.applyMutations({...grid,mutations:[{type:'insert',values:{id:2,label:'rollback'}},change]});
      return {opts,hasPlan:!!plan.results[0]?.rows.length,rejected,isolated,pending,
        snapshot:snapshot.rows,affected:savedGrid.affectedRows,conflict:conflict.success,after:await run(read)};
    } finally {await connections.disconnect(connectionId);}
  },{id:randomUUID(),options:db.options});
  assert.deepEqual(results,{
    opts:{cancel:true,manual:true},hasPlan:true,rejected:true,
    isolated:[{id:1,label:'before'}],pending:[{id:1,label:'pending'}],snapshot:[{id:1,label:'before'}],
    affected:1,conflict:false,after:[{id:1,label:'updated'}],
  });
  console.log('PASS Electron → signed MySQL → protected plan, transaction isolation and optimistic updates');
} finally {
  try { await desktop?.close(); }
  finally {
    try { await db?.close(); }
    finally { await rm(profile,{recursive:true,force:true,maxRetries:6,retryDelay:250}); }
  }
}
