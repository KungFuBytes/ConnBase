// node scripts/verify-merge-ui.mjs <win-unpacked/ConnBase.exe> <sqlite.cbp>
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
const profile=await mkdtemp(join(temporaryRoot,'ConnBase-merge-'));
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
  // requests and every transfer step go through the packaged application's own code.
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
    if (!driver?.enabled || !driver.connector.profile.capabilities.includes('sql.verified-merge'))
      throw Error('SQLite merge capability unavailable');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS SQLite',receipt.version,'verified signature, package digest and merge capability');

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
    const source=await create('传输源',paths.source,[
      'CREATE TABLE merge_source (id INTEGER PRIMARY KEY, label TEXT)',
      "INSERT INTO merge_source VALUES(1,'revised'),(2,NULL),(3,'new')",
    ]);
    const target=await create('传输目标',paths.target,[
      "CREATE TABLE merge_target (k INTEGER PRIMARY KEY, name TEXT, note TEXT NOT NULL DEFAULT 'default-note')",
      "INSERT INTO merge_target VALUES(1,'old','keep-1'),(2,NULL,'keep-2'),(4,'unrelated','keep-4')",
    ]);
    return {source,target};
  },{source:join(profile,'source.sqlite'),target:join(profile,'target.sqlite')});
  assert.notEqual(source.id,target.id);
  await page.reload();
  const field=name=>page.getByLabel(name,{exact:true});
  const button=name=>page.getByRole('button',{name,exact:true});
  await field('搜索数据源').fill('merge_source');
  await page.getByRole('button',{name:/^打开 .*merge_source/}).click();
  await page.getByRole('cell',{name:'revised',exact:true}).waitFor();
  await button('跨库传输').click();
  const dialog=page.getByRole('dialog',{name:'跨库传输'});
  await field('目标连接').selectOption(target.id);
  await field('目标库').selectOption(target.database);
  await field('目标表').selectOption('merge_target');
  assert.equal(await field('写入策略').inputValue(),'append');
  await field('写入策略').selectOption({label:'新增或更新'});
  await field('id 的目标字段').selectOption('k');
  await field('label 的目标字段').selectOption('name');
  await button('预览传输').click();
  await dialog.getByText(/源数据 3 行 · 新增 1 · 更新 1 · 跳过 0 · 相同 1/).waitFor();
  await dialog.getByText('目标已有主键 · 将更新',{exact:true}).waitFor();
  await dialog.getByText('"old"',{exact:true}).waitFor();
  await dialog.getByText('"revised"',{exact:true}).waitFor();
  await field('预览记录').selectOption('1');
  await dialog.getByText('目标已有主键 · 相同，不写入',{exact:true}).waitFor();
  await field('预览记录').selectOption('2');
  await dialog.getByText('目标无此主键 · 将新增',{exact:true}).waitFor();
  await dialog.getByText('"new"',{exact:true}).waitFor();
  const confirm=button('确认写入 2 行');
  assert.ok(await confirm.isDisabled());

  const readTarget=reconnect=>page.evaluate(async ({target,reconnect})=>{
    const {connections,sql}=window.nexusApi;
    if (reconnect) {
      await connections.disconnect(target.id);
      if ((await connections.connect(target.id)).status!=='connected') throw Error('Reconnection failed');
    }
    const response=await sql.executeQuery(target.id,'SELECT k,name,note FROM merge_target ORDER BY k',target.database);
    if (response.hasError) throw Error('Readback failed');
    return response.results[0].rows;
  },{target,reconnect});
  const original=[{k:1,name:'old',note:'keep-1'},{k:2,name:null,note:'keep-2'},{k:4,name:'unrelated',note:'keep-4'}];
  assert.deepEqual(await readTarget(false),original);
  console.log('PASS real UI upsert preview, 1 insert, 1 update, 1 unchanged, no pre-confirmation writes');
  await field('确认向目标表写入').check();
  await confirm.click();
  await dialog.getByText(/已写入 2 行至/).waitFor();
  await button('导出校验记录').waitFor();
  await button('返回表格').click();
  const expected=[{...original[0],name:'revised'},original[1],{k:3,name:'new',note:'default-note'},original[2]];
  assert.deepEqual(await readTarget(true),expected);
  assert.deepEqual(errors,[]);
  console.log('PASS real UI commit and SQLite reconnect, 4 rows verified including preserved unmapped column and target-only row');
} finally {
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),temporaryRoot);
  assert.ok(/^ConnBase-merge-[a-zA-Z0-9]+$/.test(basename(profile)));
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
