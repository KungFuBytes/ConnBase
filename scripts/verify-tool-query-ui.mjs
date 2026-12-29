// node scripts/verify-tool-query-ui.mjs <win-unpacked/ConnBase.exe> <signed sqlite.cbp>
// Build the SDK first. Only fake the native file chooser and the answer to the OS confirmation.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import {verifyWorkbenchViews} from './verify-workbench-views-ui.mjs';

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
const profile=await mkdtemp(join(root,'ConnBase-tool-query-ui-'));
assert.equal(dirname(profile),root);
assert.equal(await realpath(profile),profile);
const database='products.sqlite';
const file=join(profile,database);
const errors=[];
let desktop,page,testingViews=false;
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
  const sample=join(project,'examples','sdk','query-data');
  const manifest=JSON.parse(await readFile(join(sample,'manifest.json'),'utf8'));
  const other=join(profile,'second-author');
  await mkdir(other);
  await writeFile(join(other,'manifest.json'),JSON.stringify({...manifest,id:'example.query-audit',author:'测试作者乙',name:'核算两行'}));
  await writeFile(join(other,'index.mjs'),`
    export function run({text}) {
      const input=JSON.parse(text);
      if(typeof process!=='undefined'||typeof require!=='undefined'||typeof fetch!=='undefined'||
        /private-pq|never-send|price|note|quotes|sqlite|localhost|验收|password/i.test(text)||
        input.kind!=='queryData'||JSON.stringify(input.columns)!=='["c1"]') throw Error('unexpected context');
      if(input.phase==='plan') {
        if(Object.keys(input).length!==4||input.rows) throw Error('unexpected plan');
        const field=input.maxRows===50?'c2':'c1';
        return {type:'json',value:{queryData:'SELECT '+field+' FROM current_table ORDER BY '+field+' ASC LIMIT 2'}};
      }
      if(input.phase!=='result'||input.rows.length!==2||input.rows.some(r=>r.length!==1)||Object.keys(input).length!==4)
        throw Error('unexpected result');
      return {type:'text',text:'两行合计 '+input.rows.reduce((n,r)=>n+Number(r[0]),0)};
    }
  `);
  async function install(folder,key,viaUi=false) {
    const archive=join(profile,key+'.cbp');
    execFileSync(process.execPath,[join(project,'dist-sdk','cli.cjs'),'pack',folder,archive],{cwd:profile,env,windowsHide:true});
    await desktop.evaluate(({dialog},file)=>{
      const open=dialog.showOpenDialog;
      dialog.showOpenDialog=async()=>{
        dialog.showOpenDialog=open;
        return {canceled:false,filePaths:[file]};
      };
    },archive);
    if(viaUi) {
      await page.getByRole('button',{name:'导入本地插件',exact:true}).click();
      const review=page.getByRole('dialog',{name:'核对工具与权限'});
      await review.getByText(key,{exact:true}).waitFor();
      const {views}=JSON.parse(await readFile(join(folder,'manifest.json'),'utf8')).extension.runtime;
      assert.equal(await review.getByText(/^(工作台标签|结果视图|任务视图) · /).count(),views.length);
      for(const {id,slot,label,source,output} of views){
        const expected=slot==='workbench'?'工作台标签 · '+label+' · '+id:
          slot==='task'?'任务视图 · '+label+' · '+id+' · '+source+' · '+output+'（每次单独确认快照）':
          '结果视图 · '+label+' · '+id+'（每次单独确认快照）';
        await review.getByText(expected,{exact:true}).waitFor();
      }
      await review.getByRole('checkbox').check();
      await review.getByRole('button',{name:'确认安装',exact:true}).click();
      await review.waitFor({state:'hidden'});
      return;
    }
    const enabled=await page.evaluate(async id=>{
      const {tools}=window.nexusApi;
      const installed=await tools.install((await tools.preview()).token);
      return installed.find(t=>t.id===id)?.enabled;
    },key);
    assert.equal(enabled,true);
  }
  await install(sample,manifest.id);
  await install(other,'example.query-audit');
  console.log('PASS installed two separately packaged QuickJS tools');
  const id=await page.evaluate(async filePath=>{
    const {connections,sql}=window.nexusApi;
    const now=new Date().toISOString();
    const cfg=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name:'插件查询验收',filePath,
      connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly:false,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    if(cfg.filePath!==filePath || cfg.type!=='sqlite') throw Error('Unexpected fixture target');
    if((await connections.connect(cfg.id)).status!=='connected') throw Error('Fixture login failed');
    const result=await sql.executeQuery(cfg.id,
      "CREATE TABLE quotes(id INTEGER PRIMARY KEY, price INTEGER, note TEXT);"+
      "INSERT INTO quotes VALUES(1,23,'private-pq'),(2,11,'never-send')",'main');
    if(result.hasError || result.results.length!==2) throw Error('Cannot prepare fixture');
    return cfg.id;
  },file);
  await page.reload();
  await page.getByLabel('搜索数据源',{exact:true}).fill('quotes');
  await page.getByRole('button',{name:/^打开 .*quotes/}).click();
  await page.getByRole('cell',{name:'private-pq',exact:true}).waitFor();
  await desktop.evaluate(({dialog})=>{
    const checks=globalThis.toolChecks={messages:[],approved:false};
    dialog.showMessageBox=async (_owner,opts)=>{
      if(opts.title!=='ConnBase · 插件权限' || opts.cancelId!==0 || opts.defaultId!==0 ||
        opts.message!=='仅本次允许工具查询以下表数据？') throw Error('unexpected confirmation');
      checks.messages.push(opts.detail);
      return {response:checks.approved?1:0};
    };
  });
  const prompts=()=>desktop.evaluate(()=>globalThis.toolChecks.messages);
  const button=name=>page.getByRole('button',{name,exact:true});
  const dialog=page.getByRole('dialog');
  page.setDefaultTimeout(12000);
  async function preview(tool=manifest.id,limit=20) {
    await button('工具快照').click();
    await dialog.getByLabel('快照内容').selectOption('query');
    await dialog.getByLabel('接收工具').selectOption(tool);
    await dialog.getByLabel('查询行数上限').selectOption(String(limit));
    await dialog.getByRole('checkbox',{name:'price',exact:true}).check();
    await button('预览只读查询').click();
    if(limit===50) {
      await dialog.getByText(/工具需要返回 queryData/).waitFor();
      return;
    }
    const statement=await dialog.getByLabel('本次只读 SQL').innerText();
    assert.match(statement,/SELECT .*price.* FROM .*quotes.* ORDER BY .*price.* (DESC LIMIT 10|ASC LIMIT 2)$/i);
    assert.doesNotMatch(statement,/private-pq|never-send|note|password/i);
    return statement;
  }
  await preview();
  await button('撤销并关闭').click();
  await dialog.waitFor({state:'hidden'});
  await preview('example.query-audit',50);
  await button('取消').click();
  assert.deepEqual(await prompts(),[]);
  console.log('PASS revoke before approval and reject out-of-scope c2');
  const statement=await preview();
  await button('确认本次授权').click();
  await dialog.getByText(/已取消本次授权/).waitFor();
  assert.equal((await prompts()).length,1);
  assert.ok((await prompts())[0].includes(statement));
  assert.equal(await dialog.getByText('23',{exact:true}).count(),0);
  await button('取消').click();
  console.log('PASS native deny produced no result');
  await desktop.evaluate(()=>{globalThis.toolChecks.approved=true;});
  await preview();
  const updated=await page.evaluate(async id=>{
    const r=await window.nexusApi.sql.executeQuery(id,'UPDATE quotes SET price=47 WHERE id=1','main');
    return !r.hasError;
  },id);
  assert.ok(updated);
  await button('确认本次授权').click();
  await dialog.getByText('抽样原值',{exact:true}).waitFor();
  await dialog.getByText('47',{exact:true}).waitFor();
  await dialog.getByText('11',{exact:true}).waitFor();
  assert.doesNotMatch(await dialog.innerText(),/private-pq|never-send|\b23\b/);
  await button('完成').click();
  await page.getByRole('cell',{name:'23',exact:true}).waitFor();
  console.log('PASS live price 47 after preview while the grid still shows 23');
  const otherStatement=await preview('example.query-audit');
  await button('确认本次授权').click();
  await dialog.getByText('两行合计 58',{exact:true}).waitFor();
  await button('完成').click();
  const approvals=await prompts();
  assert.equal(approvals.length,3);
  assert.ok(approvals[1].includes(statement) && approvals[2].includes(otherStatement));
  assert.match(approvals[2],/测试作者乙/);
  assert.doesNotMatch(approvals.join(''),/private-pq|never-send|password|\bnote\b/i);
  assert.deepEqual(errors,[]);
  console.log('PASS independent authorization, alias-only result, second author computed 58');
  testingViews=true;
  await verifyWorkbenchViews({desktop,page,project,profile,install});
  testingViews=false;
  assert.deepEqual(errors,[]);
} catch(error) {
  console.error('UI check failed:',error.message);
  throw error;
} finally {
  if(testingViews)await desktop?.evaluate(({app,BrowserWindow},expected)=>{
    if(app.getPath('userData')===expected)for(const win of BrowserWindow.getAllWindows())win.destroy();
  },profile).catch(()=>{});
  await desktop?.close();
  assert.equal(await realpath(profile),profile);
  assert.equal(dirname(profile),root);
  assert.ok(/^ConnBase-tool-query-ui-[a-zA-Z0-9]+$/.test(basename(profile)));
  await rm(profile,{recursive:true,maxRetries:8,retryDelay:400});
}
