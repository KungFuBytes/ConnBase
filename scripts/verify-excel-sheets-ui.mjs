// node scripts/verify-excel-sheets-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp> [screenshot-directory]
// Real packaged import, recheck, export and update. All files and connections belong to this run.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {strFromU8,strToU8,unzipSync,zipSync} from 'fflate';
import {_electron} from 'playwright';
import {readSheet} from 'read-excel-file/universal-single-thread';

assert.equal(process.platform,'win32');
assert.ok([4,5].includes(process.argv.length),'Pass ConnBase.exe, sqlite.cbp and optionally a screenshot directory');
const executablePath=await realpath(resolve(process.argv[2]));
const plugin=await realpath(resolve(process.argv[3]));
const evidence=process.argv[4] && resolve(process.argv[4]);
assert.equal(basename(executablePath).toLowerCase(),'connbase.exe');
assert.equal(basename(dirname(executablePath)).toLowerCase(),'win-unpacked');
assert.equal(basename(plugin).toLowerCase(),'sqlite.cbp');
const digest=createHash('sha256').update(await readFile(plugin)).digest('hex');
const env={...process.env};
for(const key of Object.keys(env)) {
  if(/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}

// The unselected archive also contains the SKU we will update. Both selected
// sheets have a distinct editable row 2 and the same, non-writable SKU on row 3.
const sheets=[
  ['华东报价',['001-E',12,'=2+3'],['003-D',31,'原备注']],
  ['华南报价',[27,'原备注','002-S'],[32,'原备注','003-D']],
  ['历史报价',['002-S',99,'历史价'],['004-H',88,'历史价']],
];
const headers=name=>name==='华南报价'?['区域单价','备注','商品编码']:['商品编码','报价','备注'];
const products=[[1,'002-S',20,'原备注'],[2,'003-D',30,'原备注'],[3,'001-E',10,'原备注'],[4,'004-H',40,'原备注']];
function workbook() {
  const ns='http://schemas.openxmlformats.org', office=ns+'/officeDocument/2006/relationships';
  const main=ns+'/spreadsheetml/2006/main',rels=ns+'/package/2006/relationships';
  const each=fn=>sheets.map(([name],i)=>fn(i+1,name)).join('');
  const files={
    '[Content_Types].xml':strToU8('<Types xmlns="'+ns+'/package/2006/content-types">'+
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
      '<Default Extension="xml" ContentType="application/xml"/>'+
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'+
      each(n=>'<Override PartName="/xl/worksheets/sheet'+n+'.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>')+'</Types>'),
    '_rels/.rels':strToU8('<Relationships xmlns="'+rels+'"><Relationship Id="rId1" Type="'+office+'/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml':strToU8('<workbook xmlns="'+main+'" xmlns:r="'+office+'"><sheets>'+
      each((n,name)=>'<sheet name="'+name+'" sheetId="'+n+'" r:id="rId'+n+'"/>')+'</sheets></workbook>'),
    'xl/_rels/workbook.xml.rels':strToU8('<Relationships xmlns="'+rels+'">'+
      each(n=>'<Relationship Id="rId'+n+'" Type="'+office+'/worksheet" Target="worksheets/sheet'+n+'.xml"/>')+'</Relationships>'),
  };
  sheets.forEach(([name, ...records],i)=>{
    const rows=[headers(name),...records].map((row,j)=>{
      const cells=row.map((v,k)=>{
        const cell='<c r="'+('ABC'[k])+(j+1)+'"';
        return cell+(typeof v==='number'?'><v>'+v+'</v>':' t="inlineStr"><is><t>'+v+'</t></is>')+'</c>';
      }).join('');
      return '<row r="'+(j+1)+'">'+cells+'</row>';
    }).join('');
    files['xl/worksheets/sheet'+(i+1)+'.xml']=strToU8('<worksheet xmlns="'+main+'"><sheetData>'+rows+'</sheetData></worksheet>');
  });
  return Buffer.from(zipSync(files));
}

const root=await realpath(tmpdir());
const profile=await mkdtemp(join(root,'ConnBase-excel-sheets-ui-'));
const database=join(profile,'报价.sqlite'),file=join(profile,'区域报价.xlsx'),report=join(profile,'核对报告.xlsx');
const source=workbook();
const errors=[];
let desktop,page;

async function prepare() {
  await writeFile(file,source,{flag:'wx'});
  for(const [name,...records] of sheets)assert.deepEqual(await readSheet(source,name),[headers(name),...records]);
  await writeFile(database,'',{flag:'wx'});
  const db=new DatabaseSync(database);
  try {
    db.exec('CREATE TABLE products(id INTEGER PRIMARY KEY,sku TEXT NOT NULL,price INTEGER NOT NULL,note TEXT);'+
      'CREATE UNIQUE INDEX ux_products_sku ON products(sku)');
    const insert=db.prepare('INSERT INTO products VALUES (?,?,?,?)');
    for(const row of products)insert.run(...row);
  } finally {db.close();}
}

async function verifyFiles(updated) {
  assert.ok(source.equals(await readFile(file)),'The input XLSX changed');
  const expected=structuredClone(products);
  if(updated)expected[0][2]=27;
  const db=new DatabaseSync(database,{readOnly:true});
  try {
    assert.deepEqual(db.prepare('SELECT * FROM products ORDER BY id').all().map(Object.values),expected);
    assert.equal(db.prepare('PRAGMA quick_check(1)').get().quick_check,'ok');
  } finally {db.close();}
}

async function verifyReport() {
  const data=await readFile(report);
  assert.doesNotMatch(strFromU8(unzipSync(data)['xl/worksheets/sheet1.xml']),/<f[\s>]|历史报价|\b[a-z]:[\\/]/i);
  const [head,...rows]=await readSheet(data,'差异报告');
  assert.deepEqual(head,['源行号','状态','业务键 · ux_products_sku','差异字段','数据库旧值','文件拟写值','勾选更新','说明','源工作表']);
  assert.deepEqual(rows.map(r=>[r[8],...r.slice(0,7)]).sort(),[
    ['华东报价','2','有差异','sku="001-E"','price','10','12','否'],
    ['华东报价','2','有差异','sku="001-E"','note','原备注','=2+3','否'],
    ['华南报价','2','有差异','sku="002-S"','price','20','27','是'],
    ...['华东报价','华南报价'].map(sheet=>[sheet,'3','重复匹配键','sku="003-D"',null,null,null,'否']),
  ].sort());
}

async function pick(path) {
  await desktop.evaluate(({dialog},file)=>{
    const open=dialog.showOpenDialog;
    dialog.showOpenDialog=async(_window,options)=>{
      dialog.showOpenDialog=open;
      if(file.endsWith('.xlsx') && options.title!=='选择要导入的 XLSX 文件')throw Error('Unexpected picker');
      return {canceled:false,filePaths:[file]};
    };
  },path);
}

async function launch() {
  desktop=await _electron.launch({executablePath,cwd:profile,env,timeout:45000,
    args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  page=await desktop.firstWindow({timeout:45000});
  const paths=await desktop.evaluate(({app})=>({packaged:app.isPackaged,exe:app.getPath('exe'),data:app.getPath('userData')}));
  assert.ok(paths.packaged);
  assert.equal(await realpath(paths.exe),executablePath);
  assert.equal(await realpath(paths.data),profile);
  page.on('pageerror',error=>errors.push(error.name));
  page.setDefaultTimeout(45000);
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor();
  assert.equal(fileURLToPath(page.url()),join(dirname(executablePath),'resources','app.asar','dist','index.html'));
  assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),0);
  // Exercise protected writes only on this fresh, synthetic local SQLite file.
  await desktop.evaluate(({dialog})=>{
    globalThis.workbookReviews=[];
    dialog.showMessageBox=async(_owner,options)=>{
      const safe=options.defaultId===0 && options.cancelId===0 && options.buttons?.[0]==='取消';
      if(safe && options.title==='确认生产环境操作' && options.message==='连接到生产环境？' &&
          options.detail==='区域报价 · 未启用只读模式') return {response:1};
      const correct=safe && options.title==='生产环境保护' && options.buttons?.[1]==='确认执行' &&
        options.message==='允许本次生产环境操作？' &&
        options.detail?.startsWith('按业务键更新 · 1 行 · 1 个单元格 · 区域报价 / 报价.sqlite / products\n');
      globalThis.workbookReviews.push(correct);
      return {response:correct && globalThis.workbookReviews.length===2 ? 1 : 0};
    };
  });
  await pick(plugin);
  const id=await page.evaluate(async({filePath,digest})=>{
    const {tools,connections}=window.nexusApi;
    const preview=await tools.preview();
    if(preview.tool.id!=='drivers.sqlite' || preview.packageHash!==digest)throw Error('Unexpected package');
    const driver=(await tools.install(preview.token)).find(t=>t.id==='drivers.sqlite');
    if(!driver?.enabled || driver.connector?.driver!=='sqlite')throw Error('SQLite connector unavailable');
    const receipt=await tools.verifyPackage(driver.id,driver.version);
    if(!receipt.signed || receipt.sha256!==digest)throw Error('Unverified SQLite package');
    const now=new Date().toISOString();
    const cfg=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name:'区域报价',filePath,productionDatabases:['报价.sqlite'],
      connectorId:driver.id,connectorSource:'local',host:'localhost',port:0,readOnly:false,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    if(cfg.filePath!==filePath || cfg.type!=='sqlite' || (await connections.connect(cfg.id)).status!=='connected')
      throw Error('Unexpected SQLite connection');
    return cfg.id;
  },{filePath:database,digest});
  await page.reload();
  await page.getByLabel('搜索数据源',{exact:true}).fill('products');
  await page.getByRole('button',{name:/^打开 .*products$/}).click();
  return id;
}

async function capture(dialog,name) {
  if(!evidence)return;
  const text=(await dialog.innerText()).replaceAll(profile,'');
  assert.ok(!/[a-z]:[\\/]|密码|password/i.test(text) && !(await dialog.locator('[type=password]').count()));
  await mkdir(evidence,{recursive:true});
  const png=await dialog.screenshot({animations:'disabled',scale:'css',mask:[page.getByText(profile)],maskColor:'#dce3ec'});
  await writeFile(join(evidence,name+'.png'),png,{flag:'wx'});
}

async function checkDialog() {
  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  const dialog=page.getByRole('dialog',{name:'导入数据 · products',exact:true});
  const review=page.getByRole('dialog',{name:'核对已有记录 · products',exact:true});
  const field=name=>dialog.getByLabel(name,{exact:true});
  const item=name=>review.getByLabel(name,{exact:true});
  const preview=button(dialog,'预览所选工作表');
  const selector=field('切换预览记录');
  const sheet=name=>field('选择工作表 '+name);
  const row=where=>review.getByRole('row').filter({has:page.getByRole('cell',{name:where,exact:true})});
  const index='唯一索引 · ux_products_sku';
  const grid=page.getByRole('row').filter({has:page.getByRole('cell',{name:'002-S',exact:true})});
  const price=value=>grid.getByRole('cell',{name:value,exact:true}).waitFor();

  async function compare(again) {
    await button(page,'导入').click();
    await dialog.getByLabel('源文件格式').selectOption('xlsx');
    assert.equal(await dialog.getByLabel('导入方式').inputValue(),'update');
    await pick(file);
    await button(dialog,'选择文件并预览').click();
    async function noneSelected() {
      await preview.waitFor();
      assert.ok(await preview.isDisabled());
      for(const [name] of sheets)assert.ok(!await sheet(name).isChecked());
    }
    await noneSelected();
    if(!again) {
      await sheet('华东报价').check();
      await preview.click();
      await selector.waitFor();
      assert.deepEqual(await selector.locator('option').allTextContents(),['华东报价 · 第 2 行','华东报价 · 第 3 行']);
      await button(dialog,'重新选择工作表').click();
      await noneSelected();
    }
    await sheet('华南报价').check();
    await sheet('华东报价').check();
    await dialog.getByText('已选 2 / 3 张工作表 · 共 4 条记录',{exact:true}).waitFor();
    assert.ok(await preview.isDisabled());
    const link=field('华南报价 中对应「报价」的列');
    assert.equal(await link.inputValue(),'');
    await link.selectOption({label:'区域单价'});
    assert.ok(await preview.isEnabled());
    if(!again)await capture(dialog,'sheets');
    await preview.click();
    await selector.waitFor();
    await dialog.getByText('已确认的异名列 · 1 列',{exact:true}).click();
    await dialog.getByText('「华南报价」的「区域单价」 → 「报价」',{exact:true}).waitFor();
    assert.deepEqual(await selector.locator('option').allTextContents(),[
      '华东报价 · 第 2 行','华东报价 · 第 3 行','华南报价 · 第 2 行','华南报价 · 第 3 行',
    ]);
    await selector.selectOption({label:'华南报价 · 第 2 行'});
    await field('商品编码 的目标字段').selectOption({label:'sku TEXT'});
    await field('报价 的目标字段').selectOption({label:'price INTEGER'});
    await field('报价 的转换方式').selectOption('integer');
    await field('备注 的目标字段').selectOption({label:'note TEXT'});
    await field('匹配键').selectOption({label:index});
    if(!again)await capture(dialog,'mapping');
    await button(dialog,'核对差异').click();
    for(const text of [index,'共 4 条','重复匹配键 2',again?'有差异 1':'有差异 2']) {
      await review.getByText(text,{exact:true}).waitFor();
    }
    for(const name of ['华东报价','华南报价']) {
      const duplicate=row(name+' · 第 3 行');
      await duplicate.getByRole('cell',{name:'重复匹配键',exact:true}).waitFor();
      assert.match(await duplicate.innerText(),/sku="003-D"/);
      assert.equal(await duplicate.getByRole('checkbox').count(),0);
    }
    assert.ok(await button(review,'确认更新 0 条').isDisabled());
    await row('华东报价 · 第 2 行').getByText('price · 10 → 12',{exact:true}).waitFor();
  }

  await price('20');
  await compare(false);
  const east=item('华东报价 · 第 2 行 price'),south=item('华南报价 · 第 2 行 price');
  await east.check();
  assert.ok(!await south.isChecked());
  await east.uncheck();
  await south.check();
  assert.ok(!await east.isChecked() && !await item('华东报价 · 第 2 行 note').isChecked());
  await button(review,'复核已选').click();
  await button(review,'确认更新 1 条').waitFor();
  await desktop.evaluate(({dialog},path)=>{
    const save=dialog.showSaveDialog;
    dialog.showSaveDialog=async(_window,options)=>{
      dialog.showSaveDialog=save;
      if(!options.title.endsWith('为 XLSX'))throw Error('Unexpected report picker');
      return {canceled:false,filePath:path};
    };
  },report);
  await button(review,'导出差异报告').click();
  await page.getByText('已导出差异报告',{exact:true}).waitFor();
  await verifyReport();
  await verifyFiles(false);
  await capture(review,'review');
  console.log('PASS reordered and renamed columns, independent row 2 prices, both duplicate SKUs blocked and XLSX locations verified');
  await button(review,'确认更新 1 条').click();
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='确认更新 1 条'&&!b.disabled));
  assert.deepEqual(await desktop.evaluate(()=>globalThis.workbookReviews),[true]);
  assert.ok(await south.isChecked() && !await east.isChecked());
  await verifyFiles(false);
  console.log('PASS canceled protected update preserved both worksheet selections, original data and price choice');
  await button(review,'确认更新 1 条').click();
  await page.getByText('已更新 1 条记录',{exact:true}).waitFor();
  assert.deepEqual(await desktop.evaluate(()=>globalThis.workbookReviews),[true,true]);
  await review.waitFor({state:'hidden'});
  await price('27');
  await verifyFiles(true);
  await compare(true);
  const applied=row('华南报价 · 第 2 行');
  await applied.getByRole('cell',{name:'无变化',exact:true}).waitFor();
  assert.match(await applied.innerText(),/sku="002-S"/);
  assert.equal(await applied.getByRole('checkbox').count(),0);
  await capture(review,'reimport');
  await review.getByText('关闭',{exact:true}).click();
  await review.waitFor({state:'hidden'});
}

try {
  assert.equal(dirname(profile),root);
  assert.equal(await realpath(profile),profile);
  await prepare();
  const id=await launch();
  await checkDialog();
  await page.evaluate(id=>window.nexusApi.connections.disconnect(id),id);
  await verifyFiles(true);
  assert.deepEqual(errors,[]);
  console.log('PASS one price updated, no remaining difference on reimport, source workbook and all other data unchanged');
} finally {
  try {await desktop?.close();}
  finally {
    assert.equal(await realpath(profile),profile);
    assert.equal(dirname(profile),root);
    assert.match(basename(profile),/^ConnBase-excel-sheets-ui-[a-zA-Z0-9]+$/);
    await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
  }
}
