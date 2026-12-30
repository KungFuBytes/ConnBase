// node scripts/verify-replace-table-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp> <new-screens-directory>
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
assert.equal(process.argv.length,5,'Pass ConnBase.exe, sqlite.cbp and a new screenshot directory');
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
const profile=await mkdtemp(join(root,'ConnBase-replace-table-'));
const source=join(profile,'supplier.sqlite'),target=join(profile,'store.sqlite');
const configs=[['本月供应报价',source,true],['门店售价',target,false]];
const errors=[];
let desktop,page;
const button=(box,name)=>box.getByRole('button',{name,exact:true});
const field=(box,name)=>box.getByLabel(name,{exact:true});
const dialog=name=>page.getByRole('dialog',{name,exact:true});
const table=(box,name)=>box.getByRole('table',{name,exact:true});

// Expected rows use the store's physical column order, unlike the supplier file.
const incoming=[
  ['TEA-001','西湖龙井 100g',158,'春茶首批'],
  ['TEA-014','桂花乌龙 125g',89,null],
  ['TEA-029','普洱熟茶 250g',238,'本月新品'],
];
const original=[
  '西湖龙井 100g','洞庭碧螺春 100g','黄山毛峰 125g','六安瓜片 100g','信阳毛尖 125g',
  '太平猴魁 100g','安吉白茶 100g','蒙顶甘露 125g','恩施玉露 100g','都匀毛尖 100g',
  '安溪铁观音 125g','武夷岩茶 100g','凤凰单丛 100g','桂花乌龙 125g','冻顶乌龙 125g',
  '正山小种 125g','祁门红茶 100g','云南滇红 125g','英德红茶 100g','金骏眉 100g',
  '白毫银针 100g','白牡丹 100g','寿眉 200g','茉莉花茶 125g','玫瑰红茶 125g',
  '陈皮白茶 100g','炭焙乌龙 125g','桂花普洱 250g',
].map((name,i)=>['TEA-'+String(i+1).padStart(3,'0'),name,68+i*3,i>=25?'待下架':'上月挂牌']);
const promotion=[['TEA-028','桂花普洱 250g',99,'限时特价']];

function seed() {
  const supplier=new DatabaseSync(source);
  try {
    supplier.exec('CREATE TABLE supplier_quotes(sku TEXT PRIMARY KEY,tea_name TEXT NOT NULL,memo TEXT,quote_yuan INTEGER NOT NULL)');
    const add=supplier.prepare('INSERT INTO supplier_quotes VALUES(?,?,?,?)');
    for(const [sku,name,price,note] of incoming)add.run(sku,name,note,price);
  } finally {supplier.close();}
  const store=new DatabaseSync(target);
  try {
    for(const [table,rows,check] of [['store_prices',original,'price_yuan>0'],['promotion_prices',promotion,'price_yuan<200']]) {
      store.exec('CREATE TABLE '+table+'(sku TEXT PRIMARY KEY,product TEXT NOT NULL,price_yuan INTEGER NOT NULL CHECK('+check+'),note TEXT)');
      const add=store.prepare('INSERT INTO '+table+' VALUES(?,?,?,?)');
      for(const row of rows)add.run(...row);
    }
  } finally {store.close();}
}

function checkStore(expected) {
  const store=new DatabaseSync(target,{readOnly:true});
  try {
    assert.equal(store.prepare('PRAGMA quick_check').get().quick_check,'ok');
    const rows=name=>store.prepare('SELECT * FROM '+name+' ORDER BY sku').all().map(Object.values);
    assert.deepEqual(rows('store_prices'),expected);
    assert.deepEqual(rows('promotion_prices'),promotion);
  } finally {store.close();}
}

async function capture(box,name) {
  const text=await box.innerText();
  assert.ok(!/密码|password|\b[a-z]:[\\/]|ConnBase-replace-table-/i.test(text));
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
    if(!driver?.enabled || !['sql.stream-rows','sql.committed-stream','sql.verified-replace']
      .every(cap=>driver.connector.profile.capabilities.includes(cap)))throw Error('SQLite transfer unavailable');
    const proof=await tools.verifyPackage(driver.id,driver.version);
    if(!proof.signed || proof.sha256!==digest)throw Error('Unverified SQLite package');
    const now=new Date().toISOString(),ids=[];
    for(const [name,filePath,readOnly] of configs) {
      const saved=await connections.save({
        id:crypto.randomUUID(),name,filePath,readOnly,type:'sqlite',env:'local',
        ...(!readOnly && {productionDatabases:['store.sqlite']}),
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
      if(!item.readOnly && item.productionDatabases?.join()!=='store.sqlite')throw Error('Fixture must be production protected');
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

// Match the complete native prompt and only approve the armed fixture once.
async function protect() {
  await desktop.evaluate(({dialog})=>{
    globalThis.replacePrompts=[];
    dialog.showMessageBox=async (_owner,prompt)=>{
      const safe=prompt.defaultId===0 && prompt.cancelId===0 && prompt.buttons?.[0]==='取消';
      if(safe && prompt.title==='确认生产环境操作' && prompt.message==='连接到生产环境？' &&
          prompt.detail==='门店售价 · 未启用只读模式')return {response:1};
      const log=globalThis.replacePrompts;
      const [name,count]=log.length===2?['promotion_prices',1]:['store_prices',28];
      const detail='覆盖整表 · 删除全部 '+count+' 行，重新写入 3 行 · 门店售价 / store.sqlite / '+name+
        '\n请核对目标和变更范围。此确认仅对本次操作有效。';
      const matches=safe && prompt.title==='生产环境保护' && prompt.message==='允许本次生产环境操作？' &&
        prompt.buttons[1]==='确认执行' && prompt.detail===detail;
      const allow=matches && (log.length===1 || log.length===2) && globalThis.allowReplace===name;
      globalThis.allowReplace=undefined;
      log.push(matches?(allow?'approved':'declined'):'unexpected');
      return {response:allow?1:0};
    };
  });
}
const prompts=()=>desktop.evaluate(()=>globalThis.replacePrompts);

async function openReplacement(targetId,name) {
  await button(page,'跨库传输').click();
  const single=dialog('跨库传输');
  await field(single,'目标连接').selectOption(targetId);
  await field(single,'目标库').selectOption(basename(target));
  await field(single,'目标表').selectOption(name);
  const replace=button(single,'覆盖整表…');
  await replace.waitFor();
  assert.ok(await replace.isDisabled());
  assert.equal(await field(single,'sku 的目标字段').inputValue(),'sku');
  for(const [from,to] of [['tea_name','product'],['memo','note'],['quote_yuan','price_yuan']]) {
    await field(single,from+' 的目标字段').selectOption(to);
  }
  assert.ok(await replace.isEnabled());
  if(name==='store_prices')await capture(single,'mapping');
  await replace.click();
  const box=dialog('覆盖整表');
  await box.getByText(/目标为生产环境，提交前还需单独确认/).waitFor();
  return box;
}

async function checkRows(box,range,rows) {
  await box.getByText(range,{exact:true}).waitFor();
  const data=table(box,'覆盖数据');
  assert.deepEqual(await data.locator('th').allTextContents(),['sku','product','price_yuan','note']);
  assert.deepEqual(await data.locator('tbody pre').allTextContents(),
    rows.flatMap(row=>row.map(v=>v===null?'NULL':JSON.stringify(v))));
}

async function review(box,name,rows,screens=false) {
  await button(box,'预览整表覆盖').click();
  await box.getByText('将删除 '+rows.length+' 行，写入 3 行。预览有效期为 5 分钟。',{exact:true}).waitFor();
  await checkRows(box,'1 – '+Math.min(25,rows.length)+' / '+rows.length+' 行',rows.slice(0,25));
  assert.ok(await button(box,'上一页').isDisabled());
  if(rows.length>25) {
    await button(box,'下一页').click();
    await checkRows(box,'26 – 28 / 28 行',rows.slice(25));
    assert.ok(await button(box,'下一页').isDisabled());
    if(screens)await capture(box,'before');
  }
  await button(box,'拟写记录').click();
  await checkRows(box,'1 – 3 / 3 行',incoming);
  const confirm=button(box,'确认覆盖整表');
  const tableName=field(box,'输入目标表全名'),count=field(box,'输入目标原行数');
  assert.equal(await tableName.inputValue(),'');
  assert.equal(await count.inputValue(),'');
  await tableName.fill('supplier_quotes');
  await count.fill(String(rows.length));
  assert.ok(await confirm.isDisabled());
  await count.fill('0'+rows.length);
  await tableName.fill(name);
  assert.ok(await confirm.isDisabled());
  await count.fill(String(rows.length));
  assert.ok(await confirm.isEnabled());
  if(screens)await capture(box,'review');
}

async function approve(box,name) {
  await desktop.evaluate((_electron,table)=>{globalThis.allowReplace=table;},name);
  await button(box,'确认覆盖整表').click();
}

try {
  assert.equal(dirname(profile),root);
  assert.equal(await realpath(profile),profile);
  await mkdir(dirname(evidence),{recursive:true});
  await mkdir(evidence);
  seed();
  const supplier=await readFile(source),initial=await readFile(target);
  const unchanged=async expected=>{
    assert.deepEqual(await readFile(source),supplier);
    assert.deepEqual(await readFile(target),expected);
  };
  checkStore(original);
  await launch();
  const ids=await install();
  await protect();
  await connect(ids);
  await field(page,'搜索数据源').fill('supplier_quotes');
  await page.getByRole('button',{name:/^打开 .*supplier_quotes$/}).click();
  await page.getByRole('cell',{name:incoming[0][1],exact:true}).waitFor();

  const store=await openReplacement(ids[1],'store_prices');
  await review(store,'store_prices',original,true);
  assert.deepEqual(await prompts(),[]);
  await unchanged(initial);
  await button(store,'确认覆盖整表').click();
  await store.getByText('已取消生产环境写入，请重新预览。',{exact:true}).waitFor();
  assert.deepEqual(await prompts(),['declined']);
  assert.equal(await button(store,'确认覆盖整表').count(),0);
  await capture(store,'cancelled');
  await unchanged(initial);
  checkStore(original);
  console.log('PASS paged 28 original and 3 mapped rows, approval declined, files byte-identical');

  await review(store,'store_prices',original);
  await unchanged(initial);
  await approve(store,'store_prices');
  await store.getByText('已覆盖整表，删除 28 行，写入 3 行。',{exact:true}).waitFor();
  assert.deepEqual(await prompts(),['declined','approved']);
  checkStore(incoming);
  const committed=await readFile(target);
  assert.deepEqual(await readFile(source),supplier);
  await capture(store,'success');
  await button(store,'完成').click();
  await store.waitFor({state:'hidden'});
  console.log('PASS fresh review approved, exact replacement verified independently');

  // Only the third incoming price exceeds the promotion ceiling. Failure must
  // preserve the original promotion and the previously committed store prices.
  const promo=await openReplacement(ids[1],'promotion_prices');
  await review(promo,'promotion_prices',promotion);
  await unchanged(committed);
  await approve(promo,'promotion_prices');
  await promo.getByText(/目标表的 CHECK 约束/).waitFor();
  assert.ok(!(await promo.innerText()).includes('price_yuan<200'));
  assert.deepEqual(await prompts(),['declined','approved','approved']);
  await capture(promo,'rollback');
  await unchanged(committed);
  await button(promo,'返回传输').click();
  await button(dialog('跨库传输'),'取消').click();
  await close();
  await unchanged(committed);
  checkStore(incoming);
  assert.deepEqual(errors,[]);
  console.log('PASS failed CHECK left both databases intact after closing the desktop');
} finally {
  try {await desktop?.close();}
  finally {
    assert.equal(await realpath(profile),profile);
    assert.equal(dirname(profile),root);
    assert.match(basename(profile),/^ConnBase-replace-table-[a-zA-Z0-9]+$/);
    await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
  }
}
