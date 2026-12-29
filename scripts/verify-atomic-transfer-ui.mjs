// node scripts/verify-atomic-transfer-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp> <new-screens-directory> [--production]
// Use the real signed SQLite package, one isolated profile and two temporary databases.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';

assert.equal(process.platform,'win32');
const production=process.argv[5]==='--production';
assert.equal(process.argv.length,production?6:5,'Pass ConnBase.exe, sqlite.cbp and a new screenshot directory');
const executablePath=await realpath(resolve(process.argv[2]));
const plugin=await realpath(resolve(process.argv[3]));
const evidence=resolve(process.argv[4]);
assert.equal(basename(executablePath).toLowerCase(),'connbase.exe');
assert.equal(basename(dirname(executablePath)).toLowerCase(),'win-unpacked');
assert.equal(basename(plugin).toLowerCase(),'sqlite.cbp');
const digest=createHash('sha256').update(await readFile(plugin)).digest('hex');
const env={...process.env};
for(const key of Object.keys(env)) {
  if(/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}

const root=await realpath(tmpdir());
const profile=await mkdtemp(join(root,'ConnBase-atomic-transfer-'));
const source=join(profile,'roster.sqlite'),target=join(profile,'directory.sqlite');
const configs=[['新店组织名册',source,true],['门店组织档案',target,false]];
const errors=[];
let desktop,page;
const button=(box,name)=>box.getByRole('button',{name,exact:true});
const field=(box,name)=>box.getByLabel(name,{exact:true});
const dialog=name=>page.getByRole('dialog',{name,exact:true});

const teams=[[1,null,'运营中心'],[3,2,'门店配送组']];
const staff=[[2,1,'配送主管']];
const retained=[[90,null,'门店配送组']];

function seed() {
  const incoming=new DatabaseSync(source);
  try {
    incoming.exec('CREATE TABLE roster_staff(id INTEGER PRIMARY KEY,team_id INTEGER NOT NULL,label TEXT NOT NULL);'+
      'CREATE TABLE roster_teams(id INTEGER PRIMARY KEY,lead_id INTEGER,label TEXT NOT NULL)');
    const add=incoming.prepare('INSERT INTO roster_teams VALUES(?,?,?)');
    for(const row of teams)add.run(...row);
    incoming.prepare('INSERT INTO roster_staff VALUES(?,?,?)').run(...staff[0]);
  } finally {incoming.close();}
  const archive=new DatabaseSync(target);
  try {
    archive.exec('PRAGMA foreign_keys=ON');
    for(const prefix of ['trial_','']) {
      archive.exec('CREATE TABLE '+prefix+'teams(id INTEGER PRIMARY KEY,lead_id INTEGER,label TEXT UNIQUE NOT NULL,'+
        'FOREIGN KEY(lead_id) REFERENCES '+prefix+'staff(id));'+
        'CREATE TABLE '+prefix+'staff(id INTEGER PRIMARY KEY,team_id INTEGER NOT NULL,label TEXT NOT NULL,'+
        'FOREIGN KEY(team_id) REFERENCES '+prefix+'teams(id))');
    }
    // Only the last segment of the first batch conflicts with this existing unique label.
    archive.prepare('INSERT INTO trial_teams VALUES(?,?,?)').run(...retained[0]);
  } finally {archive.close();}
}

function checkArchive(committed) {
  const db=new DatabaseSync(target,{readOnly:true});
  try {
    const rows=sql=>db.prepare(sql).all().map(Object.values);
    assert.deepEqual(rows('PRAGMA quick_check'),[['ok']]);
    assert.deepEqual(rows('PRAGMA foreign_key_check'),[]);
    for(const prefix of ['trial_','']) {
      const written=!prefix && committed;
      assert.deepEqual(rows('PRAGMA foreign_key_list('+prefix+'teams)'),
        [[0,0,prefix+'staff','lead_id','id','NO ACTION','NO ACTION','NONE']]);
      assert.deepEqual(rows('PRAGMA foreign_key_list('+prefix+'staff)'),
        [[0,0,prefix+'teams','team_id','id','NO ACTION','NO ACTION','NONE']]);
      assert.deepEqual(rows('SELECT * FROM '+prefix+'teams ORDER BY id'),written?teams:prefix?retained:[]);
      assert.deepEqual(rows('SELECT * FROM '+prefix+'staff ORDER BY id'),written?staff:[]);
    }
  } finally {db.close();}
}

async function capture(box,name) {
  const text=await box.innerText();
  assert.ok(!/密码|password|\b[a-z]:[\\/]|ConnBase-atomic-transfer-/i.test(text));
  assert.equal(await box.locator('[type=password]').count(),0);
  const png=await box.screenshot({animations:'disabled',scale:'css'});
  await writeFile(join(evidence,name+'.png'),png,{flag:'wx'});
}

async function launch() {
  desktop=await _electron.launch({executablePath,cwd:profile,env,timeout:45000,
    args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  page=await desktop.firstWindow({timeout:45000});
  const paths=await desktop.evaluate(({app})=>({
    packaged:app.isPackaged,exe:app.getPath('exe'),data:app.getPath('userData'),
    argument:app.commandLine.getSwitchValue('user-data-dir'),
  }));
  assert.ok(paths.packaged);
  assert.equal(await realpath(paths.exe),executablePath);
  assert.equal(await realpath(paths.data),profile);
  assert.equal(await realpath(paths.argument),profile);
  page.on('pageerror',error=>errors.push(error.name));
  page.setDefaultTimeout(45000);
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor();
  assert.equal(fileURLToPath(page.url()),join(dirname(executablePath),'resources','app.asar','dist','index.html'));
}

async function close() {
  await desktop.close();
  desktop=undefined;
}

async function install() {
  assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),0);
  await desktop.evaluate(({dialog},file)=>{
    const open=dialog.showOpenDialog;
    dialog.showOpenDialog=async()=>{dialog.showOpenDialog=open;return {canceled:false,filePaths:[file]};};
  },plugin);
  const ids=await page.evaluate(async({configs,digest,production})=>{
    const {tools,connections}=window.nexusApi;
    const preview=await tools.preview();
    if(preview.tool.id!=='drivers.sqlite' || preview.packageHash!==digest)throw Error('Unexpected package');
    const driver=(await tools.install(preview.token)).find(t=>t.id==='drivers.sqlite');
    if(!driver?.enabled || !['sql.stream-rows','sql.committed-stream','sql.verified-append','sql.verified-batch']
      .every(cap=>driver.connector.profile.capabilities.includes(cap)))throw Error('SQLite transfer unavailable');
    const proof=await tools.verifyPackage(driver.id,driver.version);
    if(!proof.signed || proof.sha256!==digest)throw Error('Unverified SQLite package');
    const now=new Date().toISOString(),ids=[];
    for(const [name,filePath,readOnly] of configs) {
      const saved=await connections.save({
        id:crypto.randomUUID(),name,filePath,readOnly,type:'sqlite',env:'local',
        ...(production && !readOnly && {productionDatabases:['directory.sqlite']}),
        connectorId:driver.id,connectorSource:'local',host:'localhost',port:0,
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
      });
      ids.push(saved.id);
    }
    return ids;
  },{configs,digest,production});
  assert.notEqual(ids[0],ids[1]);
  await page.reload();
  return ids;
}

async function connect(ids) {
  const saved=await page.evaluate(async ids=>{
    const {connections}=await window.nexusApi.connections.list();
    if(connections.length!==2)throw Error('Unexpected saved profile');
    return ids.map(id=>{
      const item=connections.find(c=>c.id===id);
      if(item?.type!=='sqlite' || item.connectorId!=='drivers.sqlite')throw Error('Unexpected connector');
      return [item.name,item.filePath,item.readOnly];
    });
  },ids);
  assert.deepEqual(saved,configs);
  for(const [name] of configs) {
    const row=page.locator('.cb-saved > .cb-row').filter({hasText:name});
    await button(row,'连接').click();
    await button(row,'已连接').waitFor();
  }
}

// Only acknowledge exact prompts from these disposable fixtures. The second
// table is declined once. The next run must request both approvals again.
async function guardPrompts() {
  await desktop.evaluate(({dialog})=>{
    const events=globalThis.approvalChecks=[];
    const expected=['trial_staff','trial_teams','trial_staff','trial_teams','staff','teams'];
    dialog.showMessageBox=async(_owner,prompt)=>{
      const safe=prompt.defaultId===0 && prompt.cancelId===0 && prompt.buttons?.[0]==='取消';
      if (safe && prompt.title==='确认生产环境操作' && prompt.message==='连接到生产环境？' &&
          prompt.detail==='门店组织档案 · 未启用只读模式')return {response:1};
      const index=events.length,table=expected[index];
      const detail='整批事务 · 核准本表 · 严格追加 · 新增 '+(index%2+1)+' 行，更新 0 行 · 门店组织档案 / directory.sqlite / '+
        table+'\n请核对目标和变更范围。此确认仅对本次操作有效。';
      const valid=table && safe && prompt.title==='生产环境保护' && prompt.message==='允许本次生产环境操作？' &&
        prompt.detail===detail && prompt.buttons[1]==='确认执行';
      events.push(valid?table:'unexpected');
      return {response:valid && index!==1?1:0};
    };
  });
}

async function draft(targetId,prefix) {
  // Select the child first. Neither table-by-table ordering can satisfy these foreign keys.
  await button(page,'跨库传输').click();
  const single=dialog('跨库传输');
  await single.getByText('范围 · 整表',{exact:true}).waitFor();
  await field(single,'目标连接').selectOption(targetId);
  await field(single,'目标库').selectOption(basename(target));
  await field(single,'目标表').selectOption(prefix+'staff');
  await button(single,'添加更多表').click();
  const batch=dialog('多表传输');
  await field(batch,'新增源表').selectOption('roster_teams');
  await field(batch,'新增目标表').selectOption(prefix+'teams');
  await button(batch,'读取字段').click();
  await button(batch,'加入批次').click();
  const atomic=field(batch,'整批事务');
  assert.equal(await atomic.isChecked(),false);
  await atomic.check();
  assert.equal(await field(batch,'在本机加密保存续做记录').count(),0);
  return batch;
}

async function review(batch,prefix) {
  await button(batch,'预检批次').click();
  const order=['teams','staff','teams'].map(t=>prefix+t+'（1 行）').join(' → ');
  await batch.getByText('执行顺序 · 共 3 段',{exact:true}).waitFor();
  await batch.getByText(order,{exact:true}).waitFor();
  if(!prefix)await capture(batch,'review');
  const samples=batch.getByText('字段映射与预览样本',{exact:true});
  await samples.nth(1).click();
  const choices=field(batch,'第 2 张表预览记录');
  assert.equal(await choices.locator('option').count(),2);
  await choices.selectOption('1');
  await batch.getByText('"门店配送组"',{exact:true}).waitFor();
  if(!prefix)await capture(batch,'sample');
  await samples.nth(1).click();
  const first=field(batch,'确认第 1 张目标表名'),last=field(batch,'确认第 2 张目标表名');
  const approve=field(batch,'确认整批提交'),submit=button(batch,'确认整批提交 2 张表');
  assert.equal(await first.inputValue(),'');
  assert.equal(await last.inputValue(),'');
  assert.equal(await approve.isChecked(),false);
  await first.fill(prefix+'staff');
  await last.fill(prefix+'teams');
  assert.ok(await submit.isDisabled());
  await approve.check();
  assert.ok(await submit.isEnabled());
  if(!prefix)await capture(batch,'confirm');
}

async function apply(batch,success) {
  // Capture only the progress counters emitted by the real main process.
  await page.evaluate(()=>{
    const events=[];
    const remove=window.nexusApi.io.onProgress(({phase,tableIndex,rows})=>{
      if(phase==='write' && rows>0)events.push([tableIndex,rows]);
      if(phase==='commit')events.push('commit');
    });
    window.endAtomicCapture=()=>{remove();return events;};
  });
  await button(batch,'确认整批提交 2 张表').click();
  await batch.getByText(success?/整批已提交.*写入 3 行/:/整批未提交/).waitFor();
  if(!success)await batch.getByText(/trial_teams.*唯一约束/).waitFor();
  assert.equal(await batch.getByText(/整批事务至少需要两张表/).count(),0);
  const progress=await page.evaluate(()=>{
    const events=window.endAtomicCapture();
    delete window.endAtomicCapture;
    return events;
  });
  assert.deepEqual(progress,success?[[1,1],[0,1],[1,2],'commit']:[[1,1],[0,1]]);
  await capture(batch,success?'success':'rollback');
  await button(batch,'关闭批次').click();
  await batch.waitFor({state:'hidden'});
}

try {
  assert.equal(dirname(profile),root);
  assert.equal(await realpath(profile),profile);
  await mkdir(dirname(evidence),{recursive:true});
  await mkdir(evidence);
  seed();
  const incoming=await readFile(source),original=await readFile(target);
  const unchanged=async()=>{
    assert.deepEqual(await readFile(source),incoming);
    assert.deepEqual(await readFile(target),original);
  };
  checkArchive(false);
  await launch();
  const ids=await install();
  if(production)await guardPrompts();
  await connect(ids);
  await field(page,'搜索数据源').fill('roster_staff');
  await page.getByRole('button',{name:/^打开 .*roster_staff$/}).click();
  await page.getByRole('cell',{name:staff[0][2],exact:true}).waitFor();

  const conflict=await draft(ids[1],'trial_');
  await review(conflict,'trial_');
  if (production) {
    await page.evaluate(()=>{
      const events=[];
      const remove=window.nexusApi.io.onProgress(({phase})=>events.push(phase));
      window.endAtomicCapture=()=>{remove();return events;};
    });
    await button(conflict,'确认整批提交 2 张表').click();
    await conflict.getByText(/已取消生产环境写入.*未写入任何表/).waitFor();
    const progress=await page.evaluate(()=>window.endAtomicCapture());
    assert.deepEqual(progress,[]);
    assert.deepEqual(await desktop.evaluate(()=>globalThis.approvalChecks),['trial_staff','trial_teams']);
    await unchanged();
    checkArchive(false);
    await capture(conflict,'declined');
    await review(conflict,'trial_');
    console.log('PASS second approval declined before first write, fresh review cleared confirmations');
  }
  await unchanged();
  await apply(conflict,false);
  await unchanged();
  checkArchive(false);
  console.log('PASS both prior segments rolled back on the final unique constraint, both files byte-identical');

  const batch=await draft(ids[1],'');
  await capture(batch,'draft');
  await review(batch,'');
  await unchanged();
  await apply(batch,true);
  if (production) assert.deepEqual(await desktop.evaluate(()=>globalThis.approvalChecks),
    ['trial_staff','trial_teams','trial_staff','trial_teams','staff','teams']);
  await close();
  assert.deepEqual(await readFile(source),incoming);
  checkArchive(true);
  assert.deepEqual(errors,[]);
  console.log('PASS three interleaved writes, one commit, independently checked both FK pairs and all rows');
} finally {
  try {await desktop?.close();}
  finally {
    assert.equal(await realpath(profile),profile);
    assert.equal(dirname(profile),root);
    assert.match(basename(profile),/^ConnBase-atomic-transfer-[a-zA-Z0-9]+$/);
    await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
  }
}
