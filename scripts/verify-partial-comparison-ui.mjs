// node scripts/verify-partial-comparison-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp>
// Exercise the packaged full comparison dialog. Only local connection setup and teardown use the app API.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import {strFromU8,unzipSync} from 'fflate';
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
const profile=await mkdtemp(join(root,'ConnBase-partial-comparison-ui-'));
assert.equal(dirname(profile),root);
assert.equal(await realpath(profile),profile);
const errors=[];
let desktop,page,connected;
const key=sku=>JSON.stringify({sku});
const pairs=[
  {left:'sku',right:'product_code'},
  {left:'price',right:'amount'},
];
const omitted={left:['note'],right:['description','required_region']};
const privateData=/private-(?:left|right|region)-/i;

async function checkJson(path) {
  const raw=await readFile(path,'utf8');
  assert.doesNotMatch(raw,privateData);
  const {scope,differences}=JSON.parse(raw);
  assert.deepEqual(scope.mapping,{kind:'partial',key:'unique',pairs,omitted});
  assert.deepEqual(scope.keys,['sku']);
  assert.deepEqual(scope.fields,['price']);
  assert.deepEqual(scope.ignored,[]);
  assert.equal(scope.matched,4);
  const values=(sku,price)=>({sku,price});
  assert.deepEqual(differences.sort((a,b)=>a.key.sku.localeCompare(b.key.sku)),[
    {status:'changed',key:{sku:'0001-A'},different:['price'],left:values('0001-A',23),right:values('0001-A',17)},
    {status:'left',key:{sku:'0003-C'},different:[],left:values('0003-C',9)},
    {status:'right',key:{sku:'0004-D'},different:[],right:values('0004-D',19)},
    {status:'changed',key:{sku:'0005-E'},different:['price'],left:values('0005-E',66),right:values('0005-E',32)},
  ]);
}

async function checkWorkbook(path) {
  const bytes=await readFile(path);
  const archive=unzipSync(bytes);
  assert.match(strFromU8(archive['xl/workbook.xml']),/name="差异报告"[\s\S]+name="对比范围"/);
  for(const i of [1,2]) {
    assert.doesNotMatch(strFromU8(archive['xl/worksheets/sheet'+i+'.xml']),/<f[\s>]/);
  }
  for(const [name,content] of Object.entries(archive)) {
    if(name.endsWith('.xml')) assert.doesNotMatch(strFromU8(content),privateData);
  }
  const [headers,...rows]=await readSheet(bytes,'差异报告');
  const scopeRows=await readSheet(bytes,'对比范围');
  assert.doesNotMatch(JSON.stringify([headers,rows,scopeRows]),/\b(?:id|target_id|11|12|13|14|901|902|904|905)\b/);
  assert.deepEqual(headers,['状态','匹配键','字段名','左值','左类型','右值','右类型','左库表','右库表','右方字段名']);
  const tables=['"pricing.sqlite".price_source','"pricing.sqlite".price_target'];
  assert.deepEqual(rows.sort(),[
    ['值不同',key('0001-A'),'price','23','数字','17','数字',...tables,'amount'],
    ['值不同',key('0005-E'),'price','66','数字','32','数字',...tables,'amount'],
    ['仅左方',key('0003-C'),'price','9','数字','—','无此行',...tables,'amount'],
    ['仅右方',key('0004-D'),'price','—','无此行','19','数字',...tables,'amount'],
  ].sort());
  const scope=new Map(scopeRows);
  assert.equal(scope.get('匹配方式'),'业务键');
  assert.equal(scope.get('匹配字段'),'["sku"]');
  assert.equal(scope.get('右方匹配字段'),'["product_code"]');
  assert.deepEqual(JSON.parse(scope.get('字段映射')),pairs);
  assert.deepEqual(JSON.parse(scope.get('左方未映射列')),omitted.left);
  assert.deepEqual(JSON.parse(scope.get('右方未映射列')),omitted.right);
  assert.equal(scope.get('左方唯一索引'),'ux_offered_sku');
  assert.equal(scope.get('右方唯一索引'),'ux_stored_code');
  assert.equal(scope.get('命中记录数'),'4');
  assert.equal(scope.get('忽略列'),'[]');
  assert.equal(scope.get('全表 · 相同'),'1');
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
      .every(name=>driver.connector.profile.capabilities.includes(name))) throw Error('Missing SQLite business key capabilities');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS isolated packaged Windows app and verified SQLite',receipt.version);

  // Different internal PKs and unequal column counts. Even the equal-price
  // row has different private data on the two sides. The region has no default.
  const left=[
    [11,'0001-A',23,'private-left-A'], [12,'0002-B',18,'private-left-B'],
    [13,'0003-C',9,'private-left-C'], [14,'0005-E',66,'private-left-E'],
  ];
  const right=[
    [901,'0001-A',17,'private-right-A','private-region-A'],
    [902,'0002-B',18,'private-right-B','private-region-B'],
    [904,'0004-D',19,'private-right-D','private-region-D'],
    [905,'0005-E',32,'private-right-E','private-region-E'],
  ];
  const file=join(profile,'pricing.sqlite');
  await writeFile(file,'',{flag:'wx'});
  const db=new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE price_source(id INTEGER PRIMARY KEY,sku TEXT NOT NULL,price INTEGER NOT NULL,note TEXT);
      CREATE UNIQUE INDEX ux_offered_sku ON price_source(sku);
      CREATE TABLE price_target(description TEXT,target_id INTEGER PRIMARY KEY,amount INTEGER NOT NULL,
        product_code TEXT NOT NULL,required_region TEXT NOT NULL);
      CREATE UNIQUE INDEX ux_stored_code ON price_target(product_code);`);
    const source=db.prepare('INSERT INTO price_source VALUES (?,?,?,?)');
    const target=db.prepare('INSERT INTO price_target(target_id,product_code,amount,description,required_region) VALUES (?,?,?,?,?)');
    for(const row of left) source.run(...row);
    for(const row of right) target.run(...row);
  } finally {db.close();}
  const initial=await readFile(file);
  function readback(expected) {
    const stored=new DatabaseSync(file,{readOnly:true});
    try {
      const rows=sql=>stored.prepare(sql).all().map(Object.values);
      assert.deepEqual(rows('SELECT id,sku,price,note FROM price_source ORDER BY sku'),left);
      assert.deepEqual(rows('SELECT target_id,product_code,amount,description,required_region FROM price_target ORDER BY product_code'),expected);
      assert.equal(stored.prepare('PRAGMA quick_check(1)').get().quick_check,'ok');
    } finally {stored.close();}
  }
  readback(right);
  const id=await page.evaluate(async filePath=>{
    const {connections}=window.nexusApi;
    const now=new Date().toISOString();
    const cfg=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name:'局部映射对比',filePath,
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
  await page.getByLabel('搜索数据源',{exact:true}).fill('price_source');
  await page.getByRole('button',{name:/^打开 .*price_source$/}).click();
  await page.getByRole('cell',{name:'private-left-A',exact:true}).waitFor();
  await button(page,'对比表数据').click();
  const choose=page.getByRole('dialog',{name:'对比表数据',exact:true});
  assert.equal(await choose.getByLabel('右方连接',{exact:true}).inputValue(),id);
  assert.equal(await choose.getByLabel('数据库',{exact:true}).inputValue(),basename(file));
  await choose.getByLabel('右方表',{exact:true}).selectOption('price_target');
  // A full comparison must remain independent of the quick comparison row limit.
  await choose.getByLabel('每侧行数上限',{exact:true}).fill('1');
  await button(choose,'大表全量对比').click();
  const dialog=page.getByRole('dialog',{name:'大表全量对比',exact:true});
  const field=name=>dialog.getByLabel(name,{exact:true});
  const click=name=>button(dialog,name).click();
  await click('字段映射');
  const mode=field('映射匹配方式');
  // The full business-key mapping cannot cover a 3-to-4 column layout.
  await mode.selectOption('unique');
  assert.ok(await button(dialog,'应用映射').isDisabled());
  await mode.selectOption('partial');
  assert.equal(await field('右方列 id').count(),0);
  for(const pair of pairs) await field('右方列 '+pair.left).selectOption(pair.right);
  await field('右方列 note').selectOption({label:'跳过'});
  const checkOmissions=async()=>{
    const text=await dialog.innerText();
    for(const label of ['左方未映射','右方未映射',...omitted.left,...omitted.right]) {
      assert.ok(text.includes(label),'Missing omission disclosure: '+label);
    }
    assert.doesNotMatch(text,privateData);
  };
  await checkOmissions();
  assert.ok(await button(dialog,'应用映射').isDisabled());
  await field('确认未映射列').check();
  await click('应用映射');
  await click('加载业务键');
  const match=field('全表匹配键');
  await match.selectOption('unique:0');
  const label=await match.locator('option:checked').innerText();
  for(const word of ['sku','ux_offered_sku','ux_stored_code']) assert.ok(label.includes(word));
  await click('开始全表对比');
  await dialog.getByText('匹配 4 条',{exact:true}).waitFor();
  assert.match(await dialog.innerText(),/已核对左方 4 行、右方 4 行 · 业务键 sku/);
  const counts=await dialog.locator('[aria-label="全表对比统计"] > span').allTextContents();
  assert.deepEqual(counts.sort(),['仅左方 1','仅右方 1','值不同 2','相同 1'].sort());
  const pick=sku=>field('同步 '+key(sku));
  const row=sku=>dialog.getByRole('row').filter({has:page.getByRole('cell',{name:key(sku),exact:true})});
  for(const [sku,status] of [['0001-A','值不同'],['0005-E','值不同'],['0003-C','仅左方'],['0004-D','仅右方']]) {
    const line=row(sku);
    assert.equal(await line.count(),1);
    assert.ok((await line.innerText()).includes(status));
    assert.equal(await line.getByRole('checkbox').count(),status==='值不同'?1:0);
  }
  assert.equal(await row('0002-B').count(),0);
  await checkOmissions();
  for(const [query,count] of [['private-',0],['0004-D',1],['',4]]) {
    await field('搜索全表差异').fill(query);
    await click('搜索差异');
    await dialog.getByText('匹配 '+count+' 条',{exact:true}).waitFor();
  }
  await pick('0001-A').check();
  for(const name of ['id','sku','target_id',...omitted.left,...omitted.right]) {
    assert.equal(await field('更新字段 '+name).count(),0);
  }
  await field('更新字段 price').uncheck();
  assert.ok(await button(dialog,'预览同步').isDisabled());
  await field('更新字段 price').check();
  assert.equal(await pick('0005-E').isChecked(),false);

  for(const [format,label,check] of [['json','JSON',checkJson],['xlsx','Excel',checkWorkbook]]) {
    const path=join(profile,'partial-prices.'+format);
    await desktop.evaluate(({dialog},{path,format,label})=>{
      const save=dialog.showSaveDialog;
      dialog.showSaveDialog=async (_owner,options)=>{
        dialog.showSaveDialog=save;
        if(!options.title.endsWith('差异 '+label) || !options.defaultPath.endsWith('.'+format)) throw Error('Unexpected picker');
        return {canceled:false,filePath:path};
      };
    },{path,format,label});
    await field('差异导出格式').selectOption(format);
    await click('导出匹配差异 '+label+' (4)');
    await dialog.getByText('已导出 4 条差异。',{exact:true}).waitFor();
    await check(path);
  }
  assert.ok(await pick('0001-A').isChecked());
  console.log('PASS skipped values excluded from differences, search, JSON and Excel, with both omitted name lists');
  await click('预览同步');
  await dialog.getByRole('heading',{name:'核对同步 · 新增 0 · 更新 1'}).waitFor();
  assert.match(await dialog.innerText(),/右方目标 · .*price_target/);
  await dialog.getByText('完整业务键 '+key('0001-A'),{exact:true}).waitFor();
  const values=()=>dialog.getByRole('table',{name:'同步写入值'}).locator('tbody tr')
    .evaluateAll(rows=>rows.map(row=>[...row.cells].map(cell=>cell.textContent)));
  assert.deepEqual(await values(),[['price → amount','17','23']]);
  await checkOmissions();
  const confirm=button(dialog,'确认同步 1 行');
  assert.ok(await confirm.isDisabled());
  assert.deepEqual(await readFile(file),initial);
  console.log('PASS different SKU index names and internal IDs, all four statuses, price-only read-only preview');
  await field('已核对右方目标、业务键和写入值').check();
  await confirm.click();
  const done=dialog.getByText(/已同步 1 行 · 新增 0 · 更新 1/);
  await done.or(choose.getByText('连接或表已变化，请重新选表对比。')).waitFor();
  assert.ok(await done.isVisible(),'Refreshing the catalog must not discard the sync result');
  const expected=structuredClone(right);
  expected[0][2]=23;
  readback(expected);
  await click('返回表格');
  await dialog.waitFor({state:'hidden'});
  await page.evaluate(id=>window.nexusApi.connections.disconnect(id),id);
  connected=undefined;
  readback(expected);
  assert.deepEqual(errors,[]);
  console.log('PASS one persisted price change, no inserts or deletes, mandatory right-only fields and source rows unchanged');
} finally {
  if(connected) await page.evaluate(id=>window.nexusApi.connections.disconnect(id),connected).catch(()=>{});
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),root);
  assert.match(basename(profile),/^ConnBase-partial-comparison-ui-[a-zA-Z0-9]+$/);
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
