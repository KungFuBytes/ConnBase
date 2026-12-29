// node scripts/verify-create-schema-ui.mjs <win-unpacked/ConnBase.exe> <sqlite.cbp> [--interrupt|--transfer]
// With --transfer, CB_CREATION_TRANSFER_SCREENS may name a new directory for the three dialog screenshots.
// Real packaged Electron, signed SQLite connector and UI. Never use an existing profile.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {unlinkSync,watch,writeFileSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';

assert.equal(process.platform,'win32');
const interrupt=process.argv[4]==='--interrupt';
const handoff=process.argv[4]==='--transfer';
assert.equal(process.argv.length,interrupt||handoff?5:4,'Pass win-unpacked/ConnBase.exe and sqlite.cbp, optionally --interrupt or --transfer');
const screens=handoff && process.env.CB_CREATION_TRANSFER_SCREENS && resolve(process.env.CB_CREATION_TRANSFER_SCREENS);
const executablePath=await realpath(resolve(process.argv[2]));
const plugin=await realpath(resolve(process.argv[3]));
assert.equal(basename(executablePath).toLowerCase(),'connbase.exe');
assert.equal(basename(dirname(executablePath)).toLowerCase(),'win-unpacked');
assert.equal(basename(plugin).toLowerCase(),'sqlite.cbp');
const digest=createHash('sha256').update(await readFile(plugin)).digest('hex');
if(screens)await mkdir(screens);
const env={...process.env};
delete env.CB_CREATION_TRANSFER_SCREENS;
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}

const temporaryRoot=await realpath(tmpdir());
const profile=await mkdtemp(join(temporaryRoot,'ConnBase-create-schema-'));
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
  page.setDefaultTimeout(45000);
  await page.getByText('连接工作台',{exact:true}).waitFor();
  assert.equal(fileURLToPath(page.url()),join(dirname(executablePath),'resources','app.asar','dist','index.html'));
  assert.equal(await page.evaluate(async()=> (await window.nexusApi.connections.list()).connections.length),0);

  // Supply one path to the native file picker. Installation, verification and all
  // deployment steps go through the packaged application's own code.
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
    if (!driver?.enabled || !['sql.schema-session','sql.schema-create'].every(c=>driver.connector.profile.capabilities.includes(c)))
      throw Error('SQLite schema capability unavailable');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS SQLite',receipt.version,'verified signature, package digest and schema capability');

  // Independent connections, files and table names. Initialize a real empty file
  // so a failed driver open cannot masquerade as an empty destination.
  const pathsDb={source:join(profile,'reference.sqlite'),target:join(profile,'空目标.sqlite'),
    recovery:join(profile,'已建父表.sqlite')};
  const populated=new DatabaseSync(pathsDb.recovery);
  try {
    populated.exec("CREATE TABLE catalog_reused(id INTEGER PRIMARY KEY,label TEXT,region TEXT);"+
      "INSERT INTO catalog_reused VALUES(9,'private-label','local-region');");
  }finally{populated.close();}
  const beforeReuse=await readFile(pathsDb.recovery);
  const seed=new DatabaseSync(pathsDb.source);
  try {
    seed.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE catalog_source(id INTEGER PRIMARY KEY, label TEXT);
      CREATE TABLE detail_source(tenant INTEGER NOT NULL, seq INTEGER NOT NULL, note TEXT DEFAULT '待''签',
        sku TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT -37, PRIMARY KEY(seq,tenant),
        CONSTRAINT uq_tenant_sku UNIQUE(tenant,sku),
        CONSTRAINT fk_detail_catalog FOREIGN KEY(tenant) REFERENCES catalog_source(id) ON DELETE CASCADE ON UPDATE RESTRICT);
      CREATE INDEX ix_z_note ON detail_source(note);
      CREATE UNIQUE INDEX ix_m_sku_seq ON detail_source(sku,seq);
      CREATE INDEX ix_a_tenant ON detail_source(tenant,seq);
      INSERT INTO catalog_source VALUES(9,'private-label');
      INSERT INTO detail_source(tenant,seq,note,sku) VALUES(9,7,'private-note','A-7'),(9,8,NULL,'A-8');`);
  } finally { seed.close(); }
  const blank=new DatabaseSync(pathsDb.target);
  try { blank.exec('PRAGMA user_version=1'); }
  finally { blank.close(); }
  const initialSource=await readFile(pathsDb.source);
  const initialTarget=await readFile(pathsDb.target);
  assert.ok(initialTarget.length>0);
  function inspect(file,check) {
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      const rows=sql=>db.prepare(sql).all().map(Object.values);
      assert.deepEqual(rows('PRAGMA quick_check'),[['ok']]);
      check(rows);
    } finally { db.close(); }
  }
  const tables='SELECT name FROM main.sqlite_schema WHERE type=\'table\' ORDER BY name';
  const verifySource=()=>inspect(pathsDb.source,rows=>{
    assert.deepEqual(rows(tables),[['catalog_source'],['detail_source']]);
    assert.deepEqual(rows('SELECT * FROM catalog_source'),[[9,'private-label']]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_list(detail_source)'),
      [[0,0,'catalog_source','tenant','id','RESTRICT','CASCADE','NONE']]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_check'),[]);
    assert.deepEqual(rows('SELECT * FROM detail_source ORDER BY seq'),[[9,7,'private-note','A-7',-37],[9,8,null,'A-8',-37]]);
  });
  verifySource();
  inspect(pathsDb.target,rows=>assert.deepEqual(rows(tables),[]));
  const {source,target,recovery}=await page.evaluate(async files=>{
    const {connections,sql}=window.nexusApi;
    async function create(name,filePath,readOnly) {
      const now=new Date().toISOString();
      const cfg=await connections.save({
        id:crypto.randomUUID(),type:'sqlite',env:'local',name,filePath,
        connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly,
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
      });
      if (cfg.filePath!==filePath || cfg.type!=='sqlite') throw Error('Unexpected fixture target');
      const connected=await connections.connect(cfg.id);
      if (connected.status!=='connected') throw Error('Unable to open local fixture');
      const {databases}=await sql.getSchemaTree(cfg.id);
      if (databases.length!==1) throw Error('Ambiguous SQLite database');
      return {id:cfg.id,database:databases[0].name,tables:databases[0].tables.map(t=>t.name)};
    }
    const source=await create('结构参考',files.source,true);
    const target=await create('结构目标',files.target,false);
    const recovery=await create('复用目标',files.recovery,false);
    return {source,target,recovery};
  },pathsDb);
  assert.notEqual(source.id,target.id);
  assert.equal(source.database,basename(pathsDb.source));
  assert.equal(target.database,basename(pathsDb.target));
  assert.deepEqual(source.tables,['catalog_source','detail_source']);
  assert.deepEqual(target.tables,[]);
  await page.reload();
  const compare=page.getByRole('dialog',{name:'对比表结构'});
  const deploy=page.getByRole('dialog',{name:'部署结构'});
  const field=name=>deploy.getByLabel(name,{exact:true});
  const button=name=>deploy.getByRole('button',{name,exact:true});
  await page.getByLabel('搜索数据源',{exact:true}).fill('catalog_source');
  await page.getByRole('button',{name:/^打开 .*catalog_source/}).click({button:'right'});
  await page.getByRole('menu').getByRole('menuitem',{name:'对比表结构',exact:true}).click();
  await compare.getByLabel('目标操作',{exact:true}).selectOption('create');
  await compare.getByLabel('目标连接 *').selectOption(target.id);
  await compare.getByLabel('目标数据库 *').selectOption(target.database);
  const name=compare.getByLabel('新建目标表名 *',{exact:true});
  assert.equal(await name.inputValue(),'catalog_source');
  await name.fill('catalog_target');
  const open=compare.getByRole('button',{name:'部署结构',exact:true});
  await open.click();
  const choice=table=>field(table+' · 新建表 '+table);
  const first=choice('catalog_target'),second=choice('detail_target');
  await first.waitFor();
  assert.ok(!await first.isChecked());
  await first.check();
  await button('添加表对').click();
  assert.equal(await first.count(),0);
  assert.equal(await field('目标操作 2').inputValue(),'create');
  await field('参考表 2 *').selectOption('detail_source');
  const secondName=field('新建目标表名 2 *');
  assert.equal(await secondName.inputValue(),'detail_source');
  await secondName.fill('catalog_target');
  assert.ok(await button('重新预览').isDisabled());
  await secondName.fill('detail_target');
  await button('重新预览').click();
  await second.waitFor();
  assert.ok(!await first.isChecked() && !await second.isChecked());
  assert.ok(await first.isEnabled() && await second.isDisabled());
  assert.ok(await button('核对部署').isDisabled());
  await first.check();
  assert.ok(await second.isEnabled());
  await second.check();
  await first.uncheck();
  assert.ok(!await second.isChecked() && await second.isDisabled());
  assert.ok(await button('核对部署').isDisabled());
  await first.check();
  assert.ok(await second.isEnabled() && !await second.isChecked());
  await second.check();
  await button('核对部署').click();
  const confirm=button('确认部署 2 步');
  await confirm.waitFor();
  assert.ok(await confirm.isDisabled());
  assert.match(await deploy.innerText(),/空表.*不复制.*数据/);
  const expected=['catalog_target','detail_target'].map(targetTable=>({
    targetTable,kind:'table',name:targetTable,status:'applied',
  }));
  const statements=[
    'CREATE TABLE main."catalog_target" ("id" INTEGER, "label" TEXT, PRIMARY KEY ("id"))',
    'CREATE TABLE main."detail_target" ("tenant" INTEGER NOT NULL, "seq" INTEGER NOT NULL, '+
      `"note" TEXT DEFAULT '待''签', "sku" TEXT NOT NULL, "qty" INTEGER NOT NULL DEFAULT -37, `+
      'PRIMARY KEY ("seq", "tenant"), CONSTRAINT "uq_tenant_sku" UNIQUE ("tenant", "sku"), '+
      'CONSTRAINT "fk_detail_catalog" FOREIGN KEY ("tenant") REFERENCES "catalog_target" ("id") ON DELETE CASCADE ON UPDATE RESTRICT);\n'+
      'CREATE INDEX main."ix_a_tenant" ON "detail_target" ("tenant", "seq");\n'+
      'CREATE UNIQUE INDEX main."ix_m_sku_seq" ON "detail_target" ("sku", "seq");\n'+
      'CREATE INDEX main."ix_z_note" ON "detail_target" ("note")',
  ];
  for (const [i,step] of expected.entries()) {
    const table=deploy.getByRole('table',{name:'变更步骤 '+step.targetTable,exact:true});
    const label=i===0?'新建表 catalog_target':'新建表 detail_target依赖 catalog_target';
    assert.deepEqual(await table.locator('tbody tr td').allTextContents(),[label,statements[i]]);
  }
  assert.deepEqual(await readFile(pathsDb.source),initialSource);
  assert.deepEqual(await readFile(pathsDb.target),initialTarget);
  console.log('PASS parent selection, dependent child reset, renamed foreign key, exact CREATE SQL and no pre-confirmation writes');
  await field('已核对上述目标表和 SQL，确认变更结构').check();
  const results=deploy.getByRole('table',{name:'逐步部署结果'});
  if(interrupt){
    // Simulate a transient source-side journal after the parent file is
    // published. Only touch a newly created marker in our disposable profile.
    assert.equal(dirname(pathsDb.source),profile);
    const sidecar=pathsDb.source+'-journal';
    let triggered=false;
    const watcher=watch(profile,(_event,file)=>{
      if(!triggered && file===basename(pathsDb.target)){
        writeFileSync(sidecar,'',{flag:'wx'});
        triggered=true;
      }
    });
    try {
      await confirm.click();
      await results.waitFor();
      assert.ok(triggered,'Expected to observe the first atomic save');
      assert.match(await results.innerText(),/catalog_target.*已生效.*detail_target.*未执行/s);
    }finally{
      watcher.close();
      if(triggered)unlinkSync(sidecar);
    }
    const resume=button('重新预览未执行的表');
    await resume.waitFor();
    inspect(pathsDb.target,rows=>assert.deepEqual(rows(tables),[['catalog_target']]));
    await resume.click();
    await second.waitFor();
    assert.equal(await first.count(),0);
    assert.ok(await second.isEnabled() && !await second.isChecked());
    assert.ok(await button('核对部署').isDisabled());
    await second.check();
    await button('核对部署').click();
    const again=button('确认部署 1 步');
    await again.waitFor();
    assert.ok(await again.isDisabled());
    assert.match(await deploy.innerText(),/引用已有父表.*catalog_source.*catalog_target/s);
    assert.equal(await deploy.locator('tbody tr td').last().textContent(),statements[1]);
    await field('已核对上述目标表和 SQL，确认变更结构').check();
    await again.click();
    await deploy.getByText(/已生效 1 \/ 1 步/).waitFor();
    console.log('PASS interrupted between tables, fresh parent reference and one newly approved child');
  }else{
    await confirm.click();
    await deploy.getByText(/已生效 2 \/ 2 步/).waitFor();
  }
  const rows=await results.locator('tbody tr').evaluateAll(list=>list.map(row=>[...row.cells].map(c=>c.textContent)));
  assert.deepEqual(rows,interrupt?[['detail_target引用已有父表 catalog_target','新建表 detail_target','已生效']]:
    expected.map(s=>[s.targetTable,'新建表 '+s.name,'已生效']));

  const structuralFile=handoff?join(profile,'已建空表.sqlite'):pathsDb.target;
  const verifyTransferred=()=>inspect(pathsDb.target,rows=>{
    assert.deepEqual(rows(tables),[['catalog_target'],['detail_target']]);
    assert.deepEqual(rows('SELECT * FROM catalog_target'),[[9,'private-label']]);
    assert.deepEqual(rows('SELECT * FROM detail_target ORDER BY seq'),[[9,7,'private-note','A-7',-37],[9,8,null,'A-8',-37]]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_check'),[]);
  });
  async function openTransfer(file,existingParent) {
    const before=await readFile(file);
    const pairs=[
      ['catalog_source','catalog_target',['id','label']],
      ['detail_source',existingParent?'detail_resumed':'detail_target',['tenant','seq','note','sku','qty']],
    ].slice(existingParent?1:0);
    inspect(file,rows=>{
      for(const [,table] of pairs)assert.deepEqual(rows('SELECT * FROM '+table),[]);
      if(existingParent)assert.deepEqual(rows('SELECT * FROM catalog_reused'),[[9,'private-label','local-region']]);
    });
    // Keep an exact image of the empty tables for the independent constraint
    // probes and the standalone transfer scenario later in this test.
    if(!existingParent)await writeFile(structuralFile,before,{flag:'wx'});
    const prepare=button('准备传输新表数据');
    await prepare.click();
    const batch=page.getByRole('dialog',{name:'新表数据传输',exact:true});
    const action=name=>batch.getByRole('button',{name,exact:true});
    const item=name=>batch.getByLabel(name,{exact:true});
    const headings=batch.locator('strong').filter({hasText:/_source → /});
    const order=pairs.map(([source,target],i)=>(i+1)+'. '+source+' → '+target);
    const capture=async name=>{
      if(!screens || existingParent)return;
      const png=await batch.screenshot({animations:'disabled',scale:'css'});
      await writeFile(join(screens,name+'.png'),png,{flag:'wx'});
    };
    const unchanged=async()=>{
      assert.deepEqual(await readFile(file),before);
      assert.deepEqual(await readFile(pathsDb.source),initialSource);
    };
    await action('预检批次').waitFor();
    assert.deepEqual(await headings.allTextContents(),order);
    assert.equal(await batch.getByRole('checkbox').count(),pairs.length+1);
    assert.equal(await item('整批事务').isChecked(),false);
    assert.equal(await item('整批事务').isDisabled(),pairs.length<2);
    assert.equal(await batch.getByRole('checkbox',{name:/^传输目标表 /}).count(),pairs.length);
    assert.equal(await action('移除').count(),0);
    assert.equal(await action('返回单表').count(),0);
    assert.equal(await item('新增目标表').count(),0);
    for(const [i,[,target,fields]] of pairs.entries()){
      assert.ok(await item('传输目标表 '+target).isChecked());
      const mode=item('第 '+(i+1)+' 张表写入策略');
      assert.equal(await mode.inputValue(),'append');
      assert.ok(await mode.isDisabled());
      const summary=batch.getByText('字段映射',{exact:true}).nth(i);
      await summary.click();
      for(const name of fields)assert.ok(await batch.getByText(name+' → '+name,{exact:true}).isVisible());
      await summary.click();
    }
    await unchanged();
    await capture('draft');
    await action('预检批次').click();
    const approve=item('确认逐表独立提交');
    await approve.waitFor();
    assert.deepEqual(await headings.allTextContents(),order);
    assert.ok(await batch.getByText('已核对父键 2 次',{exact:true}).isVisible());
    const apply=action('确认追加 '+pairs.length+' 张表');
    assert.ok(await apply.isDisabled() && !await approve.isChecked());
    if(existingParent) {
      assert.match(await batch.innerText(),/批外父表\s+"main"\."catalog_reused"/);
      assert.equal(await item('传输目标表 catalog_reused').count(),0);
      await batch.getByText(/预计写入 2 行/).first().waitFor();
    }else{
      assert.match(await batch.innerText(),/批内父表\s+catalog_target/);
      await batch.getByText(/预计写入 3 行/).waitFor();
      await capture('review');
    }
    const summaries=batch.getByText('字段映射与预览样本',{exact:true});
    for(const [i,[from]] of pairs.entries()){
      await summaries.nth(i).click();
      const values=from==='catalog_source'?['"private-label"']:['"A-7"','"A-8"'];
      const samples=item('第 '+(i+1)+' 张表预览记录');
      assert.equal(await samples.locator('option').count(),values.length);
      for(const [index,value] of values.entries()){
        await samples.selectOption(String(index));
        await batch.getByText(value,{exact:true}).waitFor();
      }
      await summaries.nth(i).click();
    }
    await unchanged();
    if(!existingParent){
      await approve.check();
      assert.ok(await apply.isEnabled());
      await unchanged();
      await apply.click();
      await batch.getByText('本次各表已完成校验，写入 3 行。',{exact:true}).waitFor();
      const receipt=batch.getByRole('table',{name:'传输结果',exact:true}).locator('tbody tr');
      assert.equal(await receipt.count(),2);
      for(const [i,[from,to]] of pairs.entries()){
        const [pair,mode,status,count]=await receipt.nth(i).getByRole('cell').allTextContents();
        assert.deepEqual([pair,status,count],[from+' → '+to,'已提交',(i+1)+' / '+(i+1)]);
        assert.match(mode,/严格追加/);
      }
      verifyTransferred();
      await capture('success');
    }
    await action('返回部署结果').click();
    await batch.waitFor({state:'hidden'});
    await results.waitFor();
    if(existingParent){
      await unchanged();
      console.log('PASS only the newly created child is offered, existing parent is external and neither file was changed by preview');
    }else{
      assert.ok(!await prepare.count() || await prepare.isDisabled());
      console.log('PASS exact created pairs and mappings, explicit approval, parent-first receipt, independently verified rows and FK');
    }
  }
  if(handoff)await openTransfer(pathsDb.target,false);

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
  assert.deepEqual(exported.steps,interrupt?[{...expected[1],existingParents:['catalog_target']}]:expected);
  const sensitive=/待'{1,2}签|-37|DEFAULT|CREATE|ix_a_tenant|ix_m_sku_seq|ix_z_note|uq_tenant_sku|fk_detail_catalog|FOREIGN KEY|REFERENCES|sqlite_autoindex/iu;
  assert.doesNotMatch(raw,sensitive);
  assert.doesNotMatch(raw,/private-(label|note)|A-[78]|\.sqlite|catalog_source|detail_source|reportToken|ConnBase-create-schema-|[a-f0-9]{64}/iu);
  assert.ok(!raw.includes(source.id) && !raw.includes(target.id));
  console.log('PASS ordered deployment receipt without source rows, paths, SQL, identities or tokens');
  await button('返回对比').click();
  await deploy.waitFor({state:'hidden'});
  await page.keyboard.press('Escape');
  await compare.waitFor({state:'hidden'});

  // Start from just the missing child. Never infer a parent solely by name.
  await page.getByLabel('搜索数据源',{exact:true}).fill('detail_source');
  await page.getByRole('button',{name:/^打开 .*detail_source/}).click({button:'right'});
  await page.getByRole('menu').getByRole('menuitem',{name:'对比表结构',exact:true}).click();
  await compare.getByLabel('目标操作',{exact:true}).selectOption('create');
  await compare.getByLabel('目标连接 *').selectOption(recovery.id);
  await compare.getByLabel('目标数据库 *').selectOption(recovery.database);
  await name.fill('detail_resumed');
  await open.click();
  await deploy.getByText(/引用父表「catalog_source」/).waitFor();
  await button('添加表对').click();
  await field('参考表 2 *').selectOption('catalog_source');
  await field('目标操作 2').selectOption('reference');
  assert.equal(await field('目标表 2 *').inputValue(),'');
  assert.ok(await button('重新预览').isDisabled());
  await field('目标表 2 *').selectOption('catalog_reused');
  await button('重新预览').click();
  const onlyChild=choice('detail_resumed');
  await onlyChild.waitFor();
  assert.ok(!await onlyChild.isChecked() && await onlyChild.isEnabled());
  assert.equal(await deploy.getByRole('checkbox').count(),1);
  await onlyChild.check();
  await button('核对部署').click();
  const confirmOne=button('确认部署 1 步');
  await confirmOne.waitFor();
  assert.ok(await confirmOne.isDisabled());
  const resumedSql=statements[1].replaceAll('detail_target','detail_resumed').replaceAll('catalog_target','catalog_reused');
  assert.match(await deploy.innerText(),/引用已有父表.*catalog_source.*catalog_reused/s);
  assert.equal(await deploy.locator('tbody tr td').last().textContent(),resumedSql);
  assert.deepEqual(await readFile(pathsDb.recovery),beforeReuse);
  await field('已核对上述目标表和 SQL，确认变更结构').check();
  await confirmOne.click();
  await deploy.getByText(/已生效 1 \/ 1 步/).waitFor();
  assert.equal(await results.locator('tbody tr').count(),1);
  assert.match(await results.innerText(),/detail_resumed.*引用已有父表.*catalog_reused/s);
  if(handoff)await openTransfer(pathsDb.recovery,true);
  await button('返回对比').click();
  await deploy.waitFor({state:'hidden'});
  await page.keyboard.press('Escape');
  await compare.waitFor({state:'hidden'});
  await page.evaluate(async ids=>{
    for(const id of ids) await window.nexusApi.connections.disconnect(id);
  },[target.id,source.id,recovery.id]);
  inspect(pathsDb.recovery,rows=>{
    assert.deepEqual(rows(tables),[['catalog_reused'],['detail_resumed']]);
    assert.deepEqual(rows('SELECT * FROM catalog_reused'),[[9,'private-label','local-region']]);
    assert.deepEqual(rows('SELECT * FROM detail_resumed'),[]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_list(detail_resumed)'),
      [[0,0,'catalog_reused','tenant','id','RESTRICT','CASCADE','NONE']]);
  });
  console.log('PASS explicit existing-parent review, one-step receipt, unchanged populated parent and renamed FK');
  assert.deepEqual(await readFile(pathsDb.source),initialSource);
  verifySource();
  if(handoff)verifyTransferred();
  inspect(structuralFile,rows=>{
    assert.deepEqual(rows(tables),[['catalog_target'],['detail_target']]);
    assert.deepEqual(rows('PRAGMA user_version'),[[1]]);
    const columns=table=>rows('PRAGMA main.table_info('+table+')');
    // cid, name, type, notnull, default and 1-based position within the PK.
    assert.deepEqual(columns('catalog_target'),[
      [0,'id','INTEGER',0,null,1],[1,'label','TEXT',0,null,0],
    ]);
    assert.deepEqual(columns('detail_target'),[
      [0,'tenant','INTEGER',1,null,2],[1,'seq','INTEGER',1,null,1],[2,'note','TEXT',0,"'待''签'",0],
      [3,'sku','TEXT',1,null,0],[4,'qty','INTEGER',1,'-37',0],
    ]);
    const ddl=rows("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='detail_target'")[0][0];
    assert.match(ddl,/CONSTRAINT "uq_tenant_sku" UNIQUE \("tenant", "sku"\)/);
    assert.match(ddl,/CONSTRAINT "fk_detail_catalog" FOREIGN KEY \("tenant"\) REFERENCES "catalog_target" \("id"\) ON DELETE CASCADE ON UPDATE RESTRICT/);
    assert.deepEqual(rows('PRAGMA main.foreign_key_list(detail_target)'),
      [[0,0,'catalog_target','tenant','id','RESTRICT','CASCADE','NONE']]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_check'),[]);
    assert.deepEqual(rows(`SELECT CASE WHEN origin='c' THEN name END AS idx,origin,[unique],partial
      FROM pragma_index_list('detail_target','main') ORDER BY origin,name`),[
      ['ix_a_tenant','c',0,0],['ix_m_sku_seq','c',1,0],['ix_z_note','c',0,0],[null,'pk',1,0],[null,'u',1,0],
    ]);
    assert.deepEqual(rows(`SELECT seqno,cid,name FROM pragma_index_info(
      (SELECT name FROM pragma_index_list('detail_target','main') WHERE origin='u'),'main') ORDER BY seqno`),
      [[0,0,'tenant'],[1,3,'sku']]);
    assert.deepEqual(rows('PRAGMA main.index_info(ix_a_tenant)'),[[0,0,'tenant'],[1,1,'seq']]);
    assert.deepEqual(rows('PRAGMA main.index_info(ix_m_sku_seq)'),[[0,3,'sku'],[1,1,'seq']]);
    assert.deepEqual(rows('PRAGMA main.index_info(ix_z_note)'),[[0,2,'note']]);
    for (const {targetTable} of expected) assert.deepEqual(rows('SELECT count(*) FROM main.'+targetTable),[[0]]);
  });
  assert.deepEqual(errors,[]);
  console.log('PASS independently verified both empty tables, exact column, PK and index order and unchanged source');

  // The live session does not retain filePath. Verify that requesting "main"
  // cannot bypass a filename-only production mark, even on the direct IPC route.
  const beforeDenial=await readFile(pathsDb.target);
  // Use an empty namespace so all three source index names are available.
  const guardedFile=join(profile,'protected.sqlite');
  await writeFile(guardedFile,initialTarget,{flag:'wx'});
  await desktop.evaluate(({dialog})=>{
    globalThis.aliasPrompts=[];
    dialog.showMessageBox=async(_win,opts)=>{
      if(opts.title==='确认生产环境操作' && opts.message==='连接到生产环境？' &&
          opts.detail.startsWith('逐库保护 · ') && opts.defaultId===0 && opts.cancelId===0) return {response:1};
      globalThis.aliasPrompts.push({title:opts.title,detail:opts.detail,cancel:opts.cancelId,initial:opts.defaultId});
      const parent=globalThis.aliasPrompts.length===1 && opts.title==='生产环境保护' &&
        opts.detail.split('\n')[0]==='部署表结构（新建空表） · 逐库保护 / main / catalog_target';
      return {response:parent?1:0};
    };
  });
  const denied=await page.evaluate(async({source,protectedName,filePath})=>{
    const {connections,sql}=window.nexusApi;
    const now=new Date().toISOString();
    const guard=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name:'逐库保护',filePath,productionDatabases:[protectedName],
      connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly:false,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    if((await connections.connect(source.id)).status!=='connected' ||
       (await connections.connect(guard.id)).status!=='connected') throw Error('Cannot reopen alias fixture');
    try {
      const pairs=['catalog','detail'].map(name=>({
        mode:'create',source:{connectionId:source.id,database:source.database,table:name+'_source'},
        target:{connectionId:guard.id,database:'main',table:name+'_target'},
      }));
      const preview=await sql.schemaDeployment({action:'preview',requestId:crypto.randomUUID(),pairs});
      if(preview.kind!=='preview' || !preview.plan.production) throw Error('Unprotected SQLite alias');
      const {token,tables}=preview.plan;
      if(tables.length!==2 || tables.some((t,i)=>t.targetTable!==pairs[i].target.table||t.steps.length!==1) ||
        tables[1].steps[0].dependsOn.length!==1||tables[1].steps[0].dependsOn[0]!==tables[0].steps[0].id)
        throw Error('Missing parent-first approval dependency');
      return await sql.schemaDeployment({action:'apply',requestId:crypto.randomUUID(),token,
        selected:tables.map(t=>t.steps[0].id),confirmTables:pairs.map(p=>p.target.table)});
    } finally {
      await connections.disconnect(guard.id);
      await connections.disconnect(source.id);
    }
  },{source,protectedName:basename(guardedFile),filePath:guardedFile});
  assert.equal(denied.kind,'error');
  assert.match(denied.message,/取消生产环境/);
  const prompts=await desktop.evaluate(()=>globalThis.aliasPrompts);
  assert.equal(prompts.length,2);
  for (const prompt of prompts) {
    assert.equal(prompt.title,'生产环境保护');
    assert.deepEqual([prompt.cancel,prompt.initial],[0,0]);
    assert.doesNotMatch(prompt.detail,sensitive);
  }
  assert.deepEqual(prompts.map(p=>p.detail.split('\n')[0]),[
    '部署表结构（新建空表） · 逐库保护 / main / catalog_target',
    '部署表结构（新建空表，2 个普通索引，1 个唯一索引，1 个唯一约束，1 个外键，2 个默认值） · 逐库保护 / main / detail_target',
  ]);
  assert.deepEqual(await readFile(guardedFile),initialTarget);
  assert.deepEqual(await readFile(pathsDb.target),beforeDenial);
  assert.deepEqual(await readFile(pathsDb.source),initialSource);
  assert.deepEqual(errors,[]);
  console.log('PASS filename-protected SQLite main alias, parent approved, child denied, exact counts and no file changes');

  // After both connections are closed, exercise the deployed defaults and each
  // distinct unique tuple independently. No test row survives the transaction.
  const probe=new DatabaseSync(structuralFile);
  try {
    probe.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    try {
      probe.exec('INSERT INTO main.catalog_target(id) VALUES(9),(10)');
      const insert=probe.prepare('INSERT INTO main.detail_target(tenant,seq,sku) VALUES(?,?,?)');
      assert.throws(()=>insert.run(99,1,'orphan'),/FOREIGN KEY constraint failed/);
      insert.run(9,7,'probe');
      assert.deepEqual(Object.values(probe.prepare('SELECT note,qty FROM main.detail_target').get()),["待'签",-37]);
      assert.throws(()=>insert.run(9,8,'probe'),/UNIQUE constraint failed: detail_target\.tenant, detail_target\.sku/);
      assert.throws(()=>insert.run(10,7,'probe'),/UNIQUE constraint failed: detail_target\.sku, detail_target\.seq/);
      insert.run(10,8,'probe');
      assert.equal(probe.prepare('SELECT count(*) AS n FROM main.detail_target').get().n,2);
      assert.throws(()=>probe.exec('UPDATE main.catalog_target SET id=11 WHERE id=9'),/FOREIGN KEY constraint failed/);
      probe.exec('DELETE FROM main.catalog_target WHERE id=9');
      assert.deepEqual(probe.prepare('SELECT tenant,seq FROM main.detail_target').all().map(Object.values),[[10,8]]);
      assert.deepEqual(probe.prepare('PRAGMA main.foreign_key_check').all(),[]);
    } finally { probe.exec('ROLLBACK'); }
  } finally { probe.close(); }
  inspect(structuralFile,rows=>{
    for(const {targetTable} of expected) assert.deepEqual(rows('SELECT count(*) FROM main.'+targetTable),[[0]]);
  });
  console.log('PASS defaults, uniqueness, orphan rejection, restricted updates and cascading delete with full rollback');

  // A successful schema approval must not authorize any row writes. Reopen
  // the files, review the separate append batch and check the saved bytes.
  const transfer=await page.evaluate(async ({source,target,copy})=>{
    const {connections,io}=window.nexusApi;
    if(copy){
      const saved=(await connections.list()).connections.find(c=>c.id===target.id);
      if(!saved || saved.type!=='sqlite' || saved.readOnly)throw Error('Missing disposable SQLite target');
      const cfg=await connections.save({...saved,id:crypto.randomUUID(),name:'独立传输目标',filePath:copy.file});
      if(cfg.filePath!==copy.file || cfg.id===target.id)throw Error('Expected a separate target for the standalone transfer');
      target={id:cfg.id,database:copy.name};
    }
    if((await connections.connect(source.id)).status!=='connected' ||
       (await connections.connect(target.id)).status!=='connected') throw Error('Cannot reopen transfer fixture');
    try {
      const items=['catalog','detail'].map((name,i)=>({
        mode:'append',source:{connectionId:source.id,database:source.database,table:name+'_source'},
        target:{connectionId:target.id,database:target.database,table:name+'_target'},
        mapping:(i?['tenant','seq','note','sku','qty']:['id','label']).map(field=>({source:field,target:field})),
      }));
      const plan=await io.transferBatch({action:'preview',requestId:crypto.randomUUID(),items});
      if(plan.kind!=='preview'||plan.preview.tables.length!==2||
          !plan.preview.tables.every((t,i)=>t.targetTable===items[i].target.table&&t.counts.insert===i+1))
        throw Error('Expected append of one catalog entry and two details');
      return await io.transferBatch({action:'apply',requestId:crypto.randomUUID(),token:plan.preview.token,
        confirmTables:items.map(t=>t.target.table)});
    } finally {
      await connections.disconnect(target.id);
      await connections.disconnect(source.id);
    }
  },{source,target,copy:handoff?{file:structuralFile,name:basename(structuralFile)}:undefined});
  assert.equal(transfer.kind,'report');
  assert.deepEqual(transfer.report.checks.map(c=>[c.targetTable,c.status,c.verifiedRows]),
    [['catalog_target','committed',1],['detail_target','committed',2]]);
  inspect(structuralFile,rows=>{
    assert.deepEqual(rows('SELECT * FROM catalog_target'),[[9,'private-label']]);
    assert.deepEqual(rows('SELECT * FROM detail_target ORDER BY seq'),[[9,7,'private-note','A-7',-37],[9,8,null,'A-8',-37]]);
    assert.deepEqual(rows('PRAGMA main.foreign_key_check'),[]);
  });
  if(handoff)verifyTransferred();
  verifySource();
  assert.deepEqual(await readFile(pathsDb.source),initialSource);
  assert.deepEqual(errors,[]);
  console.log('PASS separate signed SQLite transfer, committed parent before two details, verified file integrity and unchanged source');

} finally {
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),temporaryRoot);
  assert.ok(/^ConnBase-create-schema-[a-zA-Z0-9]+$/.test(basename(profile)));
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
