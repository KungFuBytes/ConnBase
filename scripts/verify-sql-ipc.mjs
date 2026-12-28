// Run after pnpm build with a signed candidate and a disposable MySQL test server.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import {startIsolatedMysql} from '../tests/fixtures/isolatedMysql.mjs';
import mysql from 'mysql2/promise';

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
  const exportFile=join(profile,'ipc-export.json');
  await desktop.evaluate(({dialog},file)=>{
    dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
  },exportFile);
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor({timeout:25000});
  const results=await page.evaluate(async ({id,options})=>{
    const {tools,connections,sql,io}=window.nexusApi;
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
      const literal="O'Neil; DELETE FROM ipc_data; --";
      const args=[{name:'n',type:'number',value:'1'},{name:'value',type:'text',value:literal}];
      const template='SELECT :value AS val, :value AS repeated FROM ipc_data WHERE id=:n';
      const query=await sql.executeQuery(connectionId,template,'shop',crypto.randomUUID(),args);
      if(query.hasError || query.results[0].sql!==template || query.results[0].rows[0]?.val!==literal ||
          query.results[0].rows[0].repeated!==literal) throw Error('Bound values changed');
      const planTemplate='SELECT id FROM ipc_data WHERE id=:n';
      const planWithParameter=await sql.explainQuery(connectionId,planTemplate,'shop',crypto.randomUUID(),args.slice(0,1));
      if(planWithParameter.hasError || !planWithParameter.results[0].rows.length) throw Error('Bound EXPLAIN failed');
      const illegal=await sql.executeQuery(connectionId,template+';DELETE FROM ipc_data','shop',crypto.randomUUID(),args)
        .then(()=>false,()=>true);
      if(!illegal) throw Error('Bound multi-statement input was allowed');
      const conflictResult=await sql.executeQuery(connectionId,'INSERT INTO ipc_data VALUES (:n, :value)','shop',crypto.randomUUID(),args);
      if(!conflictResult.hasError || JSON.stringify(conflictResult).includes('Neil')) throw Error('Bound failure leaked arguments');
      const boundTx=await sql.beginTransaction('parameter-check',connectionId,'shop');
      const boundWrite=await sql.executeTransaction(boundTx,'UPDATE ipc_data SET label=:value WHERE id=:n',crypto.randomUUID(),args);
      const verify=await sql.executeTransaction(boundTx,'SELECT label FROM ipc_data WHERE id=:n',crypto.randomUUID(),args.slice(0,1));
      if(boundWrite.hasError || verify.results[0].rows[0]?.label!==literal) throw Error('Bound transaction failed');
      await sql.finishTransaction(boundTx,false);
      const impact = sqlText=>sql.previewDml({connectionId,database:'shop',requestId:crypto.randomUUID(),sql:sqlText,params:[]});
      const sample = await impact("UPDATE ipc_data SET label='future' WHERE id=1");
      const refused = await impact('DELETE FROM ipc_data; DELETE FROM ipc_data').then(()=>false,()=>true);
      const unchanged = await run(read);
      const last = (await window.nexusApi.workspace.getHistory())[0];
      if (sample.matched!==1 || sample.rows[0][1]!=='before' || sample.columns[1].proposed!=='future' ||
          !refused || unchanged[0]?.label!=='before' || last.rowCount!==1 || !last.statement.startsWith('-- ') ||
          JSON.stringify(last).includes('future')) throw Error('DML impact preview failed');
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
      const phases=[];
      const detach=io.onProgress(event=>phases.push(event.phase));
      const copy=await connections.save({...saved,id:crypto.randomUUID(),name:'Transfer target',password:options.password});
      try {
        const status=await connections.connect(copy.id);
        if(status.status!=='connected')throw Error('Cannot open second isolated connection');
        await run('CREATE TABLE ipc_copy (id INT PRIMARY KEY, name VARCHAR(40))');
        const target={...grid,connectionId:copy.id,table:'ipc_copy'};
        const preview=await io.transferData({action:'preview',requestId:crypto.randomUUID(),source:grid,target,
          mapping:[{source:'id',target:'id'},{source:'label',target:'name'}]});
        if (preview.preview?.total!==1) throw Error('Invalid transfer preview');
        const result=await io.transferData({action:'apply',requestId:crypto.randomUUID(),
          token:preview.preview.token,confirmTable:target.table});
        if (result.rowCount!==1) throw Error('Unexpected transfer count');
        const output=await io.exportData({scope:'table',connectionId:copy.id,database:'shop',dbType:'mysql',
          tableOrCollection:target.table,format:'json'},crypto.randomUUID());
        if (output.rowCount!==1) throw Error('Unexpected export count');
      } finally {detach();await connections.disconnect(copy.id);}
      if (phases.join(',')!=='preview,write,commit,export') throw Error('Missing job progress: '+phases.join(','));
      return {opts,hasPlan:!!plan.results[0]?.rows.length,rejected,isolated,pending,
        snapshot:snapshot.rows,affected:savedGrid.affectedRows,conflict:conflict.success,after:await run(read)};
    } finally {await connections.disconnect(connectionId);}
  },{id:randomUUID(),options:db.options});
  assert.deepEqual(JSON.parse(await readFile(exportFile,'utf8')),[{id:1,name:'updated'}]);
  assert.deepEqual(results,{
    opts:{cancel:true,manual:true,bound:true},hasPlan:true,rejected:true,
    isolated:[{id:1,label:'before'}],pending:[{id:1,label:'pending'}],snapshot:[{id:1,label:'before'}],
    affected:1,conflict:false,after:[{id:1,label:'updated'}],
  });
  // Exercise the native production gate directly through IPC, without the editor.
  await desktop.evaluate(({dialog})=>{
    globalThis.writePrompts=[];
    globalThis.allowWrite=false;
    dialog.showMessageBox=async(_owner,options)=>{
      if (options.title==='确认生产环境操作') return {response:1};
      if (options.title!=='生产环境保护' || options.defaultId!==0 || options.cancelId!==0) throw Error('Unexpected prompt');
      globalThis.writePrompts.push(options.detail);
      return {response:globalThis.allowWrite?1:0};
    };
  });
  const protectedId=await page.evaluate(async options=>{
    const {connections,sql}=window.nexusApi;
    const original=(await connections.list()).connections.find(c=>c.name==='Isolated');
    const record=await connections.save({...original,id:crypto.randomUUID(),name:'Scoped',
      productionDatabases:['shop'],password:options.password,savedSecrets:[]});
    const connectionId=record.id;
    if((await connections.connect(connectionId)).status!=='connected') throw Error('Protected login failed');
    const check=async action=>{
      let cancelled=false;
      try {await action();} catch(error){cancelled=String(error).includes('取消生产环境');}
      if(!cancelled) throw Error('Write was not stopped');
    };
    const statement="UPDATE ipc_data SET label='must-not-be-shown' WHERE id=1";
    await check(()=>sql.executeQuery(connectionId,statement,'shop'));
    await check(()=>sql.executeQuery(connectionId,'DELETE FROM shop.ipc_data WHERE id=1','information_schema'));
    await check(()=>sql.applyMutations({connectionId,database:'shop',table:'ipc_data',
      mutations:[{type:'delete',primaryKeys:{id:1},originalValues:{label:'updated'}}]}));
    const page=await sql.executeQuery(connectionId,'SELECT * FROM ipc_data WHERE id=1','shop');
    const source=page.results[0].snapshotSource;
    const meta=await sql.prepareQueryEdit(source,0);
    if(!meta.production || meta.keys[0]?.value!==1) throw Error('Missing protected row identity');
    await check(()=>sql.applyQueryEdit({source,row:0,token:meta.token,changes:[{name:'label',value:'must-not-be-shown'}]}));
    const tx=await sql.beginTransaction('protected',connectionId,'shop');
    await check(()=>sql.executeTransaction(tx,statement,crypto.randomUUID()));
    if(!await sql.transactionActive(tx)) throw Error('Approval cancellation lost the transaction handle');
    await sql.finishTransaction(tx,false);
    const read=await sql.executeQuery(connectionId,'SELECT label FROM ipc_data WHERE id=1','shop');
    if(read.results[0].rows[0]?.label!=='updated') throw Error('A cancelled change reached MySQL');
    return connectionId;
  },db.options);
  const prompts=await desktop.evaluate(()=>{globalThis.allowWrite=true;return globalThis.writePrompts;});
  assert.equal(prompts.length,5);
  assert.ok(prompts.every(text=>!text.includes('must-not-be-shown')));
  await page.evaluate(async id=>{
    const {connections,sql}=window.nexusApi;
    try {
      const reply=await sql.executeQuery(id,'UPDATE ipc_data SET label=label WHERE id=1','shop');
      if(reply.hasError) throw Error('Approved SQL stopped');
      const page=await sql.executeQuery(id,'SELECT id,label FROM shop.ipc_data LIMIT 1','shop');
      const source=page.results[0].snapshotSource;
      const meta=await sql.prepareQueryEdit(source,0);
      const req={source,row:0,token:meta.token,changes:[{name:'label',value:'approved'}]};
      await sql.applyQueryEdit(req);
      const res=await sql.executeQuery(id,'SELECT label FROM ipc_data WHERE id=1','shop');
      const replay=await sql.applyQueryEdit(req).then(()=>true,()=>false);
      if(replay || res.results[0]?.rows[0]?.label!=='approved') throw Error('Incorrect query edit or replay');
      const tx=await sql.beginTransaction('protectedAgain',id,'shop');
      await sql.executeTransaction(tx,'UPDATE ipc_data SET label=label WHERE id=1',crypto.randomUUID());
      await sql.finishTransaction(tx,true);
    } finally {await connections.disconnect(id);}
  },protectedId);
  assert.equal(await desktop.evaluate(()=>globalThis.writePrompts.length),9);
  console.log('PASS — production guard, single-row result edits, bound SQL, EXPLAIN, transaction rollback and one-use approval.');
  const fixtureScript = join(profile,'test.sql');
  await desktop.evaluate(({dialog},file)=>{
    dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
  },fixtureScript);
  const opened = await page.evaluate(async ()=>{
    const {sql}=window.nexusApi;
    const saved = await sql.saveScript(null,'SELECT :id');
    await sql.releaseScript(saved.id);
    return sql.openScript();
  });
  assert.equal(opened.file.name,'test.sql');
  assert.equal(opened.text,'SELECT :id');
  assert.deepEqual(Object.keys(opened.file).sort(),['id','name']);
  await page.evaluate(id=>window.nexusApi.sql.saveScript(id,'SELECT :name'),opened.file.id);
  assert.equal(await readFile(fixtureScript,'utf8'),'SELECT :name');
  await writeFile(fixtureScript,'other editor');
  await assert.rejects(page.evaluate(id=>window.nexusApi.sql.saveScript(id,'conflict'),opened.file.id),/变化/);
  await page.evaluate(id=>window.nexusApi.sql.releaseScript(id),opened.file.id);
  await assert.rejects(page.evaluate(id=>window.nexusApi.sql.saveScript(id,'expired'),opened.file.id),/失效/);
  assert.equal(await readFile(fixtureScript,'utf8'),'other editor');
  const writer=await mysql.createConnection({...db.options,database:'shop'});
  try {
    await writer.query('FLUSH BINARY LOGS');
    const [logs]=await writer.query('SHOW BINARY LOGS');
    const file=logs.at(-1).Log_name;
    await writer.query("UPDATE ipc_copy SET name='after' WHERE id=1");
    await writer.query('FLUSH BINARY LOGS');
    await desktop.evaluate(({dialog},path)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
    },join(db.dataDir,file));
    const preview=await page.evaluate(()=>window.nexusApi.tools.openLocalBinlog(crypto.randomUUID()));
    assert.equal(preview.file,file);
    assert.equal(preview.rows.length,1);
    assert.equal(preview.rows[0].table,'ipc_copy');
    assert.equal(preview.rows[0].operation,'UPDATE');
    assert.match(preview.rows[0].before[1],/updated/);
    assert.match(preview.rows[0].after[1],/after/);
    console.log('PASS Electron native picker → rotated MySQL binlog → before/after row images');
  } finally {await writer.end();}
  console.log('PASS Electron → signed MySQL → protected plan, read-only impact, transactions, optimistic updates, transfer, export and script file grants');
} finally {
  try { await desktop?.close(); }
  finally {
    try { await db?.close(); }
    finally { await rm(profile,{recursive:true,force:true,maxRetries:6,retryDelay:250}); }
  }
}
