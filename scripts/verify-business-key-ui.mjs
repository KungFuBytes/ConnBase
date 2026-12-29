// node scripts/verify-business-key-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp>
// Exercise the packaged import dialog. Only fixture setup and a competing change use the app API.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {products,verifyProducts,verifyReport} from './verify-business-key.mjs';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import {readSheet} from 'read-excel-file/universal-single-thread';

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
const profile=await mkdtemp(join(root,'ConnBase-business-key-ui-'));
assert.equal(dirname(profile),root);
assert.equal(await realpath(profile),profile);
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
    if(!driver?.enabled || !['sql.bound-query','sql.schema-session','sql.verified-merge']
      .every(name=>driver.connector.profile.capabilities.includes(name))) throw Error('Missing SQLite business key capabilities');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS isolated packaged Windows app and verified SQLite',receipt.version);

  const {database,file,report}=await products(profile);
  const id=await page.evaluate(async filePath=>{
    const {connections}=window.nexusApi;
    const now=new Date().toISOString();
    const cfg=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name:'业务键验收',filePath,
      connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly:false,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    if(cfg.filePath!==filePath || cfg.type!=='sqlite') throw Error('Unexpected fixture target');
    if((await connections.connect(cfg.id)).status!=='connected') throw Error('Fixture login failed');
    return cfg.id;
  },database);
  await page.reload();
  await page.getByLabel('搜索数据源',{exact:true}).fill('products');
  await page.getByRole('button',{name:/^打开 .*products$/}).click();
  const first=page.getByRole('row').filter({has:page.getByRole('cell',{name:'200000-A',exact:true})});
  await first.getByRole('cell',{name:'10',exact:true}).waitFor();
  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  await button(page,'导入').click();
  const dialog=page.getByRole('dialog',{name:'导入数据 · products',exact:true});
  await dialog.getByLabel('源文件格式').selectOption('xlsx');
  assert.equal(await dialog.getByLabel('导入方式').inputValue(),'update');
  assert.ok(await dialog.getByLabel('导入方式').isDisabled());
  await desktop.evaluate(({dialog},path)=>{
    const open=dialog.showOpenDialog;
    dialog.showOpenDialog=async (_owner,options)=>{
      dialog.showOpenDialog=open;
      if(options.title!=='选择要导入的 XLSX 文件') throw Error('Unexpected picker');
      return {canceled:false,filePaths:[path]};
    };
  },file);
  await button(dialog,'选择文件并预览').click();
  await dialog.getByText('50 条记录',{exact:true}).waitFor();
  const field=name=>dialog.getByLabel(name,{exact:true});
  const match=field('匹配键');
  assert.equal(await match.inputValue(),'primary');
  await field('商品编码 的目标字段').selectOption({label:'sku TEXT'});
  await field('调价 的目标字段').selectOption({label:'price INTEGER'});
  await field('调价 的转换方式').selectOption('integer');
  await field('备注 的目标字段').selectOption({label:'note TEXT'});
  const compare=button(dialog,'核对差异');
  assert.ok(await compare.isDisabled());
  const index='唯一索引 · ux_products_sku';
  await match.selectOption({label:index});
  await dialog.getByText('匹配列 · sku',{exact:true}).waitFor();
  assert.ok(await compare.isEnabled());
  await compare.click();
  const review=page.getByRole('dialog',{name:'核对已有记录 · products',exact:true});
  await review.getByText(index,{exact:true}).waitFor();
  for(const text of ['共 50 条','有差异 30','无变化 10','未匹配 5','重复匹配键 4','缺少匹配键 1']) {
    await review.getByText(text,{exact:true}).waitFor();
  }
  await review.getByRole('cell',{name:'sku="000001-A"',exact:true}).waitFor();
  assert.equal(await review.getByRole('checkbox',{name:/^商品调价 · 第 \d+ 行 price$/}).count(),30);
  assert.ok(await button(review,'确认更新 0 条').isDisabled());
  await review.getByLabel('勾选所有 price',{exact:true}).check();
  assert.ok(!await review.getByLabel('勾选所有 note',{exact:true}).isChecked());
  assert.ok(await button(review,'确认更新 30 条').isEnabled());
  await desktop.evaluate(({dialog},path)=>{
    const save=dialog.showSaveDialog;
    dialog.showSaveDialog=async (_owner,options)=>{
      dialog.showSaveDialog=save;
      if(!options.title.endsWith('为 XLSX')) throw Error('Unexpected export picker');
      return {canceled:false,filePath:path};
    };
  },report);
  await button(review,'导出差异报告').click();
  await page.getByText('已导出差异报告',{exact:true}).waitFor();
  await verifyReport(report);
  const [header,...details]=await readSheet(await readFile(report),'差异报告');
  assert.equal(header[8],'源工作表');
  assert.ok(details.every(row=>row[8]==='商品调价'));
  assert.deepEqual([...new Set(details.map(row=>row[0]))],Array.from({length:50},(_,i)=>String(i+2)));
  verifyProducts(database,'initial');
  console.log('PASS 50 XLSX rows vs 200000 products by SKU, 30+10+5+4+1 and the price-only XLSX report');

  // Simulate a competing update via the same isolated session. Never modify the
  // SQLite file behind the connector: it must detect and reject external changes.
  await page.evaluate(async ({id,name})=>{
    const result=await window.nexusApi.sql.executeQuery(id,"UPDATE products SET price=11 WHERE sku='000001-A'",name);
    if(result.hasError || result.results.length!==1) throw Error('Could not create a price conflict');
  },{id,name:basename(database)});
  await button(review,'复核已选').click();
  await review.getByText('冲突 1',{exact:true}).waitFor();
  await review.getByText('有差异 29',{exact:true}).waitFor();
  const conflict=review.getByRole('row').filter({hasText:'sku="000001-A"'});
  await conflict.getByRole('cell',{name:'冲突',exact:true}).waitFor();
  assert.equal(await conflict.getByRole('checkbox').count(),0);
  verifyProducts(database,'conflict');
  const confirm=button(review,'确认更新 29 条');
  assert.ok(await confirm.isEnabled());
  await confirm.click();
  await page.getByText('已更新 29 条记录',{exact:true}).waitFor();
  await review.waitFor({state:'hidden'});
  await first.getByRole('cell',{name:'102',exact:true}).waitFor();
  await first.getByRole('cell',{name:'原备注',exact:true}).waitFor();
  await page.evaluate(id=>window.nexusApi.connections.disconnect(id),id);
  verifyProducts(database,'updated');
  assert.deepEqual(errors,[]);
  console.log('PASS excluded the conflict, confirmed only 29 prices, checked the grid and all 200000 persisted rows');
} finally {
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),root);
  assert.match(basename(profile),/^ConnBase-business-key-ui-[a-zA-Z0-9]+$/);
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
