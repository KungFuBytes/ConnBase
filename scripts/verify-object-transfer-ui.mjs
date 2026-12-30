// node scripts/verify-object-transfer-ui.mjs <win-unpacked/ConnBase.exe> <sqlite.cbp> [screenshot-directory]
// Real packaged Electron, signed SQLite connector and UI. Never use an existing profile.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';

assert.equal(process.platform,'win32');
assert.ok([4,5].includes(process.argv.length),'Pass win-unpacked/ConnBase.exe and sqlite.cbp, optionally a screenshot directory');
const evidence=process.argv[4] && resolve(process.argv[4]);
const executablePath=await realpath(resolve(process.argv[2]));
const plugin=await realpath(resolve(process.argv[3]));
assert.equal(basename(executablePath).toLowerCase(),'connbase.exe');
assert.equal(basename(dirname(executablePath)).toLowerCase(),'win-unpacked');
assert.equal(basename(plugin).toLowerCase(),'sqlite.cbp');
const digest=createHash('sha256').update(await readFile(plugin)).digest('hex');
const env={...process.env};
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}

const temporaryRoot=await realpath(tmpdir());
const profile=await mkdtemp(join(temporaryRoot,'ConnBase-object-transfer-'));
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
  // data transfer steps go through the packaged application's own code.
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
    if (!driver?.enabled || !['sql.stream-rows','sql.committed-stream','sql.verified-append'].every(c=>driver.connector.profile.capabilities.includes(c)))
      throw Error('SQLite transfer capability unavailable');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS SQLite',receipt.version,'verified signature, package digest and transfer capabilities');

  const pathsDb={
    source:join(profile,'products.sqlite'),target:join(profile,'archive.sqlite'),other:join(profile,'parent.sqlite'),
  };
  function seed(file,sql) {
    const db=new DatabaseSync(file);
    try { db.exec('PRAGMA foreign_keys=ON;'+sql); }
    finally { db.close(); }
  }
  seed(pathsDb.source,`
    CREATE TABLE catalog_source(id INTEGER PRIMARY KEY, label TEXT);
    INSERT INTO catalog_source VALUES(101,'旅行茶具'),(102,'手冲咖啡壶');`);
  seed(pathsDb.target,`
    CREATE TABLE catalog_source(id TEXT PRIMARY KEY, label TEXT);
    INSERT INTO catalog_source VALUES(100,'随行杯');`);
  seed(pathsDb.other,`
    CREATE TABLE catalog_reused(id INTEGER PRIMARY KEY, label TEXT, region TEXT);
    INSERT INTO catalog_reused VALUES(9,'原有商品','华东');`);
  const initialSource=await readFile(pathsDb.source);
  const initialTarget=await readFile(pathsDb.target);
  const initialOther=await readFile(pathsDb.other);
  const unchanged=async (expected=initialTarget,extra=initialOther)=>{
    assert.deepEqual(await readFile(pathsDb.source),initialSource);
    assert.deepEqual(await readFile(pathsDb.target),expected);
    assert.deepEqual(await readFile(pathsDb.other),extra);
  };

  // Only the isolated archive fixture may be approved. Deny the first real
  // native write prompt, and require a fresh preview and explicit second click.
  await desktop.evaluate(({dialog})=>{
    const expected='传输并写入目标表 · 严格追加 · 新增 2 行，更新 0 行 · 商品归档示例 / archive.sqlite / catalog_source';
    globalThis.objectPrompts=[];
    dialog.showMessageBox=async (_owner,prompt)=>{
      const safe=prompt.defaultId===0 && prompt.cancelId===0 && prompt.buttons?.[0]==='取消';
      if (safe && prompt.title==='确认生产环境操作' && prompt.message==='连接到生产环境？' &&
          prompt.detail==='商品归档示例 · 未启用只读模式') return {response:1};
      const matches=safe && prompt.title==='生产环境保护' && prompt.message==='允许本次生产环境操作？' &&
        prompt.buttons[1]==='确认执行' && prompt.detail===expected+'\n请核对目标和变更范围。此确认仅对本次操作有效。';
      const allow=matches && globalThis.objectPrompts.length===1 && globalThis.acceptArchive===true;
      globalThis.acceptArchive=false;
      globalThis.objectPrompts.push(matches?(allow?'approved':'declined'):'unexpected');
      return {response:allow?1:0};
    };
  });
  const prompts=()=>desktop.evaluate(()=>globalThis.objectPrompts);
  const {source,target,other}=await page.evaluate(async files=>{
    const {connections,sql}=window.nexusApi;
    async function create(name,filePath,readOnly,productionDatabases) {
      const now=new Date().toISOString();
      const cfg=await connections.save({
        id:crypto.randomUUID(),type:'sqlite',env:'local',name,filePath,
        ...(productionDatabases && {productionDatabases}),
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
    const source=await create('商品调价示例',files.source,true);
    const target=await create('商品归档示例',files.target,false,['archive.sqlite']);
    const other=await create('父表复用示例',files.other,false);
    return {source,target,other};
  },pathsDb);
  assert.equal(new Set([source.id,target.id,other.id]).size,3);
  for (const [key,connection] of Object.entries({source,target,other})) {
    assert.equal(connection.database,basename(pathsDb[key]));
    assert.deepEqual(connection.tables,[key==='other'?'catalog_reused':'catalog_source']);
  }
  await page.reload();

  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  const field=(root,name)=>root.getByLabel(name,{exact:true});
  const single=page.getByRole('dialog',{name:'跨库传输',exact:true});
  const click=name=>button(single,name).click();
  const menu=page.getByRole('menu');
  const compare=page.getByRole('dialog',{name:'对比表结构',exact:true});
  const screenshot=async (root,name)=>{
    if (!evidence) return;
    const text=await root.innerText();
    assert.ok(!/[a-z]:[\\/]|\\\\|password|密码|ConnBase-object-transfer-/i.test(text),'Unexpected private information');
    assert.equal(await root.locator('input[type=password]').count(),0);
    await mkdir(evidence,{recursive:true});
    const png=await root.screenshot({animations:'disabled',scale:'css'});
    await writeFile(join(evidence,name+'.png'),png,{flag:'wx'});
  };
  const choose=async (node,action,capture=false)=>{
    await node.click({button:'right'});
    const item=menu.getByRole('menuitem',{name:action,exact:true});
    await item.waitFor();
    if (capture) await screenshot(menu,'menu');
    await item.click();
    await menu.waitFor({state:'hidden'});
  };
  const paste=async (destination,table)=>{
    await choose(button(page,'打开 "products.sqlite".catalog_source'),'复制表');
    const node=table==='catalog_reused'
      ? button(page,'打开 "parent.sqlite".catalog_reused')
      : button(page,'数据库 '+destination.database);
    await choose(node,'粘贴表',table==='catalog_reused');
    await single.waitFor();
    assert.match(await single.innerText(),/源表\s+.*商品调价示例.*products\.sqlite.*catalog_source/);
    assert.equal(await field(single,'目标连接').inputValue(),destination.id);
    assert.equal(await field(single,'目标库').inputValue(),destination.database);
    assert.ok(await field(single,'目标连接').isDisabled() && await field(single,'目标库').isDisabled());
    assert.equal(await field(single,'目标表').inputValue(),table);
    assert.equal(await field(single,'写入策略').inputValue(),'append');
    await single.getByText('范围 · 整表',{exact:true}).waitFor();
    if (table) {
      for (const name of ['id','label']) {
        assert.equal(await field(single,name+' 的目标字段').inputValue(),name);
      }
    }
  };
  const preview=async()=>{
    await click('预览传输');
    await single.getByText('预计写入 2 行',{exact:true}).waitFor();
    const samples=field(single,'预览记录');
    assert.equal(await samples.locator('option').count(),2);
    await single.getByText('"旅行茶具"',{exact:true}).waitFor();
    await samples.selectOption('1');
    await single.getByText('"手冲咖啡壶"',{exact:true}).waitFor();
  };
  const apply=button(single,'确认追加 2 行');
  const confirmTable=field(single,'确认目标表名');
  const reviewArchive=async()=>{
    await preview();
    const converted=single.getByRole('table',{name:'字段与行值预览'}).getByRole('row').filter({hasText:'id → id'});
    assert.match(await converted.innerText(),/INTEGER → TEXT/i);
    assert.match(await converted.innerText(),/源值 102/);
    await converted.getByText('"102"',{exact:true}).waitFor();
    assert.match(await single.innerText(),/生产环境 · .*商品归档示例.*archive\.sqlite.*catalog_source/);
    assert.equal(await confirmTable.inputValue(),'');
    assert.ok(await apply.isDisabled());
    await confirmTable.fill('catalog_reused');
    assert.ok(await apply.isDisabled());
    await confirmTable.fill('catalog_source');
    assert.ok(await apply.isEnabled());
    await unchanged();
  };
  const finish=async (pattern,capture=false)=>{
    await single.getByText(pattern).waitFor();
    assert.equal(await confirmTable.count(),0);
    assert.equal(await apply.count(),0);
    if (capture) await screenshot(single,'success');
    await click('返回对象树');
    await single.waitFor({state:'hidden'});
  };

  // A database paste resolves the exact same table name and leaves all writes
  // behind the existing preview, typed production confirmation and native prompt.
  const sourceButton=button(page,'打开 "products.sqlite".catalog_source');
  const destinationButton=button(page,'数据库 archive.sqlite');
  const clear=button(page,'取消复制表');
  await sourceButton.press('Control+c');
  await clear.waitFor();
  await destinationButton.press('Control+v');
  await single.waitFor();
  assert.equal(await field(single,'目标表').inputValue(),'catalog_source');
  await click('取消');
  await single.waitFor({state:'hidden'});
  await clear.click();
  await clear.waitFor({state:'hidden'});
  await destinationButton.press('Shift+F10');
  assert.ok(await menu.getByRole('menuitem',{name:'粘贴表',exact:true}).isDisabled());
  await page.keyboard.press('Escape');
  await menu.waitFor({state:'hidden'});
  await unchanged();
  console.log('PASS Windows keyboard copy, paste, cancel and clear without writes');
  await paste(target,'catalog_source');
  await unchanged();
  await screenshot(single,'draft');
  await reviewArchive();
  assert.deepEqual(await prompts(),[]);
  await apply.click();
  await single.getByRole('alert').filter({hasText:'已取消生产环境写入'}).waitFor();
  assert.deepEqual(await prompts(),['declined']);
  await unchanged();
  await reviewArchive();
  await screenshot(single,'review');
  await desktop.evaluate(()=>{ globalThis.acceptArchive=true; });
  await apply.click();
  await finish(/^已追加 2 行至 .*商品归档示例.*archive\.sqlite.*catalog_source$/,true);
  assert.deepEqual(await prompts(),['declined','approved']);
  const archived=await readFile(pathsDb.target);
  assert.notDeepEqual(archived,initialTarget);
  await unchanged(archived);
  console.log('PASS same-name paste and mappings, rejected production write, fresh review and confirmed append');

  // An explicit target table overrides the source name. Its nullable extra
  // column is not a source field and the original target row must survive.
  await paste(other,'catalog_reused');
  await unchanged(archived);
  await preview();
  assert.match(await single.innerText(),/父表复用示例.*parent\.sqlite.*catalog_reused/);
  const approve=field(single,'确认向目标表追加');
  assert.ok(!await approve.isChecked() && await apply.isDisabled());
  await approve.check();
  assert.ok(await apply.isEnabled());
  await unchanged(archived);
  await apply.click();
  await finish(/^已追加 2 行至 .*父表复用示例.*parent\.sqlite.*catalog_reused$/);
  const reused=await readFile(pathsDb.other);
  assert.notDeepEqual(reused,initialOther);
  await unchanged(archived,reused);
  console.log('PASS explicit different-name paste, matching fields, full-table review and local confirmation');

  // The same database has no catalog_source. Never guess catalog_reused or
  // create an empty table without going through the schema deployment flow.
  await paste(other,'');
  assert.ok(await button(single,'预览传输').isDisabled());
  await unchanged(archived,reused);
  await click('按来源创建缺表');
  await compare.waitFor();
  for (const [label,value] of [
    ['参考连接 *',source.id],['参考数据库 *',source.database],['参考表 *','catalog_source'],
    ['目标操作','create'],['目标连接 *',other.id],['目标数据库 *',other.database],
    ['新建目标表名 *','catalog_source'],
  ]) assert.equal(await field(compare,label).inputValue(),value);
  assert.ok(await button(compare,'部署结构').isEnabled());
  await unchanged(archived,reused);
  await screenshot(compare,'create');
  await compare.getByText('关闭',{exact:true}).click();
  await compare.waitFor({state:'hidden'});
  await unchanged(archived,reused);
  assert.deepEqual(await prompts(),['declined','approved']);
  console.log('PASS missing table opened creation mode with both endpoints, closing created nothing');

  await page.evaluate(async ids=>{
    for (const id of ids) await window.nexusApi.connections.disconnect(id);
  },[target.id,other.id,source.id]);
  await unchanged(archived,reused);
  function inspect(file,table,expected) {
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      const rows=sql=>db.prepare(sql).all().map(Object.values);
      assert.deepEqual(rows('PRAGMA quick_check'),[['ok']]);
      assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE type='table'"),[[table]]);
      assert.deepEqual(rows('SELECT * FROM '+table+' ORDER BY id'),expected);
    } finally { db.close(); }
  }
  const products=[[101,'旅行茶具'],[102,'手冲咖啡壶']];
  inspect(pathsDb.source,'catalog_source',products);
  inspect(pathsDb.target,'catalog_source',[['100','随行杯'],...products.map(([id,name])=>[String(id),name])]);
  inspect(pathsDb.other,'catalog_reused',[[9,'原有商品','华东'],...products.map(row=>[...row,null])]);
  assert.deepEqual(errors,[]);
  console.log('PASS independent SQLite readback, exact tables and rows, preserved source and existing target rows');
} finally {
  try { await desktop?.close(); }
  finally {
    assert.equal(await realpath(profile),profile);
    assert.equal(dirname(profile),temporaryRoot);
    assert.ok(/^ConnBase-object-transfer-[a-zA-Z0-9]+$/.test(basename(profile)));
    await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
  }
}
