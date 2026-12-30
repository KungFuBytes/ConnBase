// node scripts/verify-conversion-comparison-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp> [screenshot-directory]
// Exercise the packaged full comparison dialog. Only local connection setup and teardown use the app API.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import {strFromU8,unzipSync} from 'fflate';
import {readSheet} from 'read-excel-file/universal-single-thread';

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

const root=await realpath(tmpdir());
const profile=await mkdtemp(join(root,'ConnBase-conversion-comparison-ui-'));
assert.equal(dirname(profile),root);
assert.equal(await realpath(profile),profile);
const errors=[];
let desktop,page,connected;
const left=[
  [1,18,'保留前导零'],[2,18,'同值报价'],[3,null,'暂无报价'],[4,23,'本次调价'],[5,null,'取消报价'],
];
const right=left.map(([id,,note],i)=>[id,['0018','18',null,'17','9'][i],note]);
const pairs=[
  {left:'id',right:'id'},
  {left:'price',right:'amount',conversion:{engine:'sqlite',from:'INTEGER',to:'TEXT',kind:'integerToText'}},
  {left:'note',right:'note'},
];
const key=id=>JSON.stringify({id});
const privateData=/[a-z]:[\\/]|\\\\|password|密码|ConnBase-conversion-comparison-ui-/i;
const label='price → amount（INTEGER → TEXT）';
const expected=structuredClone(right);
expected[3][1]='23';
expected[4][1]=null;

async function checkJson(path) {
  const raw=await readFile(path,'utf8');
  assert.doesNotMatch(raw,privateData);
  const {scope,differences}=JSON.parse(raw);
  assert.deepEqual(scope.mapping,{kind:'pairs',key:'primary',pairs});
  assert.deepEqual(scope.match,{kind:'primary'});
  assert.deepEqual(scope.keys,['id']);
  assert.deepEqual(scope.fields,['price','note']);
  assert.deepEqual(scope.ignored,[]);
  assert.deepEqual(scope.counts,{left:0,right:0,changed:3,same:2});
  assert.equal(scope.matched,3);
  const record=([id,price,note])=>({id,price,note});
  assert.deepEqual(differences.sort((a,b)=>a.key.id-b.key.id),[1,4,5].map(id=>({
    status:'changed',key:{id},different:['price'],left:record(left[id-1]),right:record(right[id-1]),
  })));
}

async function checkWorkbook(path) {
  const bytes=await readFile(path);
  const archive=unzipSync(bytes);
  assert.match(strFromU8(archive['xl/workbook.xml']),/name="差异报告"[\s\S]+name="对比范围"/);
  for(const i of [1,2])assert.doesNotMatch(strFromU8(archive['xl/worksheets/sheet'+i+'.xml']),/<f[\s>]/);
  const [headers,...rows]=await readSheet(bytes,'差异报告');
  const scopeRows=await readSheet(bytes,'对比范围');
  assert.doesNotMatch(JSON.stringify([headers,rows,scopeRows]),privateData);
  assert.deepEqual(headers,['状态','匹配键','字段名','左值','左类型','右值','右类型','左库表','右库表','右方字段名']);
  const tables=['"pricing.sqlite".price_source','"pricing.sqlite".price_target'];
  assert.deepEqual(rows.sort(),[
    ['值不同',key(1),'price','18','数字','0018','文本',...tables,'amount'],
    ['值不同',key(4),'price','23','数字','17','文本',...tables,'amount'],
    ['值不同',key(5),'price','NULL','数据库 NULL','9','文本',...tables,'amount'],
  ].sort());
  const scope=new Map(scopeRows);
  assert.equal(scope.get('匹配方式'),'主键');
  assert.equal(scope.get('匹配字段'),'["id"]');
  assert.equal(scope.get('右方匹配字段'),'["id"]');
  assert.deepEqual(JSON.parse(scope.get('字段映射')),pairs);
  assert.match(scope.get('类型转换'),/两侧原值/);
  assert.equal(scope.get('转换列'),'price (INTEGER) → amount (TEXT)');
  assert.equal(scope.get('命中记录数'),'3');
  assert.equal(scope.get('全表 · 相同'),'2');
}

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
    if(!driver?.enabled || !['sql.stream-rows','sql.committed-stream','sql.bound-query','sql.schema-session','sql.verified-merge']
      .every(name=>driver.connector.profile.capabilities.includes(name))) throw Error('Missing SQLite comparison capabilities');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS isolated packaged Windows app and verified SQLite',receipt.version);

  const file=join(profile,'pricing.sqlite');
  await writeFile(file,'',{flag:'wx'});
  const db=new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE price_source(id INTEGER PRIMARY KEY,price INTEGER,note TEXT);'+
      'CREATE TABLE price_target(id INTEGER PRIMARY KEY,amount TEXT,note TEXT);'+
      'CREATE TABLE stock_source(id INTEGER PRIMARY KEY,note TEXT);'+
      'CREATE TABLE stock_target(code TEXT NOT NULL PRIMARY KEY,note TEXT);'+
      "INSERT INTO stock_source VALUES (7,'调价批次'),(8,'新增批次'),(10,'不变');"+
      "INSERT INTO stock_target VALUES ('7','原批次'),('9','保留'),('10','不变');");
    const source=db.prepare('INSERT INTO price_source VALUES (?,?,?)');
    const target=db.prepare('INSERT INTO price_target VALUES (?,?,?)');
    for(const row of left) source.run(...row);
    for(const row of right) target.run(...row);
  } finally {db.close();}
  const initial=await readFile(file);
  function readback(target) {
    const stored=new DatabaseSync(file,{readOnly:true});
    try {
      const rows=sql=>stored.prepare(sql).all().map(Object.values);
      assert.deepEqual(rows('SELECT id,price,note,typeof(price) FROM price_source ORDER BY id'),
        left.map(row=>[...row,row[1]===null?'null':'integer']));
      assert.deepEqual(rows('SELECT id,amount,note,typeof(amount) FROM price_target ORDER BY id'),
        target.map(row=>[...row,row[1]===null?'null':'text']));
      assert.equal(stored.prepare('PRAGMA quick_check(1)').get().quick_check,'ok');
    } finally {stored.close();}
  }
  readback(right);
  const id=await page.evaluate(async filePath=>{
    const {connections}=window.nexusApi;
    const now=new Date().toISOString();
    const cfg=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name:'价格类型对比',filePath,
      connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly:false,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    if(cfg.filePath!==filePath || cfg.type!=='sqlite') throw Error('Unexpected fixture target');
    if((await connections.connect(cfg.id)).status!=='connected') throw Error('Fixture login failed');
    return cfg.id;
  },file);
  connected=id;
  await page.reload();
  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  const choose=page.getByRole('dialog',{name:'对比表数据',exact:true});
  const dialog=page.getByRole('dialog',{name:'大表全量对比',exact:true});
  const field=name=>dialog.getByLabel(name,{exact:true});
  const click=name=>button(dialog,name).click();
  async function screenshot(name) {
    if(!evidence)return;
    assert.doesNotMatch(await dialog.innerText(),privateData);
    assert.equal(await dialog.locator('input[type=password]').count(),0);
    await mkdir(evidence,{recursive:true});
    const png=await dialog.screenshot({animations:'disabled',scale:'css'});
    await writeFile(join(evidence,name+'.png'),png,{flag:'wx'});
  }
  async function open(reverse) {
    const source=reverse?'price_target':'price_source';
    const target=reverse?'price_source':'price_target';
    await page.getByLabel('搜索数据源',{exact:true}).fill(source);
    await page.getByRole('button',{name:new RegExp('^打开 .*'+source+'$')}).click();
    await page.getByRole('cell',{name:'同值报价',exact:true}).waitFor();
    await button(page,'对比表数据').click();
    assert.equal(await choose.getByLabel('右方连接',{exact:true}).inputValue(),id);
    assert.equal(await choose.getByLabel('数据库',{exact:true}).inputValue(),basename(file));
    await choose.getByLabel('右方表',{exact:true}).selectOption(target);
    await button(choose,'大表全量对比').click();
    await click('字段映射');
    await field('映射匹配方式').selectOption('primary');
    const allowed=field('允许类型转换');
    assert.equal(await allowed.isChecked(),false);
    assert.equal(await field('右方列 id').inputValue(),'id');
    assert.equal(await field('右方列 note').inputValue(),'note');
    const column=field('右方列 '+(reverse?'amount':'price'));
    const dest=reverse?'price':'amount';
    assert.equal(await column.locator('option[value="'+dest+'"]').count(),0);
    assert.ok(await button(dialog,'应用映射').isDisabled());
    await allowed.check();
    assert.equal(await column.inputValue(),'');
    assert.match(await column.locator('option[value="'+dest+'"]').innerText(),/转换/);
    await column.selectOption(dest);
    await dialog.getByText('类型变化 · '+(reverse?'TEXT → INTEGER':'INTEGER → TEXT'),{exact:true}).waitFor();
    const acknowledge=field('已核对类型变化');
    assert.ok(!await acknowledge.isChecked() && await button(dialog,'应用映射').isDisabled());
    await acknowledge.check();
    if(!reverse) {
      // Revoking opt-in removes both the selected conversion and its approval.
      await allowed.uncheck();
      assert.equal(await acknowledge.count(),0);
      assert.ok(await button(dialog,'应用映射').isDisabled());
      await allowed.check();
      assert.equal(await column.inputValue(),'');
      await column.selectOption(dest);
      assert.ok(!await acknowledge.isChecked() && await button(dialog,'应用映射').isDisabled());
      await acknowledge.check();
      await screenshot('mapping');
    }
    await click('应用映射');
    await click('开始全表对比');
  }

  await open(true);
  const blocked=dialog.getByRole('alert').filter({hasText:/前导零/});
  await blocked.waitFor();
  assert.match(await blocked.innerText(),/转换/);
  assert.doesNotMatch(await blocked.innerText(),/0018/);
  assert.equal(await dialog.locator('[aria-label="全表对比统计"]').count(),0);
  assert.equal(await button(dialog,'预览同步').count(),0);
  await screenshot('blocked');
  await click('返回表格');
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(await readFile(file),initial);
  console.log('PASS TEXT to INTEGER blocked before results, leading-zero value not echoed and no file changes');

  await open(false);
  await dialog.getByText('匹配 3 条',{exact:true}).waitFor();
  const counts=await dialog.locator('[aria-label="全表对比统计"] > span').allTextContents();
  assert.deepEqual(counts.sort(),['仅左方 0','仅右方 0','值不同 3','相同 2'].sort());
  const pick=id=>field('同步 '+key(id));
  assert.equal(await pick(2).count(),0);
  assert.equal(await pick(3).count(),0);
  for(const id of [1,4,5]) {
    const row=dialog.getByRole('row').filter({has:page.getByRole('cell',{name:key(id),exact:true})});
    assert.deepEqual(await row.locator('pre').allTextContents(),
      [left[id-1][1],right[id-1][1]].map(value=>label+' = '+JSON.stringify(value)));
  }
  await pick(4).check();
  await pick(5).check();
  assert.equal(await pick(1).isChecked(),false);
  await field('更新字段 note').uncheck();
  for(const [format,title,check] of [['json','JSON',checkJson],['xlsx','Excel',checkWorkbook]]) {
    const path=join(profile,'conversion-prices.'+format);
    await desktop.evaluate(({dialog},{path,format,title})=>{
      const save=dialog.showSaveDialog;
      dialog.showSaveDialog=async (_owner,options)=>{
        dialog.showSaveDialog=save;
        if(!options.title.endsWith('差异 '+title) || !options.defaultPath.endsWith('.'+format)) throw Error('Unexpected picker');
        return {canceled:false,filePath:path};
      };
    },{path,format,title});
    await field('差异导出格式').selectOption(format);
    await click('导出匹配差异 '+title+' (3)');
    await dialog.getByText('已导出 3 条差异。',{exact:true}).waitFor();
    await check(path);
  }
  assert.ok(await pick(4).isChecked() && await pick(5).isChecked() && !await pick(1).isChecked());
  assert.equal(await field('更新字段 note').isChecked(),false);
  console.log('PASS INTEGER to TEXT compares typed values, JSON and Excel preserve source values and mapping');

  await click('预览同步');
  await dialog.getByRole('heading',{name:'核对同步 · 新增 0 · 更新 2'}).waitFor();
  assert.match(await dialog.innerText(),/右方目标 · .*price_target/);
  const review=dialog.getByRole('table',{name:'同步写入值'});
  assert.deepEqual(await review.locator('thead th').allTextContents(),
    ['左方列 → 右方写入列','右方原值','左方原值','拟写值']);
  const records=field('核对同步记录');
  assert.equal(await records.locator('option').count(),2);
  const confirm=button(dialog,'确认同步 2 行');
  for(const [id,values] of [[4,['"17"','23','"23"']],[5,['"9"','NULL','NULL']]]) {
    await records.selectOption(String(id-4));
    await dialog.getByText('完整主键 '+key(id),{exact:true}).waitFor();
    assert.deepEqual(await review.locator('tbody td').allTextContents(),[label,...values]);
    assert.ok(await confirm.isDisabled());
    if(id===4)await screenshot('review');
  }
  assert.deepEqual(await readFile(file),initial);
  console.log('PASS checked both source values, old target values and typed write previews before approval');
  await field('已核对右方目标、主键和写入值').check();
  await confirm.click();
  const done=dialog.getByText(/已同步 2 行 · 新增 0 · 更新 2/);
  await done.or(choose.getByText('连接或表已变化，请重新选表对比。')).waitFor();
  assert.ok(await done.isVisible(),'Refreshing the catalog must not discard the sync result');
  await screenshot('success');
  readback(expected);
  await click('返回表格');
  await dialog.waitFor({state:'hidden'});
  // Change only the key representation. One matching row changes, one is inserted
  // and one remains right-only. Inspect actual stored SQLite types independently.
  await page.getByLabel('搜索数据源',{exact:true}).fill('stock_source');
  await page.getByRole('button',{name:/^打开 .*stock_source$/}).click();
  await page.getByRole('cell',{name:'调价批次',exact:true}).waitFor();
  await button(page,'对比表数据').click();
  await choose.getByLabel('右方表',{exact:true}).selectOption('stock_target');
  await button(choose,'大表全量对比').click();
  await click('字段映射');
  assert.equal(await field('右方列 id').count(),0);
  await field('允许类型转换').check();
  await field('右方列 id').selectOption('code');
  assert.ok(await button(dialog,'应用映射').isDisabled());
  await field('已核对类型变化').check();
  await click('应用映射');
  await click('开始全表对比');
  await dialog.getByText('匹配 3 条',{exact:true}).waitFor();
  assert.deepEqual((await dialog.locator('[aria-label="全表对比统计"] > span').allTextContents()).sort(),
    ['仅左方 1','仅右方 1','值不同 1','相同 1'].sort());
  const stockRow=dialog.getByRole('row').filter({has:page.getByRole('cell',{name:key(7),exact:true})});
  assert.deepEqual(await stockRow.locator('pre').allTextContents(),[
    'id → code（INTEGER → TEXT） = 7\nnote → note = "调价批次"',
    'id → code（INTEGER → TEXT） = "7"\nnote → note = "原批次"',
  ]);
  await pick(7).check();
  await pick(8).check();
  await screenshot('key-differences');
  await click('预览同步');
  await dialog.getByRole('heading',{name:'核对同步 · 新增 1 · 更新 1'}).waitFor();
  await dialog.getByText('右方主键原值 {"code":"7"}',{exact:true}).waitFor();
  assert.deepEqual(await review.locator('tbody td').allTextContents(),['note → note','"原批次"','"调价批次"']);
  await records.selectOption('1');
  await dialog.getByText('完整主键 '+key(8),{exact:true}).waitFor();
  const inserted=await review.locator('tbody tr').first().locator('td').allTextContents();
  assert.equal(inserted[0],'id → code（INTEGER → TEXT）');
  assert.deepEqual(inserted.slice(-2),['8','"8"']);
  await screenshot('key-insert');
  assert.ok(await confirm.isDisabled());
  await field('已核对右方目标、主键和写入值').check();
  await confirm.click();
  await dialog.getByText(/已同步 2 行 · 新增 1 · 更新 1/).waitFor();
  await click('返回表格');
  await dialog.waitFor({state:'hidden'});
  await page.evaluate(id=>window.nexusApi.connections.disconnect(id),id);
  connected=undefined;
  const stock=new DatabaseSync(file,{readOnly:true});
  try {
    assert.deepEqual(stock.prepare('SELECT code,typeof(code),note FROM stock_target ORDER BY code').all().map(Object.values),[
      ['10','text','不变'],['7','text','调价批次'],['8','text','新增批次'],['9','text','保留'],
    ]);
    assert.deepEqual(stock.prepare('SELECT id,typeof(id),note FROM stock_source ORDER BY id').all().map(Object.values),[
      [7,'integer','调价批次'],[8,'integer','新增批次'],[10,'integer','不变'],
    ]);
  } finally {stock.close();}
  console.log('PASS explicit integer/text key conversion, original keys, insert preview and exact typed readback');
  readback(expected);
  assert.deepEqual(errors,[]);
  console.log('PASS committed text 23 and SQL NULL, preserved 0018, other unselected cells and all source rows');
} finally {
  if(connected) await page.evaluate(id=>window.nexusApi.connections.disconnect(id),connected).catch(()=>{});
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),root);
  assert.match(basename(profile),/^ConnBase-conversion-comparison-ui-[a-zA-Z0-9]+$/);
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
