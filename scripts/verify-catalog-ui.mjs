// node scripts/verify-catalog-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp>
// Only setup, external DDL and independent readback use IPC directly. All discovery,
// object opens and SQL completion use the visible controls in the packaged app.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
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
  if (/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}

const root=await realpath(tmpdir());
const profile=await mkdtemp(join(root,'ConnBase-catalog-'));
assert.equal(dirname(profile),root);
assert.equal(await realpath(profile),profile);
const database='catalog.sqlite';
const file=join(profile,database);
const errors=[];
let desktop,page,editingDraft=false;
async function launch() {
  desktop=await _electron.launch({executablePath,cwd:profile,env,timeout:45000,
    args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  page=await desktop.firstWindow({timeout:45000});
  const paths=await desktop.evaluate(({app})=>({
    packaged:app.isPackaged,exe:app.getPath('exe'),profile:app.getPath('userData'),
    argument:app.commandLine.getSwitchValue('user-data-dir'),
  }));
  assert.ok(paths.packaged);
  assert.equal(await realpath(paths.exe),executablePath);
  assert.equal(await realpath(paths.profile),profile);
  assert.equal(await realpath(paths.argument),profile);
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(20000);
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor();
  assert.equal(fileURLToPath(page.url()),join(dirname(executablePath),'resources','app.asar','dist','index.html'));
}

try {
  await launch();
  assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),0);
  await desktop.evaluate(({dialog},file)=>{
    const open=dialog.showOpenDialog;
    dialog.showOpenDialog=async()=>{
      dialog.showOpenDialog=open;
      return {canceled:false,filePaths:[file]};
    };
  },plugin);
  const receipt=await page.evaluate(async()=>{
    const {tools}=window.nexusApi;
    const preview=await tools.preview();
    const installed=await tools.install(preview.token);
    const driver=installed.find(t=>t.id==='drivers.sqlite');
    if(!driver?.enabled || !driver.connector.profile.capabilities.includes('sql.catalog-search')) throw Error('Missing SQLite catalog search capability');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS isolated packaged Windows app and verified SQLite',receipt.version);

  const connectionId=await page.evaluate(async filePath=>{
    const {connections,sql}=window.nexusApi;
    const now=new Date().toISOString();
    const cfg=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name:'目录验收',filePath,deferCatalog:true,
      connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly:false,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    if(cfg.filePath!==filePath || cfg.type!=='sqlite' || cfg.deferCatalog!==true) throw Error('Invalid fixture configuration');
    if((await connections.connect(cfg.id)).status!=='connected') throw Error('Fixture connection failed');
    try {
      const ddl=Array.from({length:27},(_,index)=>{
        const name='catalog_'+String(index+1).padStart(2,'0');
        return 'CREATE TABLE '+name+' (id INTEGER PRIMARY KEY, lookup_tag TEXT'+(index===26?', reviewed_amount INTEGER':'')+')';
      });
      ddl.push(
        'CREATE INDEX ix_reviewed_amount ON catalog_27(reviewed_amount)',
        "INSERT INTO catalog_27 VALUES (27,'目标记录',9027)",
        "INSERT INTO catalog_01 VALUES (27,'其他记录')",
        'CREATE TABLE replace_me (id INTEGER PRIMARY KEY, lookupXtag TEXT)',
        'CREATE VIEW matching_view AS SELECT id,lookup_tag AS "命中%_列" FROM catalog_27',
        'CREATE VIEW other_view AS SELECT id,lookup_tag AS "命中X_列" FROM catalog_01',
      );
      const setup=await sql.executeQuery(cfg.id,ddl.join('; '),'main');
      if(setup.hasError || setup.results.length!==ddl.length) throw Error('SQLite fixture setup incomplete');
      return cfg.id;
    } finally {await connections.disconnect(cfg.id);}
  },file);
  const original=await readFile(file);
  await page.reload();
  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  const connection=page.getByRole('complementary').getByTitle(/^目录验收 · /);
  await connection.waitFor();
  const saved=await page.evaluate(async id=>{
    const {connections}=window.nexusApi;
    const cfg=(await connections.list()).connections.find(c=>c.id===id);
    return {deferred:cfg?.deferCatalog,connected:(await connections.getStatuses())[id]?.status==='connected'};
  },connectionId);
  assert.deepEqual(saved,{deferred:true,connected:false});
  await connection.click();
  const deferred=async()=>{
    await page.getByText('未加载完整目录',{exact:true}).waitFor();
    await button(page,'加载完整目录').waitFor();
    assert.equal(await page.getByRole('button',{name:/^浏览对象 ·/}).count(),0);
    assert.equal(await page.getByRole('button',{name:/^打开 .*catalog_27/}).count(),0);
  };
  await deferred();
  console.log('PASS connected through the sidebar with the full directory still unloaded');

  const dialog=page.getByRole('dialog',{name:'对象浏览器 · 目录验收',exact:true});
  const query=dialog.getByRole('searchbox',{name:'查找内容'});
  const results=dialog.getByRole('table',{name:'在线查找结果'});
  const action=name=>button(dialog,name);
  const row=name=>results.getByRole('row').filter({
    has:page.getByRole('cell',{name:database+' / '+name,exact:true}),
  });
  const openSearch=async()=>{
    await button(page,'在线查找').click();
    await dialog.waitFor();
    const db=dialog.getByLabel('数据库 *',{exact:true});
    await db.locator('option[value="catalog.sqlite"]').waitFor({state:'attached'});
    assert.equal(await db.inputValue(),database);
  };
  const find=async (type,field,text)=>{
    await dialog.getByLabel('对象类型',{exact:true}).selectOption(type);
    await dialog.getByLabel('查找范围',{exact:true}).selectOption(field);
    await query.fill(text);
    await query.press('Enter');
  };
  const tablePage=async (from,to)=>{
    await dialog.getByText(from+'–'+to+' 条',{exact:true}).waitFor();
    const actual=await results.locator('tbody tr').evaluateAll(rows=>
      rows.map(r=>Array.from(r.cells).slice(0,3).map(c=>c.textContent)));
    assert.deepEqual(actual,Array.from({length:to-from+1},(_,i)=>[
      database+' / catalog_'+String(from+i).padStart(2,'0'),'表','lookup_tag',
    ]));
  };
  const history=()=>page.evaluate(()=>window.nexusApi.workspace.getHistory());
  const baseline=await history();
  await openSearch();
  await find('table','column','LOOKUP_TAG');
  await tablePage(1,25);
  assert.ok(await action('上一页').isDisabled());
  await action('下一页').click();
  await tablePage(26,27);
  assert.ok(await action('下一页').isDisabled());
  await action('上一页').click();
  await tablePage(1,25);
  await action('下一页').click();
  await tablePage(26,27);
  await button(row('catalog_27'),'详情').click();
  await dialog.getByText('列 3 · 索引 1',{exact:true}).click();
  await dialog.getByRole('cell',{name:'reviewed_amount',exact:true}).waitFor();
  await dialog.getByText('索引 ix_reviewed_amount (reviewed_amount)',{exact:true}).waitFor();
  await action('返回查找结果').click();
  await tablePage(26,27);
  assert.equal(await query.inputValue(),'LOOKUP_TAG');
  await action('关闭').click();
  await dialog.waitFor({state:'hidden'});
  await deferred();
  console.log('PASS literal column search, 25+2 pagination, table details and return to the selected page');

  // Open SQL before the grid so only the detail panel could have populated the column cache.
  await page.getByTitle('新建查询 (Ctrl+T)').click();
  const editor=page.locator('.cm-content[contenteditable="true"]:visible');
  await page.waitForFunction(db=>document.querySelector('select[aria-label="当前数据库"]')?.value===db,database);
  await editor.click();
  editingDraft=true;
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('SELECT t. FROM catalog_27 AS t');
  await page.keyboard.press('Home');
  for(let i=0;i<'SELECT t.'.length;i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Control+Space');
  const completion=page.locator('.cm-completionLabel').filter({hasText:/^reviewed_amount$/});
  await completion.waitFor();
  await page.locator('.cm-completionDetail').filter({hasText:/catalog_27.*INTEGER/}).first().waitFor();
  await completion.click();
  assert.equal(await editor.textContent(),'SELECT t."reviewed_amount" FROM catalog_27 AS t');
  const closeQuery=page.getByRole('button',{name:/关闭标签页 查询/});
  await closeQuery.click();
  const review=page.getByRole('dialog').filter({hasText:'脚本尚未保存'});
  await button(review,'放弃更改').click();
  await closeQuery.waitFor({state:'detached'});
  editingDraft=false;
  await deferred();
  console.log('PASS CodeMirror offered the inspected SQLite column on the correct database without a full directory');

  await openSearch();
  await find('view','column','命中%_');
  await dialog.getByText('1–1 条',{exact:true}).waitFor();
  await row('matching_view').getByRole('cell',{name:'命中%_列',exact:true}).waitFor();
  await button(row('matching_view'),'详情').click();
  await dialog.getByText('列 2 · 索引 0',{exact:true}).waitFor();
  await action('核对视图依赖').click();
  await dialog.getByText('查看视图源码',{exact:true}).click();
  await dialog.locator('pre').filter({hasText:/FROM catalog_27/}).last().waitFor();
  await action(database+' / catalog_27').click();
  await action('打开表').waitFor();
  await action('核对视图依赖').click();
  await action(database+' / matching_view').waitFor();
  assert.equal(await action(database+' / other_view').count(),0);
  assert.deepEqual(await readFile(file),original);
  console.log('PASS inspected the view definition and followed the actual table and reverse reference online');
  await action('返回查找结果').click();
  await find('table','name','catalog_27');
  await button(row('catalog_27'),'打开').click();
  await dialog.waitFor({state:'hidden'});
  await page.getByRole('cell',{name:'目标记录',exact:true}).waitFor();
  await page.getByRole('cell',{name:'9027',exact:true}).waitFor();
  assert.equal(await page.getByRole('cell',{name:'其他记录',exact:true}).count(),0);
  await deferred();
  assert.deepEqual(await history(),baseline);
  assert.deepEqual(await readFile(file),original);
  const readback=await page.evaluate(async ({connectionId,database})=>{
    const result=await window.nexusApi.sql.executeQuery(connectionId,
      'SELECT id,lookup_tag,reviewed_amount FROM main.catalog_27',database);
    if(result.hasError) throw Error('Failed to read back the opened table');
    return result.results[0].rows;
  },{connectionId,database});
  assert.deepEqual(readback,[{id:27,lookup_tag:'目标记录',reviewed_amount:9027}]);
  console.log('PASS literal Unicode view lookup and correct table grid with unchanged history, file and row');

  await openSearch();
  await find('table','name','replace_me');
  await button(row('replace_me'),'详情').click();
  await dialog.getByText('列 2 · 索引 0',{exact:true}).waitFor();
  await page.evaluate(async ({connectionId,database})=>{
    const result=await window.nexusApi.sql.executeQuery(connectionId,
      'DROP TABLE main.replace_me; CREATE VIEW main.replace_me AS SELECT id,lookup_tag FROM catalog_01',database);
    if(result.hasError || result.results.length!==2) throw Error('Failed to replace the stale table');
  },{connectionId,database});
  await action('打开表').click();
  await dialog.getByText(/对象已变化、不可见或名称有冲突/).waitFor();
  assert.ok(await action('重试').isVisible());
  await action('返回查找结果').click();
  await find('view','name','replace_me');
  await button(row('replace_me'),'详情').click();
  await action('打开视图').waitFor();
  await action('关闭').click();
  await dialog.waitFor({state:'hidden'});
  await deferred();
  await button(page,'加载完整目录').click();
  await page.getByRole('button',{name:/^浏览对象 · 30$/}).waitFor();
  assert.equal(await page.getByText('未加载完整目录',{exact:true}).count(),0);
  assert.deepEqual(errors,[]);
  console.log('PASS rejected a table replaced by a same-name view and loaded the 30-object tree only on request');
  const batchFile=await readFile(file);
  await button(page,'浏览对象 · 30').click();
  await action('批量管理').click();
  const choice=t=>dialog.getByLabel('选择对象 "'+database+'".'+t,{exact:true});
  await choice('catalog_01').check();
  await action('下一页').click();
  await choice('matching_view').check();
  await dialog.getByText('已选 2 / 100 · 本页外 1',{exact:true}).waitFor();
  await action('固定所选').click();
  await dialog.getByLabel('仅固定项').check();
  await dialog.getByText('1–2 / 2 个对象',{exact:true}).waitFor();
  assert.ok(await choice('catalog_01').isChecked());
  assert.ok(await choice('matching_view').isChecked());
  await action('核对所选视图依赖').click();
  await dialog.getByText('已核对 2 / 2',{exact:true}).waitFor();
  await dialog.locator('summary').filter({hasText:/catalog_01 .*被引用 2/}).click();
  await action(database+' / other_view').waitFor();
  await action(database+' / replace_me').waitFor();
  await dialog.locator('summary').filter({hasText:/matching_view .*引用 1/}).click();
  await action(database+' / catalog_27').waitFor();
  await action('取消固定所选').click();
  await dialog.getByText('没有匹配的可见对象',{exact:true}).waitFor();
  await dialog.getByLabel('仅固定项').uncheck();
  await action('清空选择').click();
  assert.ok(await action('打开所选').isDisabled());
  assert.deepEqual(await readFile(file),batchFile);
  assert.deepEqual(errors,[]);
  console.log('PASS cross-page table and view selection, bulk pins, dependency review and unchanged SQLite file');
} finally {
  // A failed editor assertion could leave the temporary draft blocking window close.
  if (editingDraft) await desktop.evaluate(({app})=>app.exit(1)).catch(()=>{});
  else await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),root);
  assert.ok(/^ConnBase-catalog-[a-zA-Z0-9]+$/.test(basename(profile)));
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
