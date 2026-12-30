// node scripts/verify-selected-sync-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp>
// All synchronization controls are exercised on the packaged frontend. IPC is used only
// to install the signed test connector, create the two private fixtures and read them back.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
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
const profile=await mkdtemp(join(root,'ConnBase-selected-'));
assert.equal(dirname(profile),root);
assert.equal(await realpath(profile),profile);
const files={left:join(profile,'left.sqlite'),right:join(profile,'right.sqlite')};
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
  page.setDefaultTimeout(20000);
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
    if(!driver?.enabled || !['sql.stream-rows','sql.committed-stream','sql.verified-merge','sql.verified-delete','sql.schema-session']
      .every(cap=>driver.connector.profile.capabilities.includes(cap))) throw Error('Missing SQLite sync capabilities');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS isolated packaged Windows app and verified SQLite',receipt.version);

  const {left,right}=await page.evaluate(async paths=>{
    const {connections,sql}=window.nexusApi;
    const create=async (name,filePath,table,rows)=>{
      const now=new Date().toISOString();
      const cfg=await connections.save({
        id:crypto.randomUUID(),type:'sqlite',env:'local',name,filePath,
        connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly:false,
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
      });
      if(cfg.filePath!==filePath || cfg.type!=='sqlite') throw Error('Unexpected fixture location');
      if((await connections.connect(cfg.id)).status!=='connected') throw Error('Fixture login failed');
      for(const text of [
        'CREATE TABLE '+table+' (id INTEGER PRIMARY KEY, title TEXT, note TEXT)',
        'INSERT INTO '+table+' VALUES '+rows.join(','),
      ]) if((await sql.executeQuery(cfg.id,text,'main')).hasError) throw Error('Fixture setup failed');
      const {databases}=await sql.getSchemaTree(cfg.id);
      if(databases.length!==1) throw Error('Ambiguous database');
      return {id:cfg.id,database:databases[0].name};
    };
    // Exactly one page of left-only rows, then a right-only row and two changed rows.
    const additions=Array.from({length:50},(_,i)=>'('+(i+1)+",'new-"+(i+1)+"','whole-"+(i+1)+"')");
    const left=await create('同步参考',paths.left,'sync_source',[
      ...additions,"(101,'revised','ignore-note')","(102,'unselected','ignore-row')","(103,'same',NULL)",
    ]);
    const right=await create('同步目标',paths.right,'sync_target',[
      "(101,'old','keep-note')","(102,'original','keep-row')","(103,'same',NULL)","(104,'right-only','keep-right')",
    ]);
    return {left,right};
  },files);
  assert.notEqual(left.id,right.id);
  assert.equal(left.database,'left.sqlite');
  assert.equal(right.database,'right.sqlite');
  const original=[
    {id:101,title:'old',note:'keep-note'},{id:102,title:'original',note:'keep-row'},
    {id:103,title:'same',note:null},{id:104,title:'right-only',note:'keep-right'},
  ];
  const expected=[{id:7,title:'new-7',note:'whole-7'},{...original[0],title:'revised'},...original.slice(1)];
  const readTarget=()=>page.evaluate(async target=>{
    const {sql}=window.nexusApi;
    const result=await sql.executeQuery(target.id,'SELECT id,title,note FROM main.sync_target ORDER BY id',target.database);
    if(result.hasError) throw Error('Target readback failed');
    return result.results[0].rows;
  },right);
  assert.deepEqual(await readTarget(),original);
  const initialFile=await readFile(files.right);
  const sourceFile=await readFile(files.left);
  await page.reload();
  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  await page.getByLabel('搜索数据源',{exact:true}).fill('sync_source');
  await page.getByRole('button',{name:/^打开 .*sync_source/}).click();
  await page.getByRole('cell',{name:'new-7',exact:true}).waitFor();
  await button(page,'对比表数据').click();
  const choose=page.getByRole('dialog',{name:'对比表数据',exact:true});
  await choose.getByLabel('右方连接',{exact:true}).selectOption(right.id);
  await choose.getByLabel('数据库',{exact:true}).selectOption(right.database);
  await choose.getByLabel('右方表',{exact:true}).selectOption('sync_target');
  await button(choose,'大表全量对比').click();
  const compare=page.getByRole('dialog',{name:'大表全量对比',exact:true});
  await button(compare,'开始全表对比').click();
  await compare.getByText('匹配 53 条',{exact:true}).waitFor();
  const field=name=>compare.getByLabel(name,{exact:true});
  const pick=id=>field('同步 '+JSON.stringify({id}));
  await pick(7).check();
  await button(compare,'差异下一页').click();
  await pick(101).check();
  assert.equal(await pick(102).isChecked(),false);
  assert.equal(await pick(104).count(),0);
  await button(compare,'差异上一页').click();
  await pick(7).waitFor();
  assert.ok(await pick(7).isChecked());
  assert.equal(await pick(8).isChecked(),false);
  await button(compare,'差异下一页').click();
  await pick(101).waitFor();
  assert.ok(await pick(101).isChecked());
  await field('差异类型').selectOption('changed');
  await compare.getByText('匹配 2 条',{exact:true}).waitFor();
  assert.ok(await pick(101).isChecked());
  assert.equal(await pick(7).count(),0);
  await field('更新字段 note').uncheck();
  assert.ok(await field('更新字段 title').isChecked());
  await button(compare,'预览同步').click();
  await compare.getByRole('heading',{name:'核对同步 · 新增 1 · 更新 1'}).waitFor();
  const values=()=>compare.getByRole('table',{name:'同步写入值'}).locator('tbody tr')
    .evaluateAll(rows=>rows.map(row=>[...row.cells].map(cell=>cell.textContent)));
  assert.deepEqual(await values(),[
    ['id','无此主键','7'],['title','无此主键','"new-7"'],['note','无此主键','"whole-7"'],
  ]);
  await field('核对同步记录').selectOption('1');
  assert.deepEqual(await values(),[['title','"old"','"revised"']]);
  const confirm=button(compare,'确认同步 2 行');
  await confirm.waitFor();
  assert.ok(await confirm.isDisabled());
  assert.deepEqual(await readTarget(),original);
  assert.deepEqual(await readFile(files.right),initialFile);
  console.log('PASS selected two differences across pages, limited updates to title and verified preview did not write');
  await field('已核对右方目标、主键和写入值').check();
  await confirm.click();
  await compare.getByText(/已同步 2 行 · 新增 1 · 更新 1/).waitFor();
  assert.deepEqual(await readTarget(),expected);
  assert.deepEqual(await readFile(files.left),sourceFile);
  assert.deepEqual(errors,[]);
  console.log('PASS one complete insert, one partial update, untouched unselected rows and right-only row');

  // After the first sync, 101 only differs in note. Another comparison should
  // suppress that difference while still retaining the note for a full insert.
  const firstSync=await readFile(files.right);
  await button(compare,'选择忽略列').click();
  await field('忽略列 note').check();
  assert.equal(await field('忽略列 id').count(),0);
  await button(compare,'开始全表对比').click();
  const matched=n=>compare.getByText('匹配 '+n+' 条',{exact:true}).waitFor();
  await matched(51);
  const counts=await compare.locator('[aria-label="全表对比统计"] > span').allTextContents();
  assert.deepEqual(counts.sort(),['仅左方 49','仅右方 1','值不同 1','相同 3'].sort());
  assert.doesNotMatch(await compare.innerText(),/whole-\d+|ignore-row|keep-row|keep-right/);
  for(const [query,total] of [['whole-8',0],['new-8',1],['',51]]) {
    await field('搜索全表差异').fill(query);
    await button(compare,'搜索差异').click();
    await matched(total);
  }

  const path=join(profile,'titles.json');
  await desktop.evaluate(({dialog},path)=>{
    const save=dialog.showSaveDialog;
    dialog.showSaveDialog=async (_owner,options)=>{
      dialog.showSaveDialog=save;
      if(!options.title.endsWith('差异 JSON') || !options.defaultPath.endsWith('.json')) throw Error('Unexpected picker');
      return {canceled:false,filePath:path};
    };
  },path);
  await field('差异导出格式').selectOption('json');
  await button(compare,'导出匹配差异 JSON (51)').click();
  await compare.getByText('已导出 51 条差异。',{exact:true}).waitFor();
  const raw=await readFile(path,'utf8');
  assert.doesNotMatch(raw,/whole-\d+|ignore-row|ignore-note|keep-row|keep-note|keep-right/);
  const {scope,differences}=JSON.parse(raw);
  assert.deepEqual(scope.ignored,['note']);
  assert.deepEqual(scope.fields,['title']);
  assert.deepEqual(scope.keys,['id']);
  assert.equal(differences.length,51);
  for(const row of differences) {
    assert.ok(!Object.hasOwn(row.left??{},'note') && !Object.hasOwn(row.right??{},'note'));
    assert.ok(!row.different.includes('note'));
  }
  assert.deepEqual(differences.filter(row=>row.status==='changed').map(row=>row.key),[{id:102}]);
  assert.equal(differences.find(row=>row.key.id===8)?.left.title,'new-8');
  console.log('PASS note-only change removed and hidden values excluded from search and all 51 JSON differences');

  await pick(8).check();
  await field('差异类型').selectOption('changed');
  await matched(1);
  await pick(102).check();
  assert.equal(await field('更新字段 note').count(),0);
  assert.ok(await field('更新字段 title').isChecked());
  await button(compare,'预览同步').click();
  await compare.getByRole('heading',{name:'核对同步 · 新增 1 · 更新 1'}).waitFor();
  const inserted=await values();
  assert.equal(inserted.length,3);
  assert.deepEqual(inserted.slice(0,2),[['id','无此主键','8'],['title','无此主键','"new-8"']]);
  assert.match(inserted[2][0],/note/);
  assert.match(inserted[2][0],/忽略列/);
  assert.deepEqual(inserted[2].slice(1),['无此主键','"whole-8"']);
  await field('核对同步记录').selectOption('1');
  assert.deepEqual(await values(),[['title','"original"','"unselected"']]);
  assert.ok(await confirm.isDisabled());
  assert.deepEqual(await readFile(files.right),firstSync);
  await field('已核对右方目标、主键和写入值').check();
  await confirm.click();
  await compare.getByText(/已同步 2 行 · 新增 1 · 更新 1/).waitFor();
  const persisted=[
    expected[0],{id:8,title:'new-8',note:'whole-8'},expected[1],
    {id:102,title:'unselected',note:'keep-row'},...expected.slice(3),
  ];
  assert.deepEqual(await readTarget(),persisted);
  assert.deepEqual(await readFile(files.left),sourceFile);
  console.log('PASS full insert showed and wrote the ignored note, update kept the existing target note');

  // Keep one selected row outside the current page and filter throughout the review.
  const extra=Array.from({length:51},(_,i)=>({id:i+105,title:'target-'+(i+105),note:'private-'+(i+105)}));
  await page.evaluate(async ({target,rows})=>{
    const sql='INSERT INTO main.sync_target VALUES '+rows.map(r=>"("+r.id+",'"+r.title+"','"+r.note+"')").join(',');
    if((await window.nexusApi.sql.executeQuery(target.id,sql,target.database)).hasError) throw Error('Extra rows failed');
  },{target:right,rows:extra});
  const beforeDelete=[...persisted,...extra];
  assert.deepEqual(await readTarget(),beforeDelete);
  const preDeleteFile=await readFile(files.right);
  await button(compare,'开始全表对比').click();
  await matched(100);
  const switchMode=button(compare,'选择右方独有行删除');
  await button(compare,'选择本页').click();
  assert.ok(await switchMode.isDisabled());
  assert.equal(await pick(104).count(),0);
  await button(compare,'清空选择').click();
  await switchMode.click();
  await matched(52);
  const mark=id=>field('待删 '+JSON.stringify({id}));
  // Comparison partitions do not define a SQL sort order. Use actual handles on each page.
  const firstVisible=async()=>{
    const first=compare.getByLabel(/^待删 /).first();
    const id=JSON.parse((await first.getAttribute('aria-label')).slice(3)).id;
    assert.ok(id>=104 && id<=155);
    return id;
  };
  const a=await firstVisible();
  await mark(a).check();
  await button(compare,'差异下一页').click();
  await mark(a).waitFor({state:'detached'});
  const b=await firstVisible();
  assert.notEqual(a,b);
  const afterDelete=beforeDelete.filter(r=>![a,b].includes(r.id));
  const picked=id=>beforeDelete.find(r=>r.id===id);
  await mark(b).check();
  await field('搜索全表差异').fill(picked(b).title);
  await button(compare,'搜索差异').click();
  await matched(1);
  assert.ok(await mark(b).isChecked());
  assert.equal(await mark(a).count(),0);
  assert.doesNotMatch(await compare.innerText(),/private-\d+|keep-right/);
  const consent=async response=>desktop.evaluate(({dialog},choice)=>{
    const original=dialog.showMessageBox;
    dialog.showMessageBox=async(_window,opts)=>{
      dialog.showMessageBox=original;
      if(opts.title!=='核验所选删除范围' || opts.cancelId!==0 || opts.defaultId!==0 ||
        !opts.detail.includes('sync_source') || !opts.detail.includes('sync_target') ||
        !opts.detail.includes('匹配列 id') || opts.detail.includes('private-')) throw Error('Unexpected approval');
      return {response:choice};
    };
  },response);
  await consent(0);
  await button(compare,'预览删除').click();
  await compare.getByText(/未授权跨连接核对主键/).waitFor();
  assert.deepEqual(await readFile(files.right),preDeleteFile);
  await consent(1);
  await button(compare,'预览删除').click();
  await compare.getByRole('heading',{name:'核对删除 · 仅右方 2 行'}).waitFor();
  assert.ok((await compare.innerText()).includes(picked(a).note));
  assert.match(await compare.innerText(),/对比时已忽略/);
  await button(compare,'下一条').click();
  assert.ok((await compare.innerText()).includes(picked(b).note));
  const remove=button(compare,'确认删除 2 行');
  const name=compare.getByRole('textbox');
  assert.ok(await remove.isDisabled());
  await name.fill('sync_source');
  await compare.getByLabel(/已核对全部 2 行/).check();
  assert.ok(await remove.isDisabled());
  assert.deepEqual(await readTarget(),beforeDelete);
  assert.deepEqual(await readFile(files.right),preDeleteFile);
  await name.fill('sync_target');
  await remove.click();
  await compare.getByText(/已删除右方独有记录 2 行/).waitFor();
  assert.deepEqual(await readTarget(),afterDelete);
  assert.deepEqual(await readFile(files.left),sourceFile);
  console.log('PASS separate delete selection, denied key transfer, hidden row review, table confirmation and exact readback');

  await desktop.close();
  desktop=undefined;
  await launch();
  await page.evaluate(async ({target,filePath})=>{
    const {connections}=window.nexusApi;
    const cfg=(await connections.list()).connections.find(c=>c.id===target.id);
    if(cfg?.filePath!==filePath || cfg.type!=='sqlite') throw Error('Wrong target after restart');
    if((await connections.connect(target.id)).status!=='connected') throw Error('Restart login failed');
  },{target:right,filePath:files.right});
  assert.deepEqual(await readTarget(),afterDelete);
  assert.deepEqual(await readFile(files.left),sourceFile);
  assert.deepEqual(errors,[]);
  console.log('PASS fresh packaged process reopened the saved connection and verified persisted SQLite rows');
} finally {
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),root);
  assert.ok(/^ConnBase-selected-[a-zA-Z0-9]+$/.test(basename(profile)));
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
