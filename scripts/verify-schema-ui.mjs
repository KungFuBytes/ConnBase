// node scripts/verify-schema-ui.mjs <win-unpacked/ConnBase.exe> <sqlite.cbp>
// Real packaged Electron, signed SQLite connector and UI. Never use an existing profile.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';

assert.equal(process.platform,'win32');
assert.equal(process.argv.length,4,'Pass win-unpacked/ConnBase.exe and sqlite.cbp');
const executablePath=await realpath(resolve(process.argv[2]));
const plugin=await realpath(resolve(process.argv[3]));
assert.equal(basename(executablePath).toLowerCase(),'connbase.exe');
assert.equal(basename(dirname(executablePath)).toLowerCase(),'win-unpacked');
assert.equal(basename(plugin).toLowerCase(),'sqlite.cbp');
const digest=createHash('sha256').update(await readFile(plugin)).digest('hex');
const env={...process.env};
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}

const temporaryRoot=await realpath(tmpdir());
const profile=await mkdtemp(join(temporaryRoot,'ConnBase-schema-'));
assert.equal(dirname(profile),temporaryRoot);
assert.equal(await realpath(profile),profile);
let desktop;
try {
  desktop=await _electron.launch({
    executablePath, cwd:profile, env, timeout:45000,
    args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  const page=await desktop.firstWindow({timeout:45000});
  const paths=await desktop.evaluate(({app})=>({
    profile:app.getPath('userData'), argument:app.commandLine.getSwitchValue('user-data-dir'),
    exe:app.getPath('exe'), packaged:app.isPackaged,
  }));
  assert.ok(paths.packaged);
  assert.equal(await realpath(paths.profile),profile);
  assert.equal(await realpath(paths.argument),profile);
  assert.equal(await realpath(paths.exe),executablePath);
  console.log('PASS packaged executable and isolated temporary profile verified');
  await page.context().setOffline(true);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(18000);
  await page.getByText('连接工作台',{exact:true}).waitFor();
  assert.equal(fileURLToPath(page.url()),join(dirname(executablePath),'resources','app.asar','dist','index.html'));
  assert.equal(await page.evaluate(async()=> (await window.nexusApi.connections.list()).connections.length),0);

  // Supply one path to the native file picker. Installation, verification, all database
  // requests and every deployment step go through the packaged application's own code.
  await desktop.evaluate(({dialog},file)=>{
    const original=dialog.showOpenDialog;
    dialog.showOpenDialog=async()=>{
      dialog.showOpenDialog=original;
      return {canceled:false,filePaths:[file]};
    };
  },plugin);
  const receipt=await page.evaluate(async()=>{
    const {tools}=window.nexusApi;
    const preview=await tools.preview();
    const toolsAfterInstall=await tools.install(preview.token);
    const driver=toolsAfterInstall.find(t=>t.id==='drivers.sqlite');
    if (!driver?.enabled || !driver.connector.profile.capabilities.includes('sql.schema-session'))
      throw Error('SQLite schema capability unavailable');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS SQLite',receipt.version,'verified signature, package digest and schema capability');

  const {source,target}=await page.evaluate(async paths=>{
    const {connections,sql}=window.nexusApi;
    async function create(name,filePath,statements) {
      const now=new Date().toISOString();
      const cfg=await connections.save({
        id:crypto.randomUUID(),type:'sqlite',env:'local',name,filePath,
        connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly:false,
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
      });
      if (cfg.filePath!==filePath || cfg.type!=='sqlite') throw Error('Unexpected fixture target');
      const connected=await connections.connect(cfg.id);
      if (connected.status!=='connected') throw Error('Unable to open local fixture');
      for (const text of statements) {
        const result=await sql.executeQuery(cfg.id,text,'main');
        if (result.hasError) throw Error('Unable to initialize local fixture');
      }
      const {databases}=await sql.getSchemaTree(cfg.id);
      if (databases.length!==1) throw Error('Ambiguous SQLite database');
      return {id:cfg.id,database:databases[0].name};
    }
    const source=await create('结构参考',paths.source,[
      'CREATE TABLE catalog_source (id INTEGER PRIMARY KEY, title TEXT, memo TEXT)',
      'CREATE INDEX idx_catalog_memo ON catalog_source(memo)',
      "INSERT INTO catalog_source VALUES(10,'private-source','initial')",
      'CREATE TABLE summary_source (id INTEGER PRIMARY KEY, title TEXT, rank_code INTEGER)',
      'CREATE INDEX idx_summary_title_rank ON summary_source(title, rank_code)',
      "INSERT INTO summary_source VALUES(20,'private-source',42)",
    ]);
    const target=await create('结构目标',paths.target,[
      'CREATE TABLE catalog_target (id INTEGER PRIMARY KEY, title TEXT)',
      "INSERT INTO catalog_target VALUES(1,'private-target'),(2,NULL)",
      'CREATE TABLE summary_target (id INTEGER PRIMARY KEY, title TEXT)',
      "INSERT INTO summary_target VALUES(3,'private-target')",
    ]);
    return {source,target};
  },{source:join(profile,'reference.sqlite'),target:join(profile,'目标表结构.sqlite')});
  assert.notEqual(source.id,target.id);
  assert.equal(source.database,'reference.sqlite');
  assert.equal(target.database,'目标表结构.sqlite');

  const readTables=reconnect=>page.evaluate(async ({target,reconnect})=>{
    const {connections,sql}=window.nexusApi;
    if (reconnect) {
      await connections.disconnect(target.id);
      if ((await connections.connect(target.id)).status!=='connected') throw Error('Reconnection failed');
    }
    const output=[];
    for (const table of ['catalog_target','summary_target']) {
      const {columns,indexes}=await sql.getTableStructure(target.id,target.database,table);
      const result=await sql.executeQuery(target.id,'SELECT * FROM main.'+table+' ORDER BY id',target.database);
      if (result.hasError) throw Error('Readback failed');
      output.push({
        columns:columns.map(c=>[c.name,c.type,c.nullable,c.defaultValue]),
        indexes:indexes.map(i=>[i.name,i.columns,i.unique]), rows:result.results[0].rows,
      });
    }
    return output;
  },{target,reconnect});
  const before=await readTables(false);
  const baseline=[['id','INTEGER',true,null],['title','TEXT',true,null]];
  assert.deepEqual(before,[
    {columns:baseline,indexes:[],rows:[{id:1,title:'private-target'},{id:2,title:null}]},
    {columns:baseline,indexes:[],rows:[{id:3,title:'private-target'}]},
  ]);
  await page.reload();
  const compare=page.getByRole('dialog',{name:'对比表结构'});
  const deploy=page.getByRole('dialog',{name:'部署结构'});
  const field=name=>deploy.getByLabel(name,{exact:true});
  const button=name=>deploy.getByRole('button',{name,exact:true});
  await page.getByLabel('搜索数据源',{exact:true}).fill('catalog_source');
  await page.getByRole('button',{name:/^打开 .*catalog_source/}).click({button:'right'});
  await page.getByRole('menu').getByRole('menuitem',{name:'对比表结构',exact:true}).click();
  await compare.getByLabel('目标连接 *').selectOption(target.id);
  await compare.getByLabel('目标数据库 *').selectOption(target.database);
  await compare.getByLabel('目标表 *').selectOption('catalog_target');
  await compare.getByRole('button',{name:'对比结构',exact:true}).click();
  await compare.getByText(/2 项差异/).waitFor();
  await compare.getByRole('button',{name:'部署结构',exact:true}).click();
  const catalogColumn=field('catalog_target · 新增列 memo');
  const catalogIndex=field('catalog_target · 新建索引 idx_catalog_memo');
  const summaryColumn=field('summary_target · 新增列 rank_code');
  const summaryIndex=field('summary_target · 新建索引 idx_summary_title_rank');
  await catalogColumn.waitFor();
  assert.ok(!await catalogColumn.isChecked() && await catalogIndex.isDisabled());
  await catalogColumn.check();
  await button('添加表对').click();
  assert.equal(await catalogColumn.count(),0);
  assert.ok(await button('重新预览').isDisabled());
  await field('参考表 2 *').selectOption('summary_source');
  await field('目标表 2 *').selectOption('summary_target');
  await button('重新预览').click();
  await summaryColumn.waitFor();
  assert.ok(!await catalogColumn.isChecked() && !await summaryColumn.isChecked());
  assert.ok(await catalogIndex.isDisabled() && await summaryIndex.isDisabled());
  await summaryColumn.check();
  await summaryIndex.check();
  await catalogColumn.check();
  await catalogIndex.check();
  await button('核对部署').click();
  const expected=[
    {targetTable:'catalog_target',kind:'column',name:'memo',status:'applied'},
    {targetTable:'catalog_target',kind:'index',name:'idx_catalog_memo',status:'applied'},
    {targetTable:'summary_target',kind:'column',name:'rank_code',status:'applied'},
    {targetTable:'summary_target',kind:'index',name:'idx_summary_title_rank',status:'applied'},
  ];
  for (const statement of [
    'ALTER TABLE main."catalog_target" ADD COLUMN "memo" TEXT',
    'CREATE INDEX main."idx_catalog_memo" ON "catalog_target" ("memo")',
    'ALTER TABLE main."summary_target" ADD COLUMN "rank_code" INTEGER',
    'CREATE INDEX main."idx_summary_title_rank" ON "summary_target" ("title", "rank_code")',
  ]) await deploy.getByText(statement,{exact:true}).waitFor();
  const confirm=button('确认部署 4 步');
  assert.ok(await confirm.isDisabled());
  assert.deepEqual(await readTables(false),before);
  console.log('PASS two SQLite table pairs, dependencies, ordered SQL review and no pre-confirmation writes');
  await field('已核对上述目标表和 SQL，确认变更结构').check();
  await confirm.click();
  await deploy.getByText(/已生效 4 \/ 4 步/).waitFor();
  const results=deploy.getByRole('table',{name:'逐步部署结果'});
  const rows=await results.locator('tbody tr').evaluateAll(list=>list.map(row=>[...row.cells].map(c=>c.textContent)));
  assert.deepEqual(rows,expected.map(s=>[s.targetTable,(s.kind==='column'?'新增列 ':'新建索引 ')+s.name,'已生效']));

  const audit=join(profile,'audit.json');
  await desktop.evaluate(({dialog},filePath)=>{
    const original=dialog.showSaveDialog;
    dialog.showSaveDialog=async(_window,options)=>{
      dialog.showSaveDialog=original;
      if (options?.defaultPath!=='schema-deployment.json') throw Error('Unexpected export dialog');
      return {canceled:false,filePath};
    };
  },audit);
  await button('导出审计记录').click();
  await deploy.getByText('已导出审计记录。').waitFor();
  const raw=await readFile(audit,'utf8');
  const exported=JSON.parse(raw);
  assert.deepEqual(Object.keys(exported).sort(),['completedAt','engine','message','steps']);
  assert.equal(exported.engine,'sqlite');
  assert.ok(Number.isFinite(Date.parse(exported.completedAt)));
  assert.equal(typeof exported.message,'string');
  assert.deepEqual(exported.steps,expected);
  assert.doesNotMatch(raw,/private-(source|target)|\.sqlite|ALTER TABLE|CREATE INDEX|reportToken/iu);
  assert.ok(!raw.includes(source.id) && !raw.includes(target.id));
  console.log('PASS packaged UI applied all four steps, host exported ordered audit without row values or IPC tokens');
  await button('返回对比').click();
  await compare.getByRole('button',{name:'对比结构',exact:true}).click();
  await compare.getByText(/未发现差异/).waitFor();
  await page.keyboard.press('Escape');
  await compare.waitFor({state:'hidden'});
  assert.deepEqual(await readTables(true),[
    {columns:[...baseline,['memo','TEXT',true,null]],indexes:[['idx_catalog_memo',['memo'],false]],
      rows:before[0].rows.map(row=>({...row,memo:null}))},
    {columns:[...baseline,['rank_code','INTEGER',true,null]],indexes:[['idx_summary_title_rank',['title','rank_code'],false]],
      rows:before[1].rows.map(row=>({...row,rank_code:null}))},
  ]);
  assert.deepEqual(errors,[]);
  console.log('PASS clean follow-up diff, SQLite reconnect, both columns, index keys and original rows verified');
} finally {
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),temporaryRoot);
  assert.ok(/^ConnBase-schema-[a-zA-Z0-9]+$/.test(basename(profile)));
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
