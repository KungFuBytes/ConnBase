// node scripts/verify-csv-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp>
// Exercise the packaged import dialog. Only setup and progress observation use the app API.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import {products,csvPriceFile,verifyProducts} from './verify-business-key.mjs';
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
const profile=await mkdtemp(join(root,'ConnBase-csv-ui-'));
assert.equal(dirname(profile),root);
assert.equal(await realpath(profile),profile);
const database='products.sqlite';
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
  assert.equal((await products(profile)).database,file);
  const prices=await csvPriceFile(profile);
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
  const selectFile=async (path,picker=dialog)=>{
    await desktop.evaluate(({dialog},path)=>{
      const open=dialog.showOpenDialog;
      dialog.showOpenDialog=async (_owner,options)=>{
        dialog.showOpenDialog=open;
        if(options.title!=='选择大文件 CSV') throw Error('Unexpected picker');
        return {canceled:false,filePaths:[path]};
      };
    },path);
    await button(picker,'选择文件并预览').click();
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
  verifyProducts(file,'initial');
  const beforeReview=await readFile(file);
  await page.getByLabel('搜索数据源',{exact:true}).fill('products');
  await page.getByRole('button',{name:/^打开 .*products$/}).click();
  await page.getByRole('cell',{name:'200000-A',exact:true}).waitFor();
  await button(page,'导入').click();
  const mapping=page.getByRole('dialog',{name:'导入数据 · products',exact:true});
  await mapping.getByLabel('导入方式').selectOption('stream-review');
  await selectFile(prices,mapping);
  await mapping.getByLabel('匹配键',{exact:true}).selectOption('unique:ux_products_sku');
  await mapping.getByLabel('price 的转换方式',{exact:true}).selectOption('integer');
  await button(mapping,'核对差异').click();
  const review=page.getByRole('dialog',{name:'大文件核对 · products',exact:true});
  await review.waitFor({timeout:120000});
  for(const text of ['有差异 129','无变化 9,867','未匹配 1','重复匹配键 2','缺少匹配键 1','无效值 1'])
    await review.getByText(text,{exact:true}).waitFor();
  const filter=review.getByLabel('核对状态',{exact:true});
  await filter.selectOption('duplicate');
  await review.getByRole('cell',{name:'10002',exact:true}).waitFor();
  assert.equal(await review.getByRole('cell',{name:'sku="000001-A"',exact:true}).count(),2);
  assert.equal(await review.getByRole('checkbox').count(),0);
  await filter.selectOption('changed');
  const select=pos=>review.getByLabel('第 '+pos+' 行 price',{exact:true}).check();
  await select(3);
  await button(review,'下一页').click();
  await select(53);
  await button(review,'下一页').click();
  await select(131);
  const report=join(profile,'批量调价报告.xlsx');
  await desktop.evaluate(({dialog},path)=>{
    const save=dialog.showSaveDialog;
    dialog.showSaveDialog=async (_owner,options)=>{
      dialog.showSaveDialog=save;
      if(options.title!=='导出 CSV 核对结果') throw Error('Unexpected destination dialog');
      return {canceled:false,filePath:path};
    };
  },report);
  await button(review,'导出筛选结果').click();
  await review.getByText('已导出 129 条记录。',{exact:true}).waitFor();
  const bytes=await readFile(report);
  const [head,...rows]=await readSheet(bytes,'差异报告');
  assert.equal(head[2],'业务键 · ux_products_sku');
  assert.equal(rows.length,258);
  assert.deepEqual(rows.filter(r=>r[6]==='是').map(r=>[r[0],r[3],r[5]]),
    [['3','price','102'],['53','price','152'],['131','price','230']]);
  const scope=new Map(await readSheet(bytes,'对比范围'));
  assert.equal(scope.get('总记录数'),'10001');
  assert.equal(scope.get('导出记录数'),'129');
  assert.equal(scope.get('筛选条件'),'有差异');
  console.log('PASS 129 filtered records and three selected prices across pages in the Excel report');
  await filter.selectOption('unmatched');
  await review.getByRole('cell',{name:'sku="200001-A"',exact:true}).waitFor();
  await button(review,'复核已选').click();
  const summary=review.getByRole('table',{name:'核对更新值'});
  await summary.waitFor();
  assert.equal(await summary.getByRole('row').count(),4);
  for(const i of [2,52,130]) {
    const key=String(i).padStart(6,'0')+'-A';
    const row=summary.getByRole('row').filter({hasText:key});
    await row.getByText('price · 10 → '+(100+i),{exact:true}).waitFor();
    assert.doesNotMatch(await row.innerText(),/note|待确认备注/);
  }
  assert.deepEqual(await readFile(file),beforeReview);
  const submit=button(review,'确认更新 3 条');
  assert.ok(await submit.isDisabled());
  console.log('PASS duplicate file endpoints, invalid amount, three pages, selected prices only and no pre-approval writes');
  await review.getByLabel('已核对目标与全部更新值',{exact:true}).check();
  await submit.click();
  await page.getByText('已更新 3 条记录',{exact:true}).waitFor();
  await review.waitFor({state:'hidden'});
  const result=await progress();
  assert.deepEqual(result.filter(e=>e.phase==='commit'),[{phase:'commit',rows:3}]);
  await page.evaluate(async id=>{
    window.csvCheck.off();
    delete window.csvCheck;
    await window.nexusApi.connections.disconnect(id);
  },id);
  assert.deepEqual(read(),[sentinel,...Array.from({length:260},(_,i)=>entry(i+1))]);
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const expected=[2,52,130];
    let count=0;
    for(const row of db.prepare('SELECT * FROM products ORDER BY id').iterate()) {
      const n=200001-++count;
      assert.equal(row.id,count);
      assert.equal(row.sku,String(n).padStart(6,'0')+'-A');
      assert.equal(row.price,expected.includes(n)?100+n:10);
      assert.equal(row.note,'原备注');
    }
    assert.equal(count,200000);
  } finally {db.close();}
  console.log('PASS 10,001 CSV records and 200,000 products verified independently, exactly three prices changed');

  const a=join(profile,'门店甲.csv'),b=join(profile,'门店乙.csv');
  await writeFile(a,'sku,price\n000003-A,23\n000004-A,25\n000005-A,10',{flag:'wx'});
  await writeFile(b,'price,sku\n47,000006-A\ninvalid,000004-A',{flag:'wx'});
  const group=async resume=>{
    await desktop.close();
    await launch();
    assert.equal(await page.evaluate(async id=>(await window.nexusApi.connections.connect(id)).status,id),'connected');
    await page.reload();
    await page.getByLabel('搜索数据源',{exact:true}).fill('products');
    await page.getByRole('button',{name:/^打开 .*products$/}).click();
    await page.getByRole('cell',{name:'200000-A',exact:true}).waitFor();
    await button(page,'导入').click();
    const input=page.getByRole('dialog',{name:'导入数据 · products',exact:true});
    await input.getByLabel('导入方式').selectOption('stream-review');
    if(resume) {
      await button(input,'继续上次核对').click();
      await input.getByText(/本机任务 .*2 份 CSV .*5 条/).waitFor();
    }
    await desktop.evaluate(({dialog},paths)=>{
      const open=dialog.showOpenDialog;
      dialog.showOpenDialog=async (_owner,options)=>{
        dialog.showOpenDialog=open;
        if(!options.properties.includes('multiSelections')) throw Error('CSV group picker is single-select');
        return {canceled:false,filePaths:paths};
      };
    },resume?[b,a]:[a,b]);
    await button(input,resume?'重选原文件并恢复映射':'选择文件并预览').click();
    await input.getByText('合并查重 · 2 份文件',{exact:true}).or(input.getByRole('alert').filter({hasText:/不符|失败/})).waitFor();
    assert.equal(await input.getByText('合并查重 · 2 份文件',{exact:true}).count(),1,await input.innerText());
    const match=input.getByLabel('匹配键',{exact:true}),conversion=input.getByLabel('price 的转换方式',{exact:true});
    if(!resume){
      await match.selectOption('unique:ux_products_sku');
      await conversion.selectOption('integer');
    }
    assert.equal(await match.inputValue(),'unique:ux_products_sku');
    assert.equal(await conversion.inputValue(),'integer');
    await button(input,'核对差异').click();
    const panel=page.getByRole('dialog',{name:'大文件核对 · products',exact:true});
    await panel.getByText('重复匹配键 2',{exact:true}).waitFor();
    await panel.getByText(resume?'有差异 1':'有差异 2',{exact:true}).waitFor();
    assert.ok(await button(panel,'复核已选').isDisabled());
    const rowKey=resume?'门店乙.csv · 第 2 行':'门店甲.csv · 第 2 行';
    const otherKey=resume?'门店甲.csv · 第 2 行':'门店乙.csv · 第 2 行';
    if(!resume) {
      await button(panel,'保存续做任务').click();
      await panel.getByText(/已保存。下次/).waitFor();
      assert.equal(await panel.getByLabel(otherKey+' price',{exact:true}).count(),1);
    } else {
      assert.equal(await panel.getByLabel(otherKey+' price',{exact:true}).count(),0);
      await panel.getByText('无变化 2',{exact:true}).waitFor();
    }
    await panel.getByLabel(rowKey+' price',{exact:true}).check();
    await button(panel,'复核已选').click();
    await panel.getByRole('table',{name:'核对更新值'}).getByText(rowKey,{exact:true}).waitFor();
    const submit=button(panel,'确认更新 1 条');
    assert.ok(await submit.isDisabled());
    await panel.getByLabel('已核对目标与全部更新值',{exact:true}).check();
    await submit.click();
    await page.getByText('已更新 1 条记录',{exact:true}).waitFor();
    await panel.waitFor({state:'hidden'});
    await page.evaluate(async id=>window.nexusApi.connections.disconnect(id),id);
    const stored=new DatabaseSync(file,{readOnly:true});
    try {
      assert.deepEqual(stored.prepare("SELECT sku,price,note FROM products WHERE sku BETWEEN '000003-A' AND '000006-A' ORDER BY sku")
        .all().map(Object.values),[['000003-A',23,'原备注'],['000004-A',10,'原备注'],['000005-A',10,'原备注'],
          ['000006-A',resume?47:10,'原备注']]);
    } finally {stored.close();}
    console.log('PASS',resume?'resumed reversed files after real restart, remaining cell only':'globally deduplicated two files and saved task, first update only');
  };
  await group(false);
  await group(true);
  assert.deepEqual(errors,[]);
  console.log('PASS full validation and single commit, refreshed grid and 261 independently checked rows');
} finally {
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),root);
  assert.ok(/^ConnBase-csv-ui-[a-zA-Z0-9]+$/.test(basename(profile)));
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
