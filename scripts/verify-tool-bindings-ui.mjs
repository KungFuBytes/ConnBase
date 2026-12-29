// node scripts/verify-tool-bindings-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp>
// Build the SDK first. Only fake the native file chooser and the answer to the OS confirmation.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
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
const profile=await mkdtemp(join(root,'ConnBase-tool-bindings-ui-'));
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
    if(!driver?.enabled || !driver.connector.profile.capabilities.includes('sql.stream-rows')) throw Error('Missing SQLite stream-rows capability');
    const {signed,sha256}=await tools.verifyPackage(driver.id,driver.version);
    return {version:driver.version,signed,sha256};
  });
  assert.equal(receipt.signed,true);
  assert.equal(receipt.sha256,digest);
  console.log('PASS isolated packaged Windows app and verified SQLite',receipt.version);

  const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
  const cli=(...args)=>execFileSync(process.execPath,[join(project,'dist-sdk','cli.cjs'),...args],
    {cwd:profile,env,windowsHide:true});
  const sample=join(profile,'sample');
  cli('init',sample,'--bound-tool');
  const spec=JSON.parse(await readFile(join(sample,'manifest.json'),'utf8'));
  const audit=join(profile,'audit');
  const other='example.pair-test';
  await mkdir(audit);
  const roles=[
    {role:'data',label:'订单',targets:['sqlite'],capabilities:['sql.schema-session','sql.stream-rows'],access:'rows'},
    {role:'test',label:'核对',targets:['sqlite'],capabilities:[],access:'summary'},
  ];
  await writeFile(join(audit,'manifest.json'),JSON.stringify({...spec,id:other,author:'独立作者',name:'核对两端',
    targets:['sqlite'],permissions:['connections:bind','data:read'],extension:{ai:false,ui:false,
      runtime:{type:'quickjs',entry:'index.mjs',bindings:roles}}}));
  await writeFile(join(audit,'index.mjs'),`
    export function run({text}) {
      const data=JSON.parse(text);
      if(/private|secret|未授权|本地样例|connectionId|password|filePath|driver[s]\\.|localhost|orders/.test(text))
        throw Error('unexpected metadata');
      if(data.connections.length!==2||data.kind!=='connections')throw Error('unexpected roles');
      const [first,second]=data.connections;
      if(first.role!=='data'||first.columns.length!==1||first.columns[0].name!=='price'||second.role!=='test'||
        second.rows||second.columns||first.rows.length!==2||first.rows.some(r=>r.length!==1)) throw Error('wider scope');
      return {type:'text',text:'两行合计 '+first.rows.reduce((n,r)=>n+Number(r[0]),0)};
    }
  `);
  const refs=[];
  for(const [source,id] of [[sample,spec.id],[audit,other]]){
    const archive=join(profile,id+'.cbp');
    cli('pack',source,archive);
    await desktop.evaluate(({dialog},file)=>{
      const open=dialog.showOpenDialog;
      dialog.showOpenDialog=async()=>{
        dialog.showOpenDialog=open;
        return {canceled:false,filePaths:[file]};
      };
    },archive);
    const item=await page.evaluate(async id=>{
      const {tools}=window.nexusApi;
      const installed=await tools.install((await tools.preview()).token);
      return installed.find(t=>t.id===id);
    },id);
    assert.ok(item.enabled);
    refs.push({id,version:item.version,scriptHash:item.scriptHash});
  }
  const secondFile=join(profile,'verify.sqlite');
  for(const target of [file,secondFile]) {
    const db=new DatabaseSync(target);
    try {
      db.exec("CREATE TABLE archive(id INTEGER PRIMARY KEY,price INTEGER NOT NULL);"+
        "CREATE TABLE orders(id INTEGER PRIMARY KEY,price INTEGER NOT NULL,private_note TEXT);"+
        "INSERT INTO orders VALUES(1,18,'secret'),(2,24,'未授权');");
    } finally {db.close();}
  }
  await page.reload();
  page.setDefaultTimeout(11000);
  const button=(name,root=page)=>root.getByRole('button',{name,exact:true});
  const get=(label,root=page)=>root.getByLabel(label,{exact:true});
  const select=async(role)=>{
    const field=get(role+' · 数据表');
    await field.locator('option').filter({hasText:'orders'}).first().waitFor({state:'attached'});
    const option=await field.locator('option').filter({hasText:'orders'}).getAttribute('value');
    assert.equal(JSON.parse(option).table,'orders');
    assert.equal(JSON.parse(option).database,database);
    await field.selectOption(option);
    await page.getByRole('checkbox',{name:'price',exact:true}).check();
  };
  const create=async(role,name,path)=>{
    await button('新建'+role+'连接').click();
    const form=page.getByRole('dialog');
    const driver=form.getByRole('combobox').first();
    if(await driver.count())assert.doesNotMatch(await driver.innerText(),/MongoDB|Redis/);
    await get('连接名称',form).fill(name);
    await form.getByPlaceholder(/:memory:/).fill(path);
    await button('测试连接',form).click();
    await form.getByText(/测试通过|连接成功|测试成功/).first().waitFor();
    await button('保存并连接',form).click();
    await form.waitFor({state:'hidden'});
    const config=await page.evaluate(async name=>(await window.nexusApi.connections.list()).connections.find(c=>c.name===name),name);
    assert.equal(config.filePath,path);
    return config.id;
  };
  const grants=ref=>page.evaluate(ref=>window.nexusApi.plugins.listBindings(ref),ref);
  const pick=async id=>page.locator('#qs-select').selectOption(id);
  await desktop.evaluate(({dialog})=>{
    const checks=globalThis.bindChecks={approved:false,messages:[]};
    dialog.showMessageBox=async (_owner,opts)=>{
      if(opts.title!=='ConnBase · 插件权限'||opts.cancelId!==0||opts.defaultId!==0||
        opts.message!=='允许工具使用这个连接？')throw Error('unrelated confirmation');
      checks.messages.push(opts.detail);
      return {response:checks.approved?1:0};
    };
  });
  await button('扩展中心').click();
  const driverRow=page.locator('[data-plugin="drivers.sqlite"]');
  const pairRow=page.locator('[data-plugin="'+other+'"]');
  await button('停用',driverRow).click();
  await pairRow.getByRole('button',{name:/启用 .* · 订单/}).waitFor();
  assert.equal(await button('打开',pairRow).count(),0);
  await pairRow.getByRole('button',{name:/启用 .* · 订单/}).click();
  await button('启用',driverRow).click();
  await button('返回原任务').click();
  await button('打开',pairRow).waitFor();
  console.log('PASS disabled connector blocks the tool, resolve dependency and return to the same task');
  await button('工具箱').click();
  if(!await page.locator('#qs-select').count())await button('连接与独立工具').click();
  await pick(spec.id);
  await button('新建来源连接').waitFor();
  assert.ok(await button('运行').isDisabled());
  console.log('PASS two independent authors installed, tool requires its declared provider');
  const name='本地样例甲';
  const id=await create('来源',name,file);
  await select('来源');
  await button('授权来源').click();
  await page.getByText(/已取消连接授权/).first().waitFor();
  assert.deepEqual(await grants(refs[0]),[]);
  assert.ok(await button('运行').isDisabled());
  await desktop.evaluate(()=>{globalThis.bindChecks.approved=true;});
  await button('授权来源').click();
  await button('撤销来源授权').waitFor();
  await button('运行').click();
  const output=page.getByRole('table',{name:'插件输出'});
  await output.getByText('price',{exact:true}).waitFor();
  assert.doesNotMatch(await output.innerText(),/18|24|private_note|secret/);
  console.log('PASS create, test, connect, decline, approve and receive schema only');
  const tableMenu=async (table,keyboard=false)=>{
    await button('工作台').click();
    await get('搜索数据源').fill(table);
    const opener=page.getByRole('button',{name:new RegExp('^打开 .*'+table+'$')}).first();
    if(keyboard)await opener.press('Shift+F10');
    else await opener.click({button:'right'});
    const menu=page.getByRole('menu',{name:'对象操作'});
    await menu.waitFor();
    assert.equal(await menu.getByRole('menuitem',{name:'核对两端 · 核对'}).count(),0);
    return menu;
  };
  const firstMenu=await tableMenu('orders',true);
  await firstMenu.getByRole('menuitem',{name:'连接字段核对 · 来源',exact:true}).click();
  await button('撤销来源授权').waitFor();
  await button('运行').click();
  await output.getByText('price',{exact:true}).waitFor();
  const nextMenu=await tableMenu('archive');
  await nextMenu.getByRole('menuitem',{name:'连接字段核对 · 来源',exact:true}).click();
  await page.getByText(/当前入口与已授权/).first().waitFor();
  assert.ok(await button('运行').isDisabled());
  await button('撤销来源授权').click();
  await get('来源 · 数据表').waitFor();
  assert.equal(JSON.parse(await get('来源 · 数据表').inputValue()).table,'archive');
  await page.getByRole('checkbox',{name:'price',exact:true}).waitFor();
  assert.equal(await page.getByRole('checkbox',{name:'price',exact:true}).isChecked(),false);
  assert.ok(await button('运行').isDisabled());
  await page.getByRole('checkbox',{name:'price',exact:true}).check();
  await button('授权来源').click();
  await button('撤销来源授权').waitFor();
  assert.equal((await grants(refs[0]))[0].selection.table,'archive');
  console.log('PASS table menu by keyboard and mouse, no implicit grant or selection across tables');
  await button('工作台').click();
  await get('搜索数据源').fill('');
  await page.getByText(name,{exact:true}).first().click({button:'right'});
  await button('核对两端 · 订单',page.locator('.ct-menu')).click();
  await get('订单 · 连接').waitFor();
  assert.equal(await get('订单 · 连接').inputValue(),id);
  assert.deepEqual(await grants(refs[1]),[]);
  await select('订单');
  await button('授权订单').click();
  await button('撤销订单授权').waitFor();
  assert.ok(await button('运行').isDisabled());
  const second=await create('核对','本地样例乙',secondFile);
  await button('授权核对').click();
  await button('撤销核对授权').waitFor();
  const codes=await grants(refs[1]);
  assert.deepEqual(codes.map(g=>g.connectionId),[id,second]);
  const rejected=async (ref,tokens)=>page.evaluate(async ({tool,tokens})=>{
    const {plugins}=window.nexusApi;
    const req={tool,tokens,text:'',requestId:crypto.randomUUID()};
    try{await plugins.runBound(req);return false;}catch{return true;}
  },{tool:ref,tokens});
  const tokens=codes.map(g=>g.token);
  assert.ok(await rejected(refs[0],tokens));
  await button('运行').click();
  await page.getByText('两行合计 42',{exact:true}).waitFor();
  const details=await desktop.evaluate(()=>globalThis.bindChecks.messages);
  assert.equal(details.length,5);
  assert.match(details[3],/SELECT .*price.* FROM .*orders.*LIMIT 20/);
  assert.doesNotMatch(details.join(''),/private_note|secret|未授权|localhost|password/);
  console.log('PASS context menu, no inherited access, two live connections and selected values only');
  const review=async connection=>{
    await button('工作台').click();
    await get('搜索数据源').fill('');
    await page.getByText(connection,{exact:true}).first().click({button:'right'});
    await button('本连接工具授权',page.locator('.ct-menu')).click();
    const modal=page.getByRole('dialog',{name:'本连接工具授权',exact:true});
    await modal.getByRole('listitem').first().waitFor();
    return modal;
  };
  const firstReview=await review(name);
  assert.equal(await firstReview.getByRole('listitem').count(),2);
  const body=await firstReview.innerText();
  for(const field of ['连接字段核对','核对两端','archive','orders','price','最多 20 行',refs[0].id,refs[1].id]) {
    assert.ok(body.includes(field),field);
  }
  assert.doesNotMatch(body,/private_note|secret|未授权|localhost|password|本地样例乙|仅连接摘要/);
  assert.ok(!body.includes(tokens[0]));
  await firstReview.press('Escape');
  await firstReview.waitFor({state:'hidden'});
  console.log('PASS per-connection review shows two independent tools, columns and row bound, no credentials or other grants');
  await button('工作台').click();
  await page.getByText('本地样例乙',{exact:true}).first().click({button:'right'});
  await button('核对两端 · 订单',page.locator('.ct-menu')).click();
  await page.getByText(/当前入口与已授权连接或数据表不同/).first().waitFor();
  assert.ok(await button('运行').isDisabled());
  assert.equal(await get('订单 · 连接').inputValue(),id);
  console.log('PASS opening the same role from another connection cannot run with the previous grant');
  await button('撤销订单授权').click();
  await get('订单 · 数据表').waitFor();
  assert.equal(await get('订单 · 数据表').inputValue(),'');
  assert.equal(await page.getByText('两行合计 42',{exact:true}).count(),0);
  assert.ok(await button('运行').isDisabled());
  assert.ok(await rejected(refs[1],tokens));
  assert.deepEqual((await grants(refs[1])).map(g=>g.connectionId),[second]);
  assert.equal((await grants(refs[0])).length,1);
  await page.evaluate(async id=>{
    const {connections}=window.nexusApi;
    await connections.disconnect(id);
    if((await connections.connect(id)).status!=='connected')throw Error('failed to reconnect');
  },id);
  assert.deepEqual(await grants(refs[0]),[]);
  assert.equal((await grants(refs[1])).length,1);
  const remaining=await review('本地样例乙');
  assert.equal(await remaining.getByRole('listitem').count(),1);
  assert.match(await remaining.innerText(),/仅连接摘要/);
  assert.doesNotMatch(await remaining.innerText(),/archive|price|orders|本地样例甲/);
  await button('撤销授权',remaining).click();
  await remaining.getByText('本连接暂无工具授权。',{exact:true}).waitFor();
  assert.deepEqual(await grants(refs[1]),[]);
  await button('完成',remaining).click();
  await remaining.waitFor({state:'hidden'});
  console.log('PASS scoped withdrawal from connection, summary grant removed and empty state displayed');
  assert.deepEqual(errors,[]);
  console.log('PASS selective revocation, stale tokens denied after reconnect, other grant intact');
} catch(error) {
  if(page && !page.isClosed()) console.log('Fixture feedback',await page.getByRole('alert').allTextContents());
  throw error;
} finally {
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),root);
  assert.ok(/^ConnBase-tool-bindings-ui-[a-zA-Z0-9]+$/.test(basename(profile)));
  await rm(profile,{recursive:true,maxRetries:5,retryDelay:400});
}
