// Run after pnpm build with a signed candidate and a disposable MySQL test server.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {copyFile, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {strFromU8,unzipSync} from 'fflate';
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
  db=await startIsolatedMysql({secondDatabase:true,activity:true,slowLog:true});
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
      const nestedRefused = await impact('UPDATE ipc_data SET id=ABS(id-10) WHERE id=1').then(()=>false,()=>true);
      const absolute = await impact('UPDATE ipc_data SET id=ABS(id) WHERE id=1');
      const calculated = await impact('UPDATE ipc_data SET id=id-10 WHERE id=1');
      const refused = await impact('DELETE FROM ipc_data; DELETE FROM ipc_data').then(()=>false,()=>true);
      const unchanged = await run(read);
      const last = (await window.nexusApi.workspace.getHistory())[0];
      if (sample.matched!==1 || sample.rows[0][1]!=='before' || sample.columns[1].proposed?.[0]!=='future' ||
          !nestedRefused || absolute.columns[0].proposed?.[0]!=='1' ||
          !calculated.columns[0].computed || calculated.columns[0].proposed?.[0]!=='-9' ||
          !refused || unchanged[0]?.id!==1 || unchanged[0]?.label!=='before' || last.rowCount!==1 || !last.statement.startsWith('-- ') ||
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
        const preview=await io.transferData({action:'preview',mode:'append',requestId:crypto.randomUUID(),source:grid,target,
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
  // Keep the Electron session open while another client removes an object. Catalog
  // searches and failed resolutions must not be recorded as executed SQL.
  const catalogDb=await mysql.createConnection({...db.options,database:'shop'});
  let catalogId;
  try {
    await catalogDb.query('CREATE VIEW ipc_catalog_visible AS SELECT id FROM ipc_data');
    catalogId=await page.evaluate(async()=>{
      const {connections}=window.nexusApi;
      const {id}=(await connections.list()).connections.find(c=>c.name==='Isolated');
      if((await connections.connect(id)).status!=='connected') throw Error('Catalog login failed');
      return id;
    });
    const history=()=>page.evaluate(()=>window.nexusApi.workspace.getHistory());
    const before=await history();
    const catalog=await page.evaluate(async connectionId=>{
      const call=req=>window.nexusApi.sql.catalog({connectionId,requestId:crypto.randomUUID(),...req});
      const search={action:'search',database:'shop',type:'table',field:'column',query:'LABEL',offset:0,limit:10};
      const exact={action:'resolve',database:'shop',type:'table',name:'ipc_data'};
      return {
        databases:await call({action:'databases'}),
        columns:await call(search),
        resolved:await call(exact),
        visible:await call({...exact,type:'view',name:'ipc_catalog_visible'}),
        wrongCase:(await call({...exact,name:'IPC_DATA'})).kind,
        outside:(await call({...search,database:'shopmirror'})).kind,
        injected:(await call({...search,sql:'DELETE FROM ipc_data'})).kind,
      };
    },catalogId);
    const item={database:'shop',name:'ipc_data',type:'table'};
    assert.deepEqual(catalog,{
      databases:{kind:'names',names:['shop']},
      columns:{kind:'objects',items:[{...item,column:'label'}],hasMore:false},
      resolved:{kind:'objects',items:[item],hasMore:false},
      visible:{kind:'objects',items:[{database:'shop',name:'ipc_catalog_visible',type:'view'}],hasMore:false},
      wrongCase:'error',outside:'error',injected:'error',
    });
    const [intact]=await catalogDb.query('SELECT id,label FROM ipc_data');
    assert.deepEqual(intact,[{id:1,label:'updated'}]);
    await catalogDb.query('DROP VIEW ipc_catalog_visible');
    const gone=await page.evaluate(connectionId=>window.nexusApi.sql.catalog({
      connectionId,requestId:crypto.randomUUID(),action:'resolve',database:'shop',type:'view',name:'ipc_catalog_visible',
    }),catalogId);
    assert.equal(gone.kind,'error');
    assert.deepEqual(await history(),before);
    await verifyActivity(page,catalogId,catalogDb,db.options,db.dataDir);
  } finally {
    await catalogDb.end();
    if(catalogId) await page.evaluate(id=>window.nexusApi.connections.disconnect(id),catalogId);
  }
  console.log('PASS — signed MySQL catalog IPC scopes search, rejects extra SQL and stale objects, and preserves SQL history.');
  console.log('PASS — MySQL activity IPC observes a real lock wait and its release, then rejects stale sampling after reconnect.');
  // Both tables have the same primary keys and original labels. An optimistic
  // comparison alone would not prevent a write through the wrong database.
  const matchingFile=join(profile,'same-name-matches.json');
  await desktop.evaluate(({dialog},file)=>{
    dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
  },matchingFile);
  const switched=await page.evaluate(async ()=>{
    const {connections,sql,io}=window.nexusApi;
    const {id:connectionId}=(await connections.list()).connections.find(c=>c.name==='Isolated');
    if((await connections.connect(connectionId)).status!=='connected') throw Error('Could not reopen isolated connection');
    const run=async (database,text)=>{
      const res=await sql.executeQuery(connectionId,text,database,crypto.randomUUID());
      if(res.hasError) throw Error('Same-name table query failed in '+database);
      return res.results.at(-1);
    };
    try {
      for(const database of ['shop','shopmirror']) {
        await run(database,'CREATE TABLE ipc_twins (id INT PRIMARY KEY, marker VARCHAR(32), label VARCHAR(32)) ENGINE=InnoDB');
        await run(database,"INSERT INTO ipc_twins VALUES (1,DATABASE(),'before'),(2,DATABASE(),'other'),(3,DATABASE(),'excluded')");
      }
      const find='SELECT id,marker,label FROM ipc_twins WHERE id=1';
      const first=await run('shop',find);
      const second=await run('shopmirror',find);
      if(first.rows.length!==1 || first.rows[0].marker!=='shop' ||
          second.rows.length!==1 || second.rows[0].marker!=='shopmirror') throw Error('Wrong database after switch');
      const source=second.snapshotSource;
      const meta=await sql.prepareQueryEdit(source,0);
      if(meta.target!=='Isolated / shopmirror / ipc_twins' || meta.keys[0]?.value!==1 ||
          meta.fields.find(f=>f.name==='label')?.value!=='before') throw Error('Wrong edit target');
      await sql.applyQueryEdit({source,row:0,token:meta.token,changes:[{name:'label',value:'revised'}]});
      const mirror=(await run('shopmirror',find)).rows;
      const original=(await run('shop',find)).rows;
      const filter={whereClause:'id <= 2',sortColumn:'id',sortDirection:'DESC'};
      const page=await sql.getTableData({connectionId,database:'shopmirror',table:'ipc_twins',page:1,pageSize:1,...filter});
      const exported=await io.exportData({scope:'matching',connectionId,database:'shopmirror',dbType:'mysql',
        tableOrCollection:'ipc_twins',format:'json',filter:{...filter,totalRows:page.totalRows}},crypto.randomUUID());
      if(!exported.success) throw Error('Matching export failed');
      return {original,mirror,visible:page.rows,total:page.totalRows,exported:exported.rowCount};
    } finally {await connections.disconnect(connectionId);}
  });
  const edited={id:1,marker:'shopmirror',label:'revised'};
  const other={id:2,marker:'shopmirror',label:'other'};
  assert.deepEqual(switched,{original:[{id:1,marker:'shop',label:'before'}],mirror:[edited],visible:[other],total:2,exported:2});
  assert.deepEqual(JSON.parse(await readFile(matchingFile,'utf8')),[other,edited]);
  console.log('PASS — switch databases on one connection, edit only the intended row and export matching rows across pages.');
  // Exercise the native production gate directly through IPC, without the editor.
  await desktop.evaluate(({dialog})=>{
    globalThis.writePrompts=[];
    globalThis.inputPrompts=[];
    globalThis.allowInput=false;
    globalThis.allowWrite=false;
    dialog.showMessageBox=async(_owner,options)=>{
      if(options.title==='生产环境 · 影响预览' && options.defaultId===0 && options.cancelId===0) {
        globalThis.inputPrompts.push([options.message,options.detail]);
        return {response:globalThis.allowInput?1:0};
      }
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
    const filter='private-bound-filter';
    const template='SELECT * FROM ipc_data WHERE id=:id AND label<>:omit AND id>=:id';
    const page=await sql.executeQuery(connectionId,template,'shop',crypto.randomUUID(),[
      {name:'id',type:'number',value:'1'},{name:'omit',type:'text',value:filter},
    ]);
    const source=page.results[0].snapshotSource;
    const meta=await sql.prepareQueryEdit(source,0);
    if(page.results[0].sql!==template || JSON.stringify([page,meta]).includes(filter))
      throw Error('Bound predicate exposed in result or edit preview');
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
  assert.ok(prompts.every(text=>!text.includes('must-not-be-shown') && !text.includes('private-bound-filter')));
  await page.evaluate(async id=>{
    const {connections,sql}=window.nexusApi;
    try {
      const reply=await sql.executeQuery(id,'UPDATE ipc_data SET label=label WHERE id=1','shop');
      if(reply.hasError) throw Error('Approved SQL stopped');
      const page=await sql.executeQuery(id,'SELECT p.id,p.label FROM shop.ipc_data AS p WHERE p.id=:id AND p.id>=:id LIMIT 1',
        'shop',crypto.randomUUID(),[{name:'id',type:'number',value:'1'}]);
      const source=page.results[0].snapshotSource;
      const meta=await sql.prepareQueryEdit(source,0);
      if(!meta.target.endsWith(' / shop / ipc_data')) throw Error('Unexpected alias target');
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
  assert.ok(!JSON.stringify(await page.evaluate(()=>window.nexusApi.workspace.getHistory())).includes('private-bound-filter'));
  console.log('PASS — bound SELECT edit, redacted preview, production denial, approved row and replay protection.');
  console.log('PASS — production guard, single-row result edits, bound SQL, EXPLAIN, transaction rollback and one-use approval.');
  for(const accepted of [false,true]) {
    await desktop.evaluate((_,value)=>{globalThis.allowInput=value;},accepted);
    await page.evaluate(async ({id,accepted})=>{
      const {sql,connections,workspace}=window.nexusApi;
      if((await connections.connect(id)).status!=='connected') throw Error('Protected connection unavailable');
      try {
        const preview=sql.previewDml({connectionId:id,database:'shop',requestId:crypto.randomUUID(),
          sql:"INSERT INTO ipc_data (id,label) VALUES (781,:name),(782,'protected-literal')",
          params:[{name:'name',type:'text',value:'protected-input'}]});
        if(!accepted) {
          if(!await preview.then(()=>false,e=>/取消/.test(String(e)))) throw Error('Expected production denial');
        } else {
          const value=await preview;
          const [record]=await workspace.getHistory();
          if(value.kind!=='INSERT'||value.proposedRows!==2||!value.production||value.rows[0][1].value!=='protected-input'||
              value.rows[1][1].value!=='protected-literal'||record.rowCount!==undefined||
              !record.statement.includes('拟新增 2 行')||JSON.stringify(record).includes('protected-'))
            throw Error('Incorrect INSERT preview or history');
        }
        const check=await sql.executeQuery(id,'SELECT id FROM ipc_data WHERE id IN (781,782)','shop');
        if(check.hasError || check.results[0].rows.length) throw Error('INSERT preview changed table');
      } finally {await connections.disconnect(id);}
    },{id:protectedId,accepted});
  }
  const inputs=await desktop.evaluate(()=>globalThis.inputPrompts);
  assert.equal(inputs.length,2);
  for(const [question,detail] of inputs) {
    assert.match(question,/拟新增/);
    assert.match(detail,/shop\.ipc_data.*\n.*表结构/);
    assert.doesNotMatch(detail,/protected-|781|782|VALUES|扫描整张表/);
  }
  assert.equal(await desktop.evaluate(()=>globalThis.writePrompts.length),9);
  console.log('PASS protected INSERT input denial, typed preview, no row writes, redacted native dialog and history.');
  // The production dialog must distinguish a primary-key update from a plain append.
  const prepareSync=async id=>page.evaluate(async id=>{
    const {connections,io}=window.nexusApi;
    const original=(await connections.list()).connections.find(c=>c.name==='Isolated');
    for(const key of [original.id,id]) if((await connections.connect(key)).status!=='connected') throw Error('Reconnect failed');
    const req={action:'preview',mode:'upsert',requestId:crypto.randomUUID(),
      source:{connectionId:original.id,database:'shop',table:'ipc_data'},
      target:{connectionId:id,database:'shop',table:'ipc_copy'},
      mapping:[{source:'id',target:'id'},{source:'label',target:'name'}]};
    const {preview}=await io.transferData(req);
    if(preview?.counts.update!==1 || preview.decisions[0]?.before?.name!=='updated' ||
        preview.sample[0]?.name!=='approved') throw Error('Merge review did not preserve old and new values');
    return [preview.token,original.id];
  },id);
  const sync=async ([token,sourceId])=>page.evaluate(async ({token,id,sourceId})=>{
    const {connections,sql,io}=window.nexusApi;
    try {
      const req={action:'apply',token,confirmTable:'ipc_copy',requestId:crypto.randomUUID()};
      const result=await io.transferData(req);
      const replay=await io.transferData({...req,requestId:crypto.randomUUID()});
      const read=await sql.executeQuery(id,'SELECT name FROM ipc_copy WHERE id=1','shop');
      return [result.success,replay.success,read.results[0].rows[0].name];
    } finally {await connections.disconnect(id);await connections.disconnect(sourceId);}
  },{token,id:protectedId,sourceId});
  await desktop.evaluate(()=>{globalThis.allowWrite=false;});
  assert.deepEqual(await sync(await prepareSync(protectedId)),[false,false,'updated']);
  await desktop.evaluate(()=>{globalThis.allowWrite=true;});
  assert.deepEqual(await sync(await prepareSync(protectedId)),[true,false,'approved']);
  const approvals=await desktop.evaluate(()=>globalThis.writePrompts.slice(9));
  assert.equal(approvals.length,2);
  assert.ok(approvals.every(d=>d.includes('新增或更新') && d.includes('更新 1 行') && d.includes('ipc_copy') &&
    !d.includes('approved') && !d.includes('updated')));
  console.log('PASS — protected merge preview, cancellation, replay denial, approval counts and readback.');
  // Use distinct tables so the deployment cannot affect the merge or its binlog evidence.
  const schemaFixture=await mysql.createConnection({...db.options,database:'shop'});
  try {
    await schemaFixture.query('CREATE TABLE ipc_schema_source (id INT PRIMARY KEY, note INT) ENGINE=InnoDB');
    await schemaFixture.query('CREATE TABLE ipc_schema_target (id INT PRIMARY KEY) ENGINE=InnoDB');
    await schemaFixture.query('INSERT INTO ipc_schema_target VALUES (1)');
    const start=await desktop.evaluate(()=>globalThis.writePrompts.length);
    const deploy=async allow=>{
      await desktop.evaluate((_electron,approved)=>{globalThis.allowWrite=approved;},allow);
      return page.evaluate(async connectionId=>{
        const {connections,sql}=window.nexusApi;
        if((await connections.connect(connectionId)).status!=='connected') throw Error('Deployment login failed');
        try {
          const scope={connectionId,database:'shop'};
          const source={...scope,table:'ipc_schema_source'},target={...scope,table:'ipc_schema_target'};
          const preview=await sql.schemaDeployment({action:'preview',requestId:crypto.randomUUID(),pairs:[{mode:'alter',source,target}]});
          if(preview.kind!=='preview' || !preview.plan.production || preview.plan.engine!=='mysql' ||
              preview.plan.tables.length!==1) throw Error('Missing protected schema plan');
          const [table]=preview.plan.tables;
          const [step]=table.steps;
          if(table.targetTable!==target.table || table.sourceTable!==source.table || table.steps.length!==1 ||
              step.kind!=='column' || step.name!=='note' || !step.sql.includes('ADD COLUMN')) throw Error('Unexpected schema plan');
          const columns=async()=> (await sql.getTableStructure(connectionId,'shop',target.table)).columns.map(c=>c.name);
          if((await columns()).join(',')!=='id') throw Error('Schema preview wrote to the target');
          const apply=()=>sql.schemaDeployment({action:'apply',requestId:crypto.randomUUID(),token:preview.plan.token,
            selected:[step.id],confirmTables:[target.table]});
          const result=await apply();
          const replay=await apply();
          if(replay.kind!=='error' || !/已失效|已使用/.test(replay.message)) throw Error('Schema approval was reusable');
          return {kind:result.kind,message:result.message,steps:result.report?.steps,columns:await columns()};
        } finally {await connections.disconnect(connectionId);}
      },protectedId);
    };
    const declined=await deploy(false);
    assert.equal(declined.kind,'error');
    assert.match(declined.message,/取消生产环境/);
    assert.deepEqual(declined.columns,['id']);
    const deployed=await deploy(true);
    assert.equal(deployed.kind,'report');
    assert.deepEqual(deployed.steps,[{targetTable:'ipc_schema_target',kind:'column',name:'note',status:'applied'}]);
    assert.deepEqual(deployed.columns,['id','note']);
    const [rows]=await schemaFixture.query('SELECT id,note FROM ipc_schema_target');
    assert.deepEqual(rows.map(row=>[row.id,row.note]),[[1,null]]);
    const details=await desktop.evaluate((_,offset)=>globalThis.writePrompts.slice(offset),start);
    assert.equal(details.length,2);
    assert.ok(details.every(d=>/部署表结构.*1 步.*shop.*ipc_schema_target/.test(d) && !d.includes('ALTER TABLE')));
    console.log('PASS — protected schema preview, refusal, one-use approval and independent MySQL readback.');
    await schemaFixture.query('INSERT INTO ipc_schema_source VALUES (21,83)');
    const create=async allow=>{
      await desktop.evaluate((_,value)=>{globalThis.allowWrite=value;},allow);
      return page.evaluate(async connectionId=>{
        const {connections,sql}=window.nexusApi;
        if((await connections.connect(connectionId)).status!=='connected')throw Error('Create login failed');
        try {
          const scope={connectionId,database:'shop'};
          const source={...scope,table:'ipc_schema_source'},target={...scope,table:'ipc_schema_empty'};
          const run=req=>sql.schemaDeployment({...req,requestId:crypto.randomUUID()});
          if((await run({action:'preview',pairs:[{source,target}]})).kind!=='error')throw Error('Missing deployment mode accepted');
          const res=await run({action:'preview',pairs:[{mode:'create',source,target}]});
          if(res.kind!=='preview'||!res.plan.production)throw Error('Missing protected create plan');
          const table=res.plan.tables[0],step=table.steps[0];
          if(table.mode!=='create'||table.steps.length!==1||step.kind!=='table'||step.name!==target.table||
            !step.sql.startsWith('CREATE TABLE ')||step.sql.includes('SELECT'))throw Error('Unexpected create plan');
          const apply=()=>run({action:'apply',token:res.plan.token,selected:[step.id],confirmTables:[target.table]});
          const result=await apply();
          if((await apply()).kind!=='error')throw Error('Reused table approval');
          return {kind:result.kind,steps:result.report?.steps};
        } finally {await connections.disconnect(connectionId);}
      },protectedId);
    };
    assert.equal((await create(false)).kind,'error');
    assert.equal((await schemaFixture.query("SHOW TABLES LIKE 'ipc_schema_empty'"))[0].length,0);
    assert.deepEqual(await create(true),{kind:'report',steps:[
      {targetTable:'ipc_schema_empty',kind:'table',name:'ipc_schema_empty',status:'applied'}]});
    const [empty,fields]=await schemaFixture.query('SELECT * FROM ipc_schema_empty');
    assert.deepEqual(empty,[]);
    assert.deepEqual(fields.map(c=>c.name),['id','note']);
    assert.deepEqual((await schemaFixture.query('SELECT * FROM ipc_schema_source'))[0].map(r=>[r.id,r.note]),[[21,83]]);
    const prompts=await desktop.evaluate((_,offset)=>globalThis.writePrompts.slice(offset),start+2);
    assert.equal(prompts.length,2);
    assert.ok(prompts.every(t=>/新建空表.*shop.*ipc_schema_empty/.test(t)&&!t.includes('CREATE TABLE')));
    console.log('PASS protected create refuses missing mode and replay, denial leaves no object, approval creates an empty MySQL table.');
  } finally {await schemaFixture.end();}
  // A comparison token authorizes only the selected differences, never an entire page.
  const pickDb=await mysql.createConnection({...db.options,database:'shop'});
  let pickSource;
  try {
    for(const name of ['ipc_pick_source','ipc_pick_target']) {
      await pickDb.query('CREATE TABLE '+name+' (id INT PRIMARY KEY,title VARCHAR(32),note VARCHAR(32)) ENGINE=InnoDB');
    }
    await pickDb.query("INSERT INTO ipc_pick_source VALUES (1,'pick-new','pick-whole'),(2,'pick-skip',NULL),"+
      "(3,'pick-revised','pick-ignore'),(4,'pick-unused','pick-ignore')");
    await pickDb.query("INSERT INTO ipc_pick_target VALUES (3,'pick-old','pick-keep'),(4,'pick-stay',NULL),(5,'pick-right',NULL)");
    const readPicked=async()=>{
      const [rows]=await pickDb.query('SELECT id,title,note FROM ipc_pick_target ORDER BY id');
      return rows.map(r=>[r.id,r.title,r.note]);
    };
    const before=[[3,'pick-old','pick-keep'],[4,'pick-stay',null],[5,'pick-right',null]];
    const start=await desktop.evaluate(()=>{globalThis.allowWrite=false;return globalThis.writePrompts.length;});
    pickSource=await page.evaluate(async id=>{
      const {connections}=window.nexusApi;
      const source=(await connections.list()).connections.find(c=>c.name==='Isolated');
      for(const key of [source.id,id]) if((await connections.connect(key)).status!=='connected') throw Error('Sync login failed');
      return source.id;
    },protectedId);
    const selectRows=()=>page.evaluate(async ({source,id})=>{
      const {io}=window.nexusApi;
      const base={match:{kind:'primary'},mapping:{kind:'names'},
        left:{connectionId:source,database:'shop',table:'ipc_pick_source'},
        right:{connectionId:id,database:'shop',table:'ipc_pick_target'}};
      const choices=await io.compareRows({...base,action:'fields',requestId:crypto.randomUUID()});
      if(choices.kind!=='fields' || choices.fields.join(',')!=='title,note') throw Error('Invalid ignore choices');
      const report=await io.compareRows({...base,action:'compare',ignored:['note'],requestId:crypto.randomUUID()});
      if(report.kind!=='report' || !report.sync.production || report.sync.disabled ||
          report.counts.left!==2 || report.counts.changed!==2 || report.counts.right!==1)
        throw Error('Missing protected row comparison');
      const {token}=report;
      const page=await io.compareRows({action:'page',requestId:crypto.randomUUID(),token,page:1,filter:'differences',query:''});
      if(page.kind!=='page' || page.matched!==5 || page.rowIds.length!==5 ||
          /pick-(whole|ignore|keep)/.test(JSON.stringify(page))) throw Error('Wrong comparison projection');
      const handle=key=>page.rowIds[page.rows.findIndex(row=>row.key.id===key)];
      const selected=[handle(1),handle(3)];
      if(handle(5)!==null || selected.some(key=>!key) || new Set(selected).size!==2) throw Error('Invalid row selection');
      return {token,selected,fields:['title']};
    },{source:pickSource,id:protectedId});
    const previewRows=selection=>page.evaluate(async selection=>{
      const result=await window.nexusApi.io.compareRows({action:'syncPreview',requestId:crypto.randomUUID(),...selection});
      if(/pick-(ignore|revised|keep|old|new)/.test(JSON.stringify(result))) throw Error('Sync preview leaked row values');
      return result;
    },selection);
    const stale=await selectRows();
    await pickDb.query("UPDATE ipc_pick_target SET title='pick-raced' WHERE id=3");
    const conflict=await previewRows(stale);
    assert.equal(conflict.kind,'error');
    assert.match(conflict.message,/已变化/);
    await pickDb.query("UPDATE ipc_pick_target SET title='pick-old' WHERE id=3");
    for(const [attempt,scenario] of ['decline','conflict','accept'].entries()) {
      const selection=await selectRows();
      const preview=await previewRows(selection);
      assert.equal(preview.kind,'syncPreview');
      assert.equal(preview.production,true);
      assert.deepEqual([preview.insert,preview.update,preview.fields],[1,1,['title']]);
      assert.equal(preview.rows.length,2);
      const insert=preview.rows.find(row=>row.id===selection.selected[0]);
      assert.equal(insert?.action,'insert');
      assert.deepEqual(insert.fields,['id','title','note']);
      assert.deepEqual(insert.ignoredValues,{note:'pick-whole'});
      const update=preview.rows.find(row=>row.id===selection.selected[1]);
      assert.equal(update?.action,'update');
      assert.deepEqual(update.fields,['title']);
      assert.equal('ignoredValues' in update,false);
      assert.deepEqual(await readPicked(),before);
      // Even a change outside the chosen update fields invalidates the captured full original.
      if(scenario==='conflict') await pickDb.query("UPDATE ipc_pick_target SET note='pick-raced' WHERE id=3");
      await desktop.evaluate((_,value)=>{globalThis.allowWrite=value;},scenario!=='decline');
      const result=await page.evaluate(async ({approval,token})=>{
        const {io}=window.nexusApi;
        const apply=()=>io.compareRows({action:'syncApply',requestId:crypto.randomUUID(),approval,token,confirmTable:'ipc_pick_target'});
        const result=await apply();
        const replay=await apply();
        const old=await io.compareRows({action:'page',requestId:crypto.randomUUID(),token,page:1,filter:'differences',query:''});
        if(replay.kind!=='error' || old.kind!=='error') throw Error('Old preview or comparison was reusable');
        return result;
      },{approval:preview.approval,token:selection.token});
      if(scenario==='accept') {
        assert.deepEqual(result,{kind:'synced',insert:1,update:1});
        assert.deepEqual(await readPicked(),[[1,'pick-new','pick-whole'],[3,'pick-revised','pick-keep'],...before.slice(1)]);
      } else if(scenario==='conflict') {
        assert.equal(result.kind,'error');
        assert.match(result.message,/已变化/);
        assert.deepEqual(await readPicked(),[[3,'pick-old','pick-raced'],...before.slice(1)]);
        await pickDb.query("UPDATE ipc_pick_target SET note='pick-keep' WHERE id=3");
      } else {
        assert.ok(result.kind==='canceled' || (result.kind==='error' && /取消生产环境/.test(result.message)));
        assert.deepEqual(await readPicked(),before);
      }
      assert.equal(await desktop.evaluate(()=>globalThis.writePrompts.length),start+attempt+1);
    }
    const prompts=await desktop.evaluate((_,offset)=>globalThis.writePrompts.slice(offset),start);
    assert.ok(prompts.every(d=>/同步所选差异.*新增 1 行.*更新 1 行.*shop.*ipc_pick_target/.test(d) && !d.includes('pick-')));
    console.log('PASS — protected selected sync rejected drift and replay, preserved other rows and fields, verified MySQL independently.');
    await pickDb.query('ALTER TABLE ipc_pick_source ADD UNIQUE INDEX idx_left(title)');
    await pickDb.query('ALTER TABLE ipc_pick_target ADD UNIQUE INDEX idx_right(title)');
    await pickDb.query('UPDATE ipc_pick_target SET id=33 WHERE id=3');
    const exchangeFile=join(profile,'cross-key.json');
    const promptStart=await desktop.evaluate(({dialog},path)=>{
      const original=dialog.showMessageBox;
      globalThis.exchangePrompts=[];
      globalThis.allowExchange=false;
      dialog.showSaveDialog=async(_owner,options)=>({canceled:false,
        filePath:options.defaultPath.endsWith('.xlsx') ? path+'.xlsx' : path});
      dialog.showMessageBox=async(win,opts)=>{
        if(opts.title!=='跨连接匹配键核验') return original(win,opts);
        if(opts.cancelId!==0 || opts.defaultId!==0) throw Error('Unsafe default key transfer');
        globalThis.exchangePrompts.push(opts.detail);
        return {response:globalThis.allowExchange?1:0};
      };
      return globalThis.writePrompts.length;
    },exchangeFile);
    const compareBusiness=(mapped=false)=>page.evaluate(async({from,to,mapped})=>{
      const {io}=window.nexusApi;
      const base={left:{connectionId:from,database:'shop',table:'ipc_pick_source'},
        right:{connectionId:to,database:'shop',table:'ipc_pick_target'}};
      let mapping={kind:'names'};
      if(mapped) {
        const choices=await io.compareRows({...base,action:'mapping',requestId:crypto.randomUUID()});
        if(choices.kind!=='mapping') throw Error('Missing mapping catalog');
        mapping={kind:'pairs',key:'unique',stamp:choices.stamp,pairs:[
          {left:'title',right:'product_code'},{left:'note',right:'description'}]};
        if(mapped==='partial') mapping={...mapping,kind:'partial',
          omitted:{left:['internal_cost'],right:['approver','region']}};
      }
      const keys=await io.compareRows({...base,action:'keys',mapping,requestId:crypto.randomUUID()});
      if(keys.kind!=='keys' || keys.options.length!==1) throw Error('Missing key option');
      const match={kind:'unique',stamp:keys.stamp,...keys.options[0]};
      const report=await io.compareRows({...base,action:'compare',mapping,match,ignored:[],requestId:crypto.randomUUID()});
      if(report.kind==='error') return report;
      if(report.kind!=='report' || !report.sync.production || report.sync.disabled || report.counts.changed!==1 ||
          report.counts.left!==2 || report.counts.right!==2) throw Error('Wrong business comparison');
      const {token}=report;
      const run=req=>io.compareRows({...req,requestId:crypto.randomUUID(),token});
      const view=await run({action:'page',page:1,query:'',filter:'differences'});
      if(view.kind!=='page' || view.rowIds.filter(Boolean).length!==1) throw Error('Unexpected selectable rows');
      for (const format of ['json','xlsx']) {
        const exported=await run({action:'export',format,query:'',filter:'differences'});
        if(exported.kind!=='export' || exported.format!==format || exported.rows!==5)
          throw Error(exported.message || 'Incomplete business export');
      }
      const plan=await run({action:'syncPreview',selected:view.rowIds.filter(Boolean),fields:['note']});
      if(plan.kind!=='syncPreview' || plan.insert || plan.update!==1) throw Error('Unexpected business action');
      return run({action:'syncApply',approval:plan.approval,confirmTable:'ipc_pick_target'});
    },{from:pickSource,to:protectedId,mapped});
    const denied=await compareBusiness();
    assert.equal(denied.kind,'error');
    assert.match(denied.message,/未允许跨连接/);
    assert.equal(await desktop.evaluate(()=>globalThis.writePrompts.length),promptStart);
    await desktop.evaluate(()=>{globalThis.allowExchange=true;globalThis.allowWrite=false;});
    assert.equal((await compareBusiness()).kind,'error');
    assert.deepEqual((await readPicked()).at(-1),[33,'pick-revised','pick-keep']);
    await desktop.evaluate(()=>{globalThis.allowWrite=true;});
    assert.deepEqual(await compareBusiness(),{kind:'synced',insert:0,update:1});
    const audit=await desktop.evaluate((_,offset)=>({
      exchange:globalThis.exchangePrompts,writes:globalThis.writePrompts.slice(offset),
    }),promptStart);
    assert.equal(audit.exchange.length,3);
    assert.equal(audit.writes.length,2);
    assert.ok(audit.exchange.every(d=>d.includes('ipc_pick_source') && d.includes('ipc_pick_target') && d.includes('title')));
    assert.ok(!JSON.stringify(audit).includes('pick-'));
    const exported=JSON.parse(await readFile(exchangeFile,'utf8'));
    assert.equal(exported.scope.match.kind,'unique');
    assert.ok(exported.differences.every(r=>[r.left,r.right].every(side=>!side || !Object.hasOwn(side,'id'))));
    const xlsx=unzipSync(await readFile(exchangeFile+'.xlsx'));
    const values=strFromU8(xlsx['xl/worksheets/sheet1.xml']);
    assert.ok(values.includes('pick-ignore') && values.includes('pick-keep') && values.includes('pick-right'));
    assert.ok(!values.includes('>id<') && !values.includes('>33<'));
    const scope=strFromU8(xlsx['xl/worksheets/sheet2.xml']);
    assert.ok(scope.includes('idx_left') && scope.includes('idx_right'));
    assert.deepEqual(await readPicked(),[[1,'pick-new','pick-whole'],[4,'pick-stay',null],[5,'pick-right',null],
      [33,'pick-revised','pick-ignore']]);
    console.log('PASS cross-connection key exchange and production write have separate approvals, hidden IDs and independent MySQL readback.');
    await pickDb.query('ALTER TABLE ipc_pick_target RENAME COLUMN title TO product_code, RENAME COLUMN note TO description');
    await pickDb.query("UPDATE ipc_pick_target SET description='mapped-keep' WHERE id=33");
    await desktop.evaluate(()=>{globalThis.allowExchange=false;});
    assert.match((await compareBusiness(true)).message,/未允许跨连接/);
    assert.equal(await desktop.evaluate(()=>globalThis.writePrompts.length),promptStart+2);
    const readMapped=async()=> (await pickDb.query('SELECT id,product_code,description FROM ipc_pick_target ORDER BY id'))[0]
      .map(r=>[r.id,r.product_code,r.description]);
    const retained=[[1,'pick-new','pick-whole'],[4,'pick-stay',null],[5,'pick-right',null]];
    assert.deepEqual(await readMapped(),[...retained,[33,'pick-revised','mapped-keep']]);
    await desktop.evaluate(()=>{globalThis.allowExchange=true;});
    assert.deepEqual(await compareBusiness(true),{kind:'synced',insert:0,update:1});
    const detail=await desktop.evaluate(()=>globalThis.exchangePrompts.at(-1));
    assert.ok(detail.includes('title → product_code') && !detail.includes('pick-'));
    const mapped=JSON.parse(await readFile(exchangeFile,'utf8'));
    assert.deepEqual(mapped.scope.mapping,{kind:'pairs',key:'unique',pairs:[
      {left:'title',right:'product_code'},{left:'note',right:'description'}]});
    assert.ok(!Object.hasOwn(mapped.scope.match,'stamp'));
    assert.ok(mapped.differences.every(r=>[r.left,r.right].every(side=>!side ||
      Object.keys(side).every(field=>['title','note'].includes(field)))));
    assert.deepEqual(await readMapped(),[...retained,[33,'pick-revised','pick-ignore']]);
    console.log('PASS mapped cross-connection MySQL keys, denied exchange, explicit export and scoped update.');
    await pickDb.query("ALTER TABLE ipc_pick_source ADD internal_cost VARCHAR(32) DEFAULT 'omitted-cost'");
    await pickDb.query("ALTER TABLE ipc_pick_target ADD approver VARCHAR(32) NOT NULL DEFAULT 'omitted-reviewer', ADD region INT NOT NULL DEFAULT 17");
    await pickDb.query('ALTER TABLE ipc_pick_target ALTER COLUMN approver DROP DEFAULT');
    await pickDb.query("UPDATE ipc_pick_target SET description='original', region=24 WHERE id=33");
    const privateColumns=async()=> (await pickDb.query('SELECT id,approver,region FROM ipc_pick_target ORDER BY id'))[0];
    const original=await privateColumns();
    const prior=await readMapped();
    await desktop.evaluate(()=>{globalThis.allowExchange=false;globalThis.allowWrite=false;});
    assert.match((await compareBusiness('partial')).message,/未允许跨连接/);
    assert.equal(await desktop.evaluate(()=>globalThis.writePrompts.length),promptStart+3);
    await desktop.evaluate(()=>{globalThis.allowExchange=true;});
    assert.equal((await compareBusiness('partial')).kind,'error');
    assert.deepEqual(await readMapped(),prior);
    await desktop.evaluate(()=>{globalThis.allowWrite=true;});
    assert.deepEqual(await compareBusiness('partial'),{kind:'synced',insert:0,update:1});
    assert.equal(await desktop.evaluate(()=>globalThis.writePrompts.length),promptStart+5);
    assert.deepEqual(await readMapped(),[...retained,[33,'pick-revised','pick-ignore']]);
    assert.deepEqual(await privateColumns(),original);
    const partial=await readFile(exchangeFile,'utf8');
    assert.deepEqual(JSON.parse(partial).scope.mapping,{...mapped.scope.mapping,kind:'partial',
      omitted:{left:['internal_cost'],right:['approver','region']}});
    const promptsAfter=await desktop.evaluate(()=>[globalThis.writePrompts.slice(-2),globalThis.exchangePrompts.slice(-3)]);
    const workbook=Object.values(unzipSync(await readFile(exchangeFile+'.xlsx'))).map(v=>strFromU8(v)).join('');
    assert.doesNotMatch(partial+workbook+JSON.stringify(promptsAfter),/omitted-cost|omitted-reviewer/);
    console.log('PASS partial mapping, separate MySQL exchange and production gates, private fields preserved and omitted from exports.');
  } finally {
    try {
      if(pickSource) await page.evaluate(async ids=>{
        for(const id of ids) await window.nexusApi.connections.disconnect(id);
      },[protectedId,pickSource]);
    } finally {await pickDb.end();}
  }
  const csvDb=await mysql.createConnection({...db.options,database:'shop'});
  try {
    await csvDb.query('CREATE TABLE ipc_csv (id INT PRIMARY KEY,label VARCHAR(60)) ENGINE=InnoDB');
    const path=join(profile,'导入验收.csv');
    await writeFile(path,'id,label\r\n1,private-csv-one\r\n2,"列,二"');
    const start=await desktop.evaluate(({dialog},path)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
      return globalThis.writePrompts.length;
    },path);
    for(const allow of [false,true]){
      await desktop.evaluate((_,flag)=>{globalThis.allowWrite=flag;},allow);
      const reply=await page.evaluate(async connectionId=>{
        const {connections,io}=window.nexusApi;
        if((await connections.connect(connectionId)).status!=='connected') throw Error('CSV connection failed');
        try {
          const base={connectionId,dbType:'mysql',database:'shop',tableOrCollection:'ipc_csv',format:'csv'};
          const preview=await io.importCsvStream({...base,action:'preview',requestId:crypto.randomUUID()});
          if(preview.filePath!=='导入验收.csv' || preview.preview?.total!==2) throw Error(preview.error || 'CSV preview failed');
          const {token,mapping}=preview.preview;
          mapping[0].conversion='integer';
          const request={...base,action:'apply',token,mapping,requestId:crypto.randomUUID()};
          const result=await io.importCsvStream(request);
          const replay=await io.importCsvStream({...request,requestId:crypto.randomUUID()});
          if(replay.success) throw Error('Repeated CSV approval');
          return result;
        } finally {await connections.disconnect(connectionId);}
      },protectedId);
      if(allow) assert.equal(reply.importedCount,2,reply.error);
      else assert.equal(reply.canceled,true,reply.error);
      assert.deepEqual((await csvDb.query('SELECT id,label FROM ipc_csv ORDER BY id'))[0],
        allow?[{id:1,label:'private-csv-one'},{id:2,label:'列,二'}]:[]);
    }
    const details=await desktop.evaluate((_,start)=>globalThis.writePrompts.slice(start),start);
    assert.equal(details.length,2);
    assert.ok(details.every(d=>/CSV 严格追加.*2 行.*shop.*ipc_csv/.test(d) && !/private-csv|导入验收/.test(d)));
    console.log('PASS protected streaming CSV, masked confirmation, denial, single use and independent MySQL readback');
    await csvDb.query('ALTER TABLE ipc_csv ADD UNIQUE INDEX uq_label(label),ADD price INT NOT NULL DEFAULT 10');
    await writeFile(path,'label,price\r\nprivate-csv-one,50\r\n"列,二",30');
    const prior=await desktop.evaluate(()=>globalThis.writePrompts.length);
    for(const allow of [false,true]){
      await desktop.evaluate((_,flag)=>{globalThis.allowWrite=flag;},allow);
      const reply=await page.evaluate(async connectionId=>{
        const {connections,io}=window.nexusApi;
        if((await connections.connect(connectionId)).status!=='connected') throw Error('Business connection failed');
        try {
          const base={connectionId,dbType:'mysql',database:'shop',tableOrCollection:'ipc_csv',format:'csv'};
          const start=await io.importData({...base,action:'preview',mode:'update'});
          if(!start.preview?.uniqueKeys?.some(k=>k.index==='uq_label')) throw Error(start.error || 'Missing unique key');
          const {token,mapping}=start.preview;
          const diff=await io.importData({...base,action:'compare',token,mapping,match:{kind:'unique',index:'uq_label'}});
          if(diff.review?.rows.length!==2) throw Error(diff.error || 'Missing price differences');
          const selection=diff.review.rows.map(({position})=>({position,fields:['price']}));
          const recheck=await io.importData({...base,action:'recheck',token:diff.review.token,selection});
          if(!recheck.review) throw Error(recheck.error || 'Recheck failed');
          const request={...base,action:'update',token:recheck.review.token,selection};
          const result=await io.importData(request);
          if(result.success && (await io.importData(request)).success) throw Error('Repeated business update');
          return result;
        } finally {await connections.disconnect(connectionId);}
      },protectedId);
      if(allow) assert.equal(reply.importedCount,2,reply.error);
      else assert.equal(reply.success,false);
      assert.deepEqual((await csvDb.query('SELECT price FROM ipc_csv ORDER BY id'))[0],
        allow?[{price:50},{price:30}]:[{price:10},{price:10}]);
    }
    const businessDetails=await desktop.evaluate((_,start)=>globalThis.writePrompts.slice(start),prior);
    assert.equal(businessDetails.length,2);
    assert.ok(businessDetails.every(d=>/业务键.*2 行.*2 个单元格.*shop.*ipc_csv/.test(d) && !/private-csv|导入验收/.test(d)));
    console.log('PASS protected business update, masked confirmation, denial, single use and independent MySQL readback');
    await writeFile(path,'label,price\r\nprivate-csv-one,72\r\n"列,二",33');
    const beforeReview=await desktop.evaluate(()=>globalThis.writePrompts.length);
    for(const allow of [false,true]){
      await desktop.evaluate((_,flag)=>{globalThis.allowWrite=flag;},allow);
      const result=await page.evaluate(async connectionId=>{
        const {connections,io}=window.nexusApi;
        if((await connections.connect(connectionId)).status!=='connected') throw Error('CSV review connection failed');
        try {
          const send=command=>io.importCsvStream({connectionId,dbType:'mysql',database:'shop',
            tableOrCollection:'ipc_csv',format:'csv',requestId:crypto.randomUUID(),...command});
          const preview=await send({action:'review-preview'});
          if(!preview.preview || preview.preview.total!==2) throw Error(preview.error || 'CSV preview failed');
          const {token,mapping}=preview.preview;
          mapping[1].conversion='integer';
          const {csvReview,error}=await send({action:'compare',match:{kind:'unique',index:'uq_label'},token,mapping});
          if(!csvReview || csvReview.writeRestriction || csvReview.counts.changed!==2)
            throw Error(error || csvReview?.writeRestriction || 'Missing CSV price differences');
          const request={action:'update',token:csvReview.token,selection:[{position:2,fields:['price']}]};
          const saved=await send(request);
          if((await send(request)).success) throw Error('Reused CSV review token');
          return saved;
        } finally {await connections.disconnect(connectionId);}
      },protectedId);
      if(allow) assert.equal(result.importedCount,1,result.error);
      else assert.equal(result.canceled,true,result.error);
      assert.deepEqual((await csvDb.query('SELECT price FROM ipc_csv ORDER BY id'))[0],
        [{price:allow?72:50},{price:30}]);
    }
    const notices=await desktop.evaluate((_,start)=>globalThis.writePrompts.slice(start),beforeReview);
    assert.equal(notices.length,2);
    assert.ok(notices.every(d=>/CSV 更新已有记录.*1 行.*shop.*ipc_csv/.test(d) && !/private-csv|导入验收|列,二/.test(d)));
    console.log('PASS protected paged CSV update, masked denial and approval, one price persisted, no token reuse');
  } finally {await csvDb.end();}
  // The temporary profile has no workspace password. OS lock must still revoke every grant.
  await desktop.evaluate(({dialog})=>{
    globalThis.canUnlock=false;
    globalThis.nativeWrites=[];
    dialog.showMessageBox=async(_win,options)=>{
      if(options.title==='确认生产环境操作') return {response:1};
      if(options.defaultId!==0 || options.cancelId!==0) throw Error('Unsafe default confirmation');
      if(options.title==='临时写入授权') return {response:globalThis.canUnlock?1:0};
      if(options.title!=='生产环境保护') throw Error('Unexpected temporary action');
      globalThis.nativeWrites.push(options.detail);
      return {response:globalThis.allowWrite?1:0};
    };
  });
  const scope=await page.evaluate(async options=>{
    const {connections,sql}=window.nexusApi;
    const src=(await connections.list()).connections.find(c=>c.name==='Isolated');
    const config=await connections.save({...src,id:crypto.randomUUID(),name:'Temporary test',
      productionDatabases:['shop'],readOnly:true,password:options.password,savedSecrets:[]});
    if((await connections.connect(config.id)).status!=='connected') throw Error('Read-only login failed');
    const body={connectionId:config.id,database:'shop',tab:crypto.randomUUID()};
    const denied=await sql.openTemporaryWrite({...body,minutes:1}).then(()=>false,()=>true);
    if(!denied) throw Error('Ignored native denial');
    return body;
  },db.options);
  await desktop.evaluate(()=>{globalThis.canUnlock=true;globalThis.allowWrite=false;});
  const req={...scope,sql:'UPDATE ipc_data SET label=:v WHERE id=:n',
    params:[{name:'n',type:'number',value:'1'},{name:'v',type:'text',value:"temp' ; --"}]};
  await page.evaluate(async ({scope,req})=>{
    const {sql}=window.nexusApi;
    const {token}=await sql.openTemporaryWrite({...scope,minutes:1});
    let stopped=false;
    try{await sql.executeTemporaryWrite({...req,token,requestId:crypto.randomUUID()});}
    catch(e){stopped=String(e).includes('取消');}
    if(!stopped) throw Error('Missing production gate on temporary write');
    await sql.revokeTemporaryWrite(token).catch(()=>{});
  },{scope,req});
  await desktop.evaluate(()=>{globalThis.allowWrite=true;});
  const active=await page.evaluate(async ({scope,req})=>{
    const {connections,sql,workspace}=window.nexusApi;
    const {connectionId:id}=scope;
    const read=async()=> (await sql.executeQuery(id,'SELECT label FROM ipc_data WHERE id=1','shop')).results[0].rows[0].label;
    if(await read()!=='approved') throw Error('Cancelled write altered data');
    const {token}=await sql.openTemporaryWrite({...scope,minutes:5});
    const plain=await sql.executeQuery(id,"UPDATE ipc_data SET label='bad' WHERE id=1",'shop').then(r=>r.hasError,()=>true);
    if(!plain || await read()!=='approved') throw Error('Primary session became writable');
    const result=await sql.executeTemporaryWrite({...req,token,requestId:crypto.randomUUID()});
    if(result.hasError || result.results[0]?.affectedRows!==1 || await read()!==req.params[1].value) throw Error('Temporary transaction failed');
    const history=(await workspace.getHistory())[0];
    if(history.temporaryWrite!==true || history.statement!=='-- 临时写入 · 单条事务' || history.status!=='success' ||
        history.rowCount!==1 || JSON.stringify(history).includes("temp'")) throw Error('Unexpected temporary write history');
    const saved=(await connections.list()).connections.find(c=>c.id===id);
    if(!saved.readOnly || (await sql.executionOptions(id)).manual || !await sql.beginTransaction('forbidden',id,'shop').then(()=>false,()=>true)) throw Error('Read-only bypassed');
    return token;
  },{scope,req});
  const details=await desktop.evaluate(({powerMonitor})=>{
    powerMonitor.emit('lock-screen');
    return globalThis.nativeWrites;
  });
  assert.ok(details.length>=2 && details.every(d=>!d.includes("temp'")));
  await page.evaluate(async ({req,token})=>{
    const {sql,connections}=window.nexusApi;
    const stopped=await sql.executeTemporaryWrite({...req,token,requestId:crypto.randomUUID()}).then(()=>false,()=>true);
    if(!stopped) throw Error('OS lock did not revoke access');
    await connections.disconnect(req.connectionId);
  },{req,token:active});
  console.log('PASS — separate one-statement write, production cancellation, original read-only session, redaction and OS lock revocation.');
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
    // The previous approved sync updated this same row. Check its persisted binlog image.
    assert.match(preview.rows[0].before[1],/approved/);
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

// Both native clients belong to the disposable server. Keep snapshots and session
// tokens inside the renderer, including failed assertions and reconnect checks.
async function verifyActivity(page,connectionId,holder,options,dataDir) {
  let waiter,monitor,phase='initial sample';
  try {
    waiter=await mysql.createConnection({...options,database:'shop'});
    monitor=await page.evaluateHandle(async ({connectionId,blocker,session})=>{
      const {sql,connections,workspace}=window.nexusApi;
      const history=JSON.stringify(await workspace.getHistory());
      const request=extra=>sql.activity({connectionId,database:'shop',requestId:crypto.randomUUID(),...extra});
      const rejected=extra=>request(extra).then(()=>false,()=>true);
      let sessionToken=null;
      async function sample() {
        const result=await request({sessionToken});
        if(result.engine!=='mysql'||result.database!=='shop'||result.notice||
           typeof result.sessionToken!=='string'||!/^[0-9a-f]{64}$/.test(result.sessionToken)||
           (sessionToken!==null&&sessionToken!==result.sessionToken)) throw Error();
        sessionToken=result.sessionToken;
        for(const part of [result.queries,result.transactions,result.locks]) {
          if(part.error||part.truncated||!Array.isArray(part.rows)||part.rows.some(row=>
            Object.keys(row).some(key=>!['session','seconds','operation','state','blocker'].includes(key)))) throw Error();
        }
        if(/ipc_data|ipc-private|127\.0\.0\.1/.test(JSON.stringify(result))) throw Error();
        return result;
      }
      if(!(await rejected({}))||!(await rejected({sessionToken:'invalid'}))||(await sample()).locks.rows.length) throw Error();
      return {
        async waitForLock(waiting) {
          const until=Date.now()+12000;
          do {
            const {queries,transactions,locks}=await sample();
            const active=id=>transactions.rows.some(r=>r.session===id);
            if(waiting) {
              if(locks.rows.some(r=>r.session===session&&r.blocker===blocker&&r.seconds>=1)&&
                 active(session)&&active(blocker)&&queries.rows.some(r=>r.session===session&&r.operation==='UPDATE')) return locks.sampledAt;
            } else if(!locks.rows.length&&!active(session)&&!active(blocker)) return;
            await new Promise(done=>setTimeout(done,250));
          } while(Date.now()<until);
          throw Error();
        },
        async reconnect() {
          const previous=sessionToken;
          await connections.disconnect(connectionId);
          if((await connections.connect(connectionId)).status!=='connected'||!(await rejected({sessionToken:previous}))) throw Error();
          sessionToken=null;
          if((await sample()).locks.rows.length||sessionToken===previous) throw Error();
          await sample();
          if(JSON.stringify(await workspace.getHistory())!==history) throw Error();
        },
      };
    },{connectionId,blocker:holder.threadId,session:waiter.threadId});
    phase='lock wait';
    await waiter.beginTransaction();
    await holder.beginTransaction();
    let pending,anchor;
    try {
      await holder.query("UPDATE ipc_data SET label='ipc-private-holder' WHERE id=1");
      pending=waiter.query("UPDATE ipc_data SET label='ipc-private-waiter' WHERE id=1")
        .then(([result])=>result.affectedRows===1,()=>false);
      anchor=await monitor.evaluate(m=>m.waitForLock(true));
    } finally {await holder.rollback();}
    phase='lock release';
    if(!await pending) throw Error();
    await waiter.rollback();
    await monitor.evaluate(m=>m.waitForLock(false));
    const [[row]]=await holder.query('SELECT label FROM ipc_data WHERE id=1');
    if(row.label!=='updated') throw Error();
    phase='slow log selection';
    await holder.query('FLUSH SLOW LOGS');
    const copy=join(profile,'ipc-snapshot.log');
    await copyFile(join(dataDir,'slow-test.log'),copy);
    const lines=(await readFile(copy,'utf8')).split(/\r?\n/);
    const update=lines.findIndex(line=>line.startsWith("UPDATE ipc_data SET label='ipc-private-waiter'"));
    const metric=lines.slice(0,update).findLastIndex(line=>line.startsWith('# Query_time:'));
    if(update<=0||metric<0||!Number.isSafeInteger(anchor)) throw Error();
    const picker=await desktop.evaluateHandle(({dialog},path)=>{
      const previous=dialog.showOpenDialog;
      let opens=0;
      dialog.showOpenDialog=async(_win,opts)=>{
        opens++;
        if(!opts.properties.includes('dontAddToRecent'))throw Error();
        return {canceled:false,filePaths:[path]};
      };
      return ()=>{dialog.showOpenDialog=previous;return opens;};
    },copy);
    try {
      await page.evaluate(async({anchor,line})=>{
        const sql=window.nexusApi.sql;
        const read=scope=>sql.slowLog({requestId:crypto.randomUUID(),format:'mysql',...scope});
        const range={from:anchor-60000,to:anchor+60000};
        for(const bad of [{},{window:range,path:'external'},{window:{from:anchor,to:anchor}},
            {window:{...range,sql:'external'}}]) {
          if(!await read(bad).then(()=>false,()=>true)) throw Error();
        }
        const match=await read({window:range});
        if(match?.window?.from!==range.from||match.window.to!==range.to||
          !match.groups.some(g=>g.operation==='UPDATE'&&g.slowestLine===line&&g.slowestAt>=range.from&&g.slowestAt<range.to)||
          /ipc-snapshot|ipc_data|ipc-private|127\.0\.0\.1/.test(JSON.stringify(match))) throw Error();
        const old=await read({window:{from:0,to:60000}});
        if(old.count!==0||old.outsideWindow<1) throw Error();
        const all=await read({window:null});
        if(all.window!==null||all.count<match.count||all.outsideWindow!==0) throw Error();
      },{anchor,line:metric+1});
    } finally {
      const opened=await picker.evaluate(restore=>restore());
      await picker.dispose();
      if(opened!==3) throw Error();
    }
    console.log('PASS slow log IPC rejects malformed requests before opening, matches the blocked UPDATE and preserves full-file mode');
    phase='reconnect';
    await monitor.evaluate(m=>m.reconnect());
  } catch {
    throw Error('MySQL activity IPC failed during '+phase);
  } finally {
    waiter?.destroy();
    await monitor?.dispose();
  }
}
