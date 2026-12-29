// node scripts/verify-insert-preview-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp>
// Only package and connection setup, history reads and teardown use IPC directly.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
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
const profile=await mkdtemp(join(root,'ConnBase-insert-preview-'));
assert.equal(dirname(profile),root);
assert.equal(await realpath(profile),profile);
const database='impact.sqlite';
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
  page.setDefaultTimeout(45000);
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
    if(!driver?.enabled || !['sql.catalog-search','sql.bound-query'].every(k=>driver.connector.profile.capabilities.includes(k))) throw Error('Missing SQLite capabilities');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS isolated packaged Windows app and verified SQLite',receipt.version);

  await writeFile(file,'',{flag:'wx'});
  const seed=new DatabaseSync(file);
  try {
    seed.exec(`CREATE TABLE drafts(id INTEGER PRIMARY KEY,label TEXT,marker TEXT DEFAULT '默认值');
      INSERT INTO drafts(id,label) VALUES(77,'原始记录');
      CREATE TABLE insert_log(draft_id INTEGER);
      CREATE TRIGGER log_inserts AFTER INSERT ON drafts BEGIN
        INSERT INTO insert_log VALUES(NEW.id);
      END;`);
    // A genuine insert would leave an observable second write. Roll back the
    // positive control before the application opens this test database.
    seed.exec("BEGIN; INSERT INTO drafts(id,label) VALUES(1,'control')");
    assert.equal(seed.prepare('SELECT draft_id FROM insert_log').get().draft_id,1);
    seed.exec('ROLLBACK');
  } finally {seed.close();}
  const original=await readFile(file);
  const unchanged=async()=>{
    const reader=new DatabaseSync(file,{readOnly:true});
    try {
      assert.deepEqual(reader.prepare('SELECT id,label,marker FROM drafts').all().map(Object.values),
        [[77,'原始记录','默认值']]);
      assert.deepEqual(reader.prepare('SELECT draft_id FROM insert_log').all(),[]);
    } finally {reader.close();}
    assert.deepEqual(await readFile(file),original);
  };
  await unchanged();
  const id=await page.evaluate(async filePath=>{
    const {connections}=window.nexusApi;
    const now=new Date().toISOString();
    const cfg=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name:'预览验收',filePath,
      connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly:false,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    if(cfg.filePath!==filePath || cfg.type!=='sqlite' || cfg.readOnly) throw Error('Unexpected fixture target');
    return cfg.id;
  },file);
  await page.reload();
  await page.getByRole('complementary').getByTitle(/^预览验收 · /).click();
  await page.getByRole('button',{name:/^浏览对象 · /}).waitFor();
  await page.getByTitle('新建查询 (Ctrl+T)').click();
  await page.waitForFunction(name=>document.querySelector('select[aria-label="当前数据库"]')?.value===name,database);
  const history=()=>page.evaluate(()=>window.nexusApi.workspace.getHistory());
  const baseline=await history();
  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  const editor=page.locator('.cm-content[contenteditable="true"]:visible');
  const impact=page.getByRole('dialog',{name:'只读影响预览',exact:true});
  const preview=async sql=>{
    await editor.click();
    editingDraft=true;
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText(sql);
    await page.keyboard.press('Control+Home');
    assert.equal(await editor.textContent(),sql);
    await button(page,'影响预览').click();
  };
  const close=async()=>{
    assert.equal(await impact.getByRole('button',{name:/执行|提交|运行/}).count(),0);
    await button(impact,'关闭预览').click();
    await impact.waitFor({state:'hidden'});
    await unchanged();
  };
  const secret="fixture-private O'Neil; 中文";
  await preview('INSERT INTO main.drafts (id,label) VALUES (1,:name),(2,NULL)');
  const parameters=page.getByRole('dialog',{name:'填写 SQL 参数',exact:true});
  await parameters.getByLabel('name 值',{exact:true}).fill(secret);
  await button(parameters,'只读预览').click();
  await impact.getByText('拟新增 2 行',{exact:true}).waitFor();
  const content=await impact.innerText();
  assert.ok(content.includes('impact.sqlite / main.drafts'));
  assert.match(content,/未执行 INSERT/);
  assert.match(content,/不检查唯一键冲突/);
  assert.match(content,/未指定 1 列/);
  assert.doesNotMatch(content,/整张表|匹配 \d+ 行/);
  const sample=impact.getByRole('table',{name:'拟新增样本',exact:true});
  await sample.getByRole('columnheader',{name:/id.*主键/}).waitFor();
  const rows=await sample.locator('tbody tr').evaluateAll(items=>items.map(row=>Array.from(row.cells,c=>c.textContent)));
  assert.equal(rows.length,2);
  for(const [i,row] of rows.entries()) {
    assert.equal(row.length,3);
    assert.equal(row[0],String(i+1));
    assert.match(row[1],/数值/);
    assert.ok(row[1].includes(String(i+1)));
  }
  assert.ok(rows[0][2].includes("'"+secret.replaceAll("'","''")+"'"));
  assert.match(rows[0][2],/文本/);
  assert.equal(rows[1][2],'NULL');
  await close();
  const afterInsert=await history();
  assert.equal(afterInsert.length,baseline.length+1);
  const [entry]=afterInsert;
  assert.equal(entry.status,'success');
  assert.match(entry.statement,/^-- .*INSERT.*drafts.*拟新增 2 行/i);
  assert.equal(entry.database,database);
  assert.equal(entry.rowCount,undefined);
  assert.doesNotMatch(JSON.stringify(afterInsert),/fixture-private|Neil|:name|VALUES\s*\(/i);
  console.log('PASS two typed INSERT proposals, omitted default column, redacted history and untouched trigger log');

  for(const sql of ["UPDATE main.drafts SET label='未写更新值' WHERE id=77","DELETE FROM main.drafts WHERE id=77"]) {
    await preview(sql);
    await impact.getByText('匹配 1 行',{exact:true}).waitFor();
    const matched=await impact.getByRole('table',{name:'匹配样本',exact:true}).innerText();
    assert.match(matched,/原始记录/);
    if(sql.startsWith('UPDATE')) assert.match(matched,/未写更新值/);
    await close();
  }
  await preview("UPDATE main.drafts SET id=id+17 WHERE id=77");
  await impact.getByText('匹配 1 行',{exact:true}).waitFor();
  const change=impact.getByRole('table',{name:'匹配样本',exact:true});
  assert.match(await change.innerText(),/逐行计算/);
  assert.match(await change.innerText(),/77\s*→\s*94/);
  await close();
  console.log('PASS computed the per-row value locally and kept the source untouched');
  const finalHistory=await history();
  assert.equal(finalHistory.length,baseline.length+4);
  assert.doesNotMatch(JSON.stringify(finalHistory),/fixture-private|Neil|:name|原始记录|未写更新值/);
  const closeQuery=page.getByRole('button',{name:/关闭标签页 查询/});
  await closeQuery.click();
  const draft=page.getByRole('dialog').filter({hasText:'脚本尚未保存'});
  await button(draft,'放弃更改').click();
  await closeQuery.waitFor({state:'detached'});
  editingDraft=false;
  await page.evaluate(id=>window.nexusApi.connections.disconnect(id),id);
  assert.deepEqual(errors,[]);
  await desktop.close();
  desktop=undefined;
  await unchanged();
  console.log('PASS file-backed UPDATE and DELETE samples, application closed and SQLite tables and bytes verified');
} finally {
  if(editingDraft) await desktop.evaluate(({app})=>app.exit(1)).catch(()=>{});
  else await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),root);
  assert.match(basename(profile),/^ConnBase-insert-preview-[a-zA-Z0-9]+$/);
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
