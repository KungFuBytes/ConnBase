// node scripts/verify-csv-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp>
// Exercise the packaged import dialog. Only setup and progress observation use the app API.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm,stat} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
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
const profile=await mkdtemp(join(root,'ConnBase-csv-ui-'));
assert.equal(dirname(profile),root);
assert.equal(await realpath(profile),profile);
const database='import.sqlite';
const file=join(profile,database);
const errors=[];
let desktop,page;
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
    if(!driver?.enabled || !driver.connector.profile.capabilities.includes('sql.verified-append')) throw Error('Missing SQLite verified append capability');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS isolated packaged Windows app and verified SQLite',receipt.version);

  const valid=join(profile,'普通中文记录.csv');
  const duplicate=join(profile,'末行冲突.csv');
  const entry=n=>({
    tenant:n<=130?1:2, sku:(n-1)%130+1,
    label:n===2?'中文,"双引号"\r\n第二行':'追加记录 '+n, marker:'数据库默认',
  });
  const sentinel={tenant:0,sku:0,label:'保留原值',marker:'原记录'};
  // After the first five sample records, only the skipped field is large. Each record
  // stays below 256 KiB while the complete input exceeds the ordinary 32 MiB limit.
  function* records(conflict) {
    yield '\uFEFFregion,item,description,ignored\r\n';
    const padding='x'.repeat(132*1024);
    for(let n=1;n<=260;n++){
      const {tenant,sku,label}=conflict && n===260?sentinel:entry(n);
      const ignored=!conflict && n>5 ? padding : '跳过';
      yield tenant+','+sku+',"'+label.replaceAll('"','""')+'",'+ignored+'\r\n';
    }
  }
  for (const path of [valid,duplicate]) {
    await pipeline(records(path===duplicate),createWriteStream(path,{flags:'wx'}));
  }
  const inputBytes=(await stat(valid)).size;
  assert.ok(inputBytes>32*1024**2);
  const id=await page.evaluate(async filePath=>{
    const {connections,sql}=window.nexusApi;
    const now=new Date().toISOString();
    const cfg=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name:'CSV 验收',filePath,
      connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly:false,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    if(cfg.filePath!==filePath || cfg.type!=='sqlite') throw Error('Unexpected fixture target');
    if((await connections.connect(cfg.id)).status!=='connected') throw Error('Fixture login failed');
    const result=await sql.executeQuery(cfg.id,
      "CREATE TABLE csv_items(tenant INTEGER NOT NULL, sku INTEGER NOT NULL, label TEXT NOT NULL,"+
      " marker TEXT DEFAULT '数据库默认', PRIMARY KEY(tenant,sku));"+
      " INSERT INTO csv_items VALUES(0,0,'保留原值','原记录')",'main');
    if(result.hasError || result.results.length!==2) throw Error('Could not prepare the temporary table');
    return cfg.id;
  },file);
  const read=()=>{
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      return db.prepare('SELECT * FROM csv_items ORDER BY tenant,sku').all().map(row=>({...row}));
    } finally {db.close();}
  };
  assert.deepEqual(read(),[sentinel]);
  const original=await readFile(file);
  await page.reload();
  await page.getByLabel('搜索数据源',{exact:true}).fill('csv_items');
  await page.getByRole('button',{name:/^打开 .*csv_items/}).click();
  await page.getByRole('cell',{name:'保留原值',exact:true}).waitFor();
  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  await button(page,'导入').click();
  const dialog=page.getByRole('dialog',{name:'导入数据 · csv_items',exact:true});
  await dialog.waitFor();
  const action=name=>button(dialog,name);
  const field=name=>dialog.getByLabel(name,{exact:true});
  const mode=dialog.getByLabel('导入方式');
  assert.equal(await dialog.getByLabel('源文件格式').inputValue(),'csv');
  await mode.selectOption({label:'大文件严格追加'});
  await dialog.getByText(/文件最多 1 GiB/).waitFor();
  console.log('PASS opened the existing SQLite table and selected strict CSV append');
  await page.evaluate(()=>{
    const log=[];
    const off=window.nexusApi.io.onProgress(({phase,rows})=>log.push({phase,rows}));
    window.csvCheck={log,off};
  });
  const progress=()=>page.evaluate(()=>window.csvCheck.log.splice(0));
  const selectFile=async path=>{
    await desktop.evaluate(({dialog},path)=>{
      const open=dialog.showOpenDialog;
      dialog.showOpenDialog=async (_owner,options)=>{
        dialog.showOpenDialog=open;
        if(options.title!=='选择大文件 CSV') throw Error('Unexpected picker');
        return {canceled:false,filePaths:[path]};
      };
    },path);
    await action('选择文件并预览').click();
  };
  const preview=async path=>{
    await selectFile(path);
    await dialog.getByText('大文件严格追加 · 260 条记录',{exact:true}).waitFor();
    await dialog.getByText(basename(path),{exact:true}).waitFor();
    assert.equal((await dialog.innerText()).includes(profile),false);
    const sample=field('切换预览记录');
    assert.equal(await sample.locator('option').count(),5);
    await sample.selectOption('1');
    await dialog.getByRole('cell',{name:JSON.stringify(entry(2).label),exact:true}).waitFor();
    const confirm=action('确认校验并追加');
    assert.ok(await confirm.isDisabled());
    await field('item 的目标字段').selectOption({label:'sku INTEGER · 主键'});
    await field('item 的转换方式').selectOption('integer');
    await field('description 的目标字段').selectOption({label:'label TEXT'});
    await field('ignored 的目标字段').selectOption('skip');
    await field('region 的目标字段').selectOption('skip');
    await dialog.getByText(/严格追加需要映射完整主键/).waitFor();
    assert.ok(await confirm.isDisabled());
    await field('region 的目标字段').selectOption({label:'tenant INTEGER · 主键'});
    await field('region 的转换方式').selectOption('integer');
    assert.ok(await confirm.isEnabled());
    assert.deepEqual((await progress()).at(-1),{phase:'preview',rows:260});
    assert.deepEqual(await readFile(file),original);
    await confirm.click();
  };

  await selectFile(valid);
  const scanning=dialog.getByRole('status',{name:'导入进度'}).filter({hasText:/^扫描文件 ·/});
  await scanning.or(dialog.getByRole('alert')).waitFor();
  assert.ok(await scanning.isVisible(),'The CSV preview failed before scanning began');
  await action('停止导入').click();
  await action('选择文件并预览').waitFor();
  const stopped=await progress();
  assert.ok(stopped.length>0 && stopped.every(e=>e.phase==='preview') && stopped.at(-1).rows<260);
  assert.equal(await action('确认校验并追加').count(),0);
  assert.deepEqual(await readFile(file),original);
  console.log('PASS stopped the real CSV scan before writes, input bytes',inputBytes);

  await preview(duplicate);
  // The header and an embedded CRLF put data records 257–260 on lines 259–262.
  await dialog.getByRole('alert').filter({hasText:/第 259 至 262 行所在批次未通过写入或回读校验/}).waitFor();
  await action('选择文件并预览').waitFor();
  const failed=await progress();
  assert.ok(failed.some(e=>e.phase==='write' && e.rows===128));
  assert.ok(!failed.some(e=>e.phase==='commit'));
  assert.deepEqual(read(),[sentinel]);
  assert.deepEqual(await readFile(file),original);
  console.log('PASS missing composite key refused and last-row duplicate rolled back both earlier batches');

  await preview(valid);
  await page.getByText('已导入 260 条记录',{exact:true}).waitFor();
  await dialog.waitFor({state:'hidden'});
  await page.getByText('共 261 行',{exact:true}).waitFor();
  await page.getByRole('cell',{name:entry(1).label,exact:true}).waitFor();
  const events=await progress();
  assert.ok(events.some(e=>e.phase==='preview' && e.rows===260));
  assert.ok(events.some(e=>e.phase==='write' && e.rows===260));
  assert.deepEqual(events.filter(e=>e.phase==='commit'),[{phase:'commit',rows:260}]);
  await page.evaluate(async id=>{
    window.csvCheck.off();
    delete window.csvCheck;
    await window.nexusApi.connections.disconnect(id);
  },id);
  assert.deepEqual(read(),[sentinel,...Array.from({length:260},(_,i)=>entry(i+1))]);
  assert.deepEqual(errors,[]);
  console.log('PASS full validation and single commit, refreshed grid and 261 independently checked rows');
} finally {
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),root);
  assert.ok(/^ConnBase-csv-ui-[a-zA-Z0-9]+$/.test(basename(profile)));
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
