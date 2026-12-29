// node scripts/verify-cycle-create-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp> <new-screens-directory> [--empty-staff]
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
const emptyStaff=process.argv[5]==='--empty-staff';
assert.equal(process.argv.length,emptyStaff?6:5,'Pass ConnBase.exe, sqlite.cbp and a new screenshot directory');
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
const profile=await mkdtemp(join(root,'ConnBase-cycle-create-'));
const source=join(profile,'roster.sqlite'),target=join(profile,'directory.sqlite');
const configs=[['新店组织名册',source,true],['门店组织档案',target,false]];
const errors=[];
let desktop,page;
const button=(box,name)=>box.getByRole('button',{name,exact:true});
const field=(box,name)=>box.getByLabel(name,{exact:true});
const dialog=name=>page.getByRole('dialog',{name,exact:true});

const teams=emptyStaff?[[1,null,'运营中心']]:[[1,null,'运营中心'],[3,2,'门店配送组']];
const staff=emptyStaff?[]:[[2,1,'配送主管','2001-02-03 04:05:06']];

function seed() {
  const db=new DatabaseSync(source);
  try {
    db.exec('PRAGMA foreign_keys=ON;'+
      'CREATE TABLE staff(id INTEGER PRIMARY KEY,team_id INTEGER NOT NULL,label TEXT NOT NULL,'+
      'created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,'+
      'CONSTRAINT fk_team FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE RESTRICT ON UPDATE CASCADE);'+
      'CREATE INDEX ix_staff_team ON staff(team_id);'+
      'CREATE TABLE teams(id INTEGER PRIMARY KEY,lead_id INTEGER,label TEXT NOT NULL,'+
      'CONSTRAINT fk_lead FOREIGN KEY(lead_id) REFERENCES staff(id) ON DELETE SET NULL ON UPDATE RESTRICT)');
    const add=db.prepare('INSERT INTO teams VALUES (?,?,?)');
    add.run(...teams[0]);
    if(!emptyStaff){
      db.prepare('INSERT INTO staff VALUES (?,?,?,?)').run(...staff[0]);
      add.run(...teams[1]);
    }
  } finally {db.close();}
  const blank=new DatabaseSync(target);
  try {blank.exec('PRAGMA user_version=1');}
  finally {blank.close();}
}

function checkFile(path,phase) {
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    const rows=sql=>db.prepare(sql).all().map(Object.values);
    assert.deepEqual(rows('PRAGMA quick_check'),[['ok']]);
    assert.deepEqual(rows('PRAGMA foreign_key_check'),[]);
    const objects=rows('SELECT type,name FROM main.sqlite_schema ORDER BY type,name');
    if(phase==='blank')return assert.deepEqual(objects,[]);
    const people=path===source?'staff':'staff_copy';
    const groups=path===source?'teams':'teams_copy';
    assert.deepEqual(objects,[['index','ix_staff_team'],['table',people],['table',groups]]);
    assert.deepEqual(rows('PRAGMA index_info(ix_staff_team)'),[[0,1,'team_id']]);
    assert.deepEqual(rows('PRAGMA table_info('+people+')').at(-1),[3,'created_at','TEXT',1,'CURRENT_TIMESTAMP',0]);
    assert.deepEqual(rows('PRAGMA foreign_key_list('+people+')'),[[0,0,groups,'team_id','id','CASCADE','RESTRICT','NONE']]);
    assert.deepEqual(rows('PRAGMA foreign_key_list('+groups+')'),[[0,0,people,'lead_id','id','RESTRICT','SET NULL','NONE']]);
    assert.deepEqual(rows('SELECT * FROM '+people+' ORDER BY id'),phase==='complete'?staff:[]);
    assert.deepEqual(rows('SELECT * FROM '+groups+' ORDER BY id'),phase==='complete'?teams:[]);
  } finally {db.close();}
}

function checkOmittedTime() {
  const db=new DatabaseSync(target);
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN');
    try {
      const row=db.prepare("INSERT INTO staff_copy(id,team_id,label) VALUES (4,1,'试填') "+
        "RETURNING created_at, CURRENT_TIMESTAMP AS inserted").get();
      assert.match(row.created_at,/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
      assert.equal(row.created_at,row.inserted);
    } finally {db.exec('ROLLBACK');}
  } finally {db.close();}
}

async function capture(box,name) {
  const text=await box.innerText();
  assert.ok(!/密码|password|\b[a-z]:[\\/]|ConnBase-cycle-create-/i.test(text));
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
  const ids=await page.evaluate(async({configs,digest})=>{
    const {tools,connections}=window.nexusApi;
    const preview=await tools.preview();
    if(preview.tool.id!=='drivers.sqlite' || preview.packageHash!==digest)throw Error('Unexpected package');
    const driver=(await tools.install(preview.token)).find(t=>t.id==='drivers.sqlite');
    if(!driver?.enabled || !['sql.stream-rows','sql.committed-stream','sql.verified-append','sql.verified-batch',
        'sql.schema-create','sql.schema-cycle']
      .every(cap=>driver.connector.profile.capabilities.includes(cap)))throw Error('SQLite schema cycle or batch transfer unavailable');
    const proof=await tools.verifyPackage(driver.id,driver.version);
    if(!proof.signed || proof.sha256!==digest)throw Error('Unverified SQLite package');
    const now=new Date().toISOString(),ids=[];
    for(const [name,filePath,readOnly] of configs) {
      const saved=await connections.save({
        id:crypto.randomUUID(),name,filePath,readOnly,type:'sqlite',env:'local',
        connectorId:driver.id,connectorSource:'local',host:'localhost',port:0,
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
      });
      ids.push(saved.id);
    }
    return ids;
  },{configs,digest});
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


async function review(targetId) {
  await field(page,'搜索数据源').fill('staff');
  await page.getByRole('button',{name:/^打开 .*staff$/}).click({button:'right'});
  await page.getByRole('menu').getByRole('menuitem',{name:'对比表结构',exact:true}).click();
  const compare=dialog('对比表结构');
  await field(compare,'目标操作').selectOption('create');
  await field(compare,'目标连接 *').selectOption(targetId);
  await field(compare,'目标数据库 *').selectOption(basename(target));
  const name=field(compare,'新建目标表名 *');
  assert.equal(await name.inputValue(),'staff');
  await name.fill('staff_copy');
  await button(compare,'部署结构').click();
  const deploy=dialog('部署结构');
  await deploy.getByText(/引用父表.*teams/).waitFor();
  await button(deploy,'添加表对').click();
  await field(deploy,'参考表 2 *').selectOption('teams');
  await field(deploy,'新建目标表名 2 *').fill('teams_copy');
  await button(deploy,'重新预览').click();
  await deploy.getByText('循环外键 · 2 张表一起创建',{exact:true}).waitFor();
  const a=field(deploy,'staff_copy · 新建表 staff_copy');
  const b=field(deploy,'teams_copy · 新建表 teams_copy');
  const review=button(deploy,'核对部署');
  assert.ok(await review.isDisabled()&&!await a.isChecked()&&!await b.isChecked());
  await a.check();
  assert.ok(await b.isChecked()&&await review.isEnabled());
  await b.uncheck();
  assert.ok(!await a.isChecked()&&await review.isDisabled());
  await b.focus();
  await page.keyboard.press('Space');
  assert.ok(await a.isChecked()&&await b.isChecked());
  await capture(deploy,'selection');
  await review.click();
  const cycle=deploy.getByRole('table',{name:'循环外键组 staff_copy、teams_copy',exact:true});
  assert.equal(await cycle.getByText('新增时默认使用目标库的当前日期或时间 · created_at',{exact:true}).count(),1);
  const sql=await cycle.locator('tbody tr td:last-child').allTextContents();
  assert.deepEqual(sql,[
    'CREATE TABLE main."staff_copy" ("id" INTEGER, "team_id" INTEGER NOT NULL, "label" TEXT NOT NULL, '+
      '"created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("id"), '+
      'CONSTRAINT "fk_team" FOREIGN KEY ("team_id") REFERENCES "teams_copy" ("id") ON DELETE RESTRICT ON UPDATE CASCADE);\n'+
      'CREATE INDEX main."ix_staff_team" ON "staff_copy" ("team_id")',
    'CREATE TABLE main."teams_copy" ("id" INTEGER, "lead_id" INTEGER, "label" TEXT NOT NULL, PRIMARY KEY ("id"), '+
      'CONSTRAINT "fk_lead" FOREIGN KEY ("lead_id") REFERENCES "staff_copy" ("id") ON DELETE SET NULL ON UPDATE RESTRICT)',
  ]);
  assert.ok(await button(deploy,'确认部署 2 步').isDisabled());
  await capture(deploy,'review');
  return deploy;
}

async function create(deploy) {
  await field(deploy,'已核对上述目标表和 SQL，确认变更结构').check();
  await button(deploy,'确认部署 2 步').click();
  await deploy.getByText(/已生效 2 \/ 2 步/).waitFor();
  const result=deploy.getByRole('table',{name:'逐步部署结果'});
  assert.deepEqual(await result.locator('tbody tr').evaluateAll(list=>list.map(tr=>Array.from(tr.cells,c=>c.textContent))),
    [['staff_copy','新建表 staff_copy','已生效'],['teams_copy','新建表 teams_copy','已生效']]);
  await button(deploy,'准备传输新表数据').waitFor();
  await deploy.getByText(/含循环外键的新表将整组选择/).waitFor();
  await capture(deploy,'created');
  checkFile(target,'empty');
}

async function preview(deploy) {
  await button(deploy,'准备传输新表数据').click();
  const batch=dialog('新表数据传输');
  const a=field(batch,'传输目标表 staff_copy'),b=field(batch,'传输目标表 teams_copy');
  const atomic=field(batch,'整批事务');
  assert.ok(await a.isChecked()&&await b.isChecked()&&await atomic.isDisabled()&&await atomic.isChecked());
  await batch.getByText(/来源为空的表仍会核对/).waitFor();
  await b.uncheck();
  assert.ok(!await a.isChecked()&&await button(batch,'预检批次').isDisabled());
  await a.check();
  assert.ok(await b.isChecked()&&await atomic.isChecked());
  await button(batch,'预检批次').click();
  await batch.getByText(emptyStaff?'执行顺序 · 共 1 段':'执行顺序 · 共 3 段',{exact:true}).waitFor();
  await batch.getByText(emptyStaff?'teams_copy（1 行）':'teams_copy（1 行） → staff_copy（1 行） → teams_copy（1 行）',{exact:true}).waitFor();
  if(emptyStaff){
    await batch.getByText('来源为空，仅核对结构和依赖',{exact:true}).waitFor();
    assert.equal(await field(batch,'第 1 张表预览记录').count(),0);
  }
  await capture(batch,'transfer');
  await field(batch,'确认第 1 张目标表名').fill('staff_copy');
  await field(batch,'确认第 2 张目标表名').fill('teams_copy');
  const submit=button(batch,'确认整批提交 2 张表');
  assert.ok(await submit.isDisabled());
  await field(batch,'确认整批提交').check();
  assert.ok(await submit.isEnabled());
  return batch;
}

async function apply(batch) {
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
  await batch.getByText(emptyStaff?/整批已提交.*写入 1 行/:/整批已提交.*写入 3 行/).waitFor();
  const progress=await page.evaluate(()=>window.endAtomicCapture());
  assert.deepEqual(progress,emptyStaff?[[1,1],'commit']:[[1,1],[0,1],[1,2],'commit']);
  await capture(batch,'success');
  await button(batch,'返回部署结果').click();
  await dialog('部署结构').getByText(/已发起数据传输/).waitFor();
  assert.equal(await button(dialog('部署结构'),'准备传输新表数据').count(),0);
}

try {
  assert.equal(dirname(profile),root);
  assert.equal(await realpath(profile),profile);
  await mkdir(dirname(evidence),{recursive:true});
  await mkdir(evidence);
  seed();
  const incoming=await readFile(source),original=await readFile(target);
  assert.ok(original.length);
  checkFile(source,'complete');
  checkFile(target,'blank');
  await launch();
  const ids=await install();
  await connect(ids);
  const deploy=await review(ids[1]);
  assert.deepEqual(await readFile(source),incoming);
  assert.deepEqual(await readFile(target),original);
  console.log('PASS linked selection, exact renamed foreign keys, index and unchanged files before approval');
  await create(deploy);
  const structure=await readFile(target);
  const batch=await preview(deploy);
  assert.deepEqual(await readFile(source),incoming);
  assert.deepEqual(await readFile(target),structure);
  console.log('PASS independent readback of both empty tables, both FKs, fresh atomic preview and no data write');
  await apply(batch);
  await close();
  assert.deepEqual(await readFile(source),incoming);
  checkFile(target,'complete');
  checkOmittedTime();
  console.log('PASS original timestamps preserved, omitted time generated on insert and test insert rolled back');
  checkFile(target,'complete');
  assert.deepEqual(errors,[]);
  console.log('PASS',emptyStaff?'explicit zero and one write':'three interleaved segments',
    'with a single commit, all rows and foreign key actions checked after close');
} finally {
  try {await desktop?.close();}
  finally {
    assert.equal(await realpath(profile),profile);
    assert.equal(dirname(profile),root);
    assert.match(basename(profile),/^ConnBase-cycle-create-[a-zA-Z0-9]+$/);
    await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
  }
}
