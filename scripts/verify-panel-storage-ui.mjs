// Test a packaged desktop or development build with an offline, disposable user profile.
import {strict as assert} from 'node:assert';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const profile=await mkdtemp(join(tmpdir(),'cb-panel-settings-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.json-indent', other='example.second-panel';
let desktop,page;
const button=(name,root=page)=>root.getByRole('button',{name,exact:true});
const card=key=>page.locator('[data-plugin="'+key+'"]');
async function library(){
  await button('扩展中心').click();
  await page.getByRole('region',{name:'已安装插件',exact:true}).waitFor();
}
async function start(home=profile){
  desktop=await _electron.launch({executablePath,cwd:project,env,timeout:35000,
    args:['--user-data-dir='+home,...(exe?[]:[project])]});
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(home));
  await desktop.evaluate(()=>{globalThis.fetch=async()=>{throw Error('offline');};});
  page=await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(10000);
  await page.context().setOffline(true);
  await library();
}
async function install(key,reuse=false){
  const dir=join(profile,key),path=dir+'.cbp';
  const cli=(...args)=>execFileSync(process.execPath,[join(project,'dist-sdk','cli.cjs'),...args],
    {env,cwd:profile,windowsHide:true});
  if(!reuse){
    cli('init',dir,'--panel-state');
    if(key!==id){
      const manifest=join(dir,'manifest.json');
      const spec=JSON.parse(await readFile(manifest,'utf8'));
      await writeFile(manifest,JSON.stringify({...spec,id:key,name:'另一个面板'}));
    }
    cli('pack',dir,path);
  }
  await desktop.evaluate(({dialog},file)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
  },path);
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(key,{exact:true}).waitFor();
  assert.match(await preview.innerText(),/storage:local/);
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(key).waitFor();
}
async function permission(key,grant,accept=true){
  await desktop.evaluate(({dialog},accept)=>{
    dialog.showMessageBox=async(_owner,opts)=>({
      response:accept && opts.message==='允许插件在本机保存面板设置？'?1:0,checkboxChecked:false
    });
  },accept);
  await button('调用权限',card(key)).click();
  const dialog=page.getByRole('dialog',{name:'调用权限'});
  await button((grant?'授权':'撤销')+' 面板存储',dialog).click();
  const enabled=grant && accept;
  await button((enabled?'撤销':'授权')+' 面板存储',dialog).waitFor();
  await button('完成',dialog).click();
  const state=await page.evaluate(key=>window.nexusApi.plugins.getAccess(key),key);
  assert.equal(state['storage:local'],enabled);
  assert.deepEqual([state.ai,state.mcp,state.cli],[false,false,false]);
}
async function open(key){
  const panel=desktop.context().waitForEvent('page',{timeout:10000});
  await button('在工作台打开面板',card(key)).click();
  const child=await panel;
  child.setDefaultTimeout(9000);
  const frame=child.frameLocator('iframe');
  const width=frame.getByLabel('缩进宽度',{exact:true});
  await width.waitFor();
  return {frame,width};
}
async function checkSetting(frame,write=false){
  return frame.locator('body').evaluate((_,write)=>new Promise(resolve=>{
    const listen=event=>{
      if(event.source!==parent || event.data?.type!=='connbase.storageResult' || event.data.id!=='check-setting')return;
      window.removeEventListener('message',listen);
      resolve(event.data);
    };
    window.addEventListener('message',listen);
    const data=write?{op:'set',value:'4'}:{op:'get'};
    parent.postMessage({type:'connbase.storage',id:'check-setting',key:'indent',...data},'*');
    setTimeout(()=>resolve(null),3000);
  }),write);
}
async function migrate(){
  const copy=join(profile,'copy'),file=join(profile,'export.cbsync');
  const evidence=resolve(process.env.CONNBASE_TEST_EVIDENCE||join(project,'release','qa','model-sync'));
  const phrase=randomUUID(),secret=randomUUID(),otherSecret=randomUUID();
  const source='https://models.example.test/v1',target='https://local.example.test/v1';
  await mkdir(copy);
  await mkdir(evidence,{recursive:true});
  for(const [home,baseUrl,apiKey] of [[profile,source,secret],[copy,target,otherSecret]]){
    const model={id:randomUUID(),name:'测试服务',kind:'openai-compatible',model:'qa-only',baseUrl,apiKey,
      temperature:0.3,maxTokens:1024};
    offlineProfile.createOfflineProfile(home,{profiles:[model],activeProfileId:model.id,permissionMode:'ask'});
  }
  const dialog=()=>page.getByRole('dialog');
  const check=name=>dialog().getByRole('checkbox',{name});
  const field=name=>dialog().getByLabel(name,{exact:true});
  const click=name=>button(name).click();
  const config=()=>page.evaluate(()=>window.nexusApi.agent.getConfig());
  function privateOnly(data){
    for(const s of [secret,otherSecret,phrase])assert.ok(!JSON.stringify(data).includes(s));
  }
  async function shot(name){
    privateOnly(await dialog().innerText());
    assert.ok(await dialog().evaluate(el=>el.scrollWidth<=el.clientWidth+2&&el.getBoundingClientRect().bottom<=innerHeight));
    await dialog().screenshot({path:join(evidence,name+'.png'),animations:'disabled',scale:'css'});
  }
  async function native(approve){
    await desktop.evaluate(({dialog,BrowserWindow},{approve,file})=>{
      BrowserWindow.getAllWindows()[0].setSize(960,600);
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
      dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
      dialog.showMessageBox=async(_owner,o)=>{
        if(o.title!=='确认工作台同步'||o.defaultId!==0||o.cancelId!==0||
          !o.message.includes('1 项登录凭据')||!o.message.includes('1 项面板设置'))throw Error('Unexpected confirmation');
        return {response:approve?1:0,checkboxChecked:false};
      };
    },{approve,file});
  }
  async function preview(name){
    await click(name);
    const alert=dialog().getByRole('alert');
    await button('返回修改').or(alert).first().waitFor();
    if(await alert.count())throw Error(await alert.innerText());
    assert.ok(await button('返回修改').evaluate(el=>el===document.activeElement));
  }
  async function receive(){
    await native(true);
    await click('同步工作台');
    await field('操作').selectOption('receive');
    await field('同步口令').fill(phrase);
    await preview('选择文件并预览');
    await click('选择恢复内容');
  }
  async function select(){
    await dialog().locator('summary').filter({hasText:'登录凭据'}).click();
    const key=check(/测试服务 · API Key/),panel=check(/indent/);
    assert.ok(!await key.isChecked()&&!await panel.isChecked());
    await key.focus();
    await page.keyboard.press('Space');
    await panel.check();
    assert.ok(await key.isChecked()&&await panel.isChecked());
    await panel.evaluate(el=>el.scrollIntoView({block:'center'}));
  }
  async function set(value){
    const p=await open(id);
    await p.width.selectOption(value);
    await button('保存设置',p.frame).click();
    await p.frame.getByText('已保存缩进宽度').waitFor();
  }
  await start();
  await install(id);
  await permission(id,true);
  await set('4');
  await desktop.close();
  await start();
  await native(false);
  await page.locator('button[title="切换深色主题"]').click();
  await click('同步工作台');
  await field('同步口令').fill(phrase);
  await field('再次输入同步口令').fill(phrase);
  await click('选择保存内容');
  await click('清空连接');
  await click('清空界面设置');
  const model=check(/测试服务/);
  assert.ok(!await model.isChecked());
  await model.check();
  await select();
  await shot('send-dark');
  await click('使用所选内容');
  await preview('选择文件并预览');
  await click('确认保存');
  await dialog().getByText(/已取消敏感内容/).waitFor();
  await assert.rejects(readFile(file),{code:'ENOENT'});
  await native(true);
  await preview('选择文件并预览');
  await click('确认保存');
  await dialog().waitFor({state:'hidden'});
  const raw=await readFile(file,'utf8');
  privateOnly(raw);
  assert.equal(JSON.parse(raw).version,4);
  assert.ok(!raw.includes(source)&&!raw.includes(id));
  console.log('PASS dark theme, keyboard, opt-in model/key/panel, native denial and encrypted save');
  await desktop.close();
  await start(copy);
  const before=await config();
  privateOnly(before);
  await install(id,true);
  await receive();
  assert.ok(await check(/indent/).isDisabled());
  await check(/indent/).scrollIntoViewIfNeeded();
  await shot('needs-grant');
  await click('放弃修改');
  await click('取消');
  await library();
  await permission(id,true);
  await set('2');
  console.log('PASS matching package without permission disabled, user granted separately and saved local value');
  await desktop.close();
  await start(copy);
  await receive();
  await select();
  await click('更新预览');
  await dialog().getByText(/将替换 1 项本机面板设置/).scrollIntoViewIfNeeded();
  await shot('restore-light');
  await click('确认恢复');
  await dialog().waitFor({state:'hidden'});
  async function restored(){
    const after=await config();
    privateOnly(after);
    assert.equal(after.profiles.length,before.profiles.length+1);
    assert.equal(after.activeProfileId,before.activeProfileId);
    assert.ok(after.offlineMode&&after.permissionMode==='ask');
    const local=after.profiles.find(p=>p.id===after.activeProfileId);
    const imported=after.profiles.find(p=>p.baseUrl===source);
    assert.ok(local?.savedApiKey&&local.baseUrl===target&&local.name==='测试服务');
    assert.ok(imported?.savedApiKey&&imported.name!==local.name);
    assert.ok(!local.apiKey&&!imported.apiKey);
  }
  await restored();
  await desktop.close();
  privateOnly(await readFile(join(copy,'nexusdb-agent.json'),'utf8'));
  await start(copy);
  await restored();
  const p=await open(id);
  await p.frame.getByText('已恢复缩进宽度').waitFor();
  assert.equal(await p.width.inputValue(),'4');
  await library();
  await permission(id,false);
  await page.waitForFunction(()=>document.querySelector('[data-panel-slot]')?.textContent.includes('面板已关闭'));
  console.log('PASS restored key and model copy without changing active model, replaced selected setting after restart, revoke closed panel');
}

async function complete(){
  offlineProfile.createOfflineProfile(profile);
  await start();
  await install(id);
  await install(other);
  await permission(id,true,false);
  const first=await open(id);
  await first.frame.getByText('请先授权面板存储',{exact:true}).waitFor();
  await first.width.selectOption('4');
  await first.frame.getByLabel('输入 JSON').fill('{"test":42}');
  await button('格式化',first.frame).click();
  await first.frame.getByText('格式化完成').waitFor();
  assert.equal(await first.frame.getByLabel('格式化结果').inputValue(),'{\n    "test": 42\n}');
  await library();
  await permission(id,true);
  await button('在工作台打开面板',card(id)).click();
  await button('保存设置',first.frame).click();
  await first.frame.getByText('已保存缩进宽度').waitFor();
  const folder=join(profile,'panel-state');
  const paths=await readdir(folder);
  assert.equal(paths.length,1);
  assert.match(paths[0],/^[0-9a-f]{64}\.json$/);
  const file=join(folder,paths[0]);
  assert.equal(typeof JSON.parse(await readFile(file,'utf8')),'string');
  assert.equal((await checkSetting(first.frame)).value,'4');
  await library();
  await permission(other,true);
  const second=await open(other);
  assert.ok((await checkSetting(first.frame)).error);
  await second.frame.getByText('只保存缩进宽度，不保存输入和输出。').waitFor();
  assert.equal(await second.width.inputValue(),'2');
  await button('保存设置',second.frame).click();
  await second.frame.getByText('已保存缩进宽度').waitFor();
  console.log('PASS native deny, separate grant, text processing and two independent panel settings');
  await desktop.close();
  await start();
  const restored=await open(id);
  await restored.frame.getByText('已恢复缩进宽度').waitFor();
  assert.equal(await restored.width.inputValue(),'4');
  assert.equal(await restored.frame.getByLabel('输入 JSON').inputValue(),'');
  assert.equal(await restored.frame.getByLabel('格式化结果').inputValue(),'');
  await library();
  await permission(id,false);
  await page.waitForFunction(()=>document.querySelector('[data-panel-slot]')?.textContent.includes('面板已关闭'));
  await button('在工作台打开面板',card(id)).click();
  const reopened=desktop.context().waitForEvent('page',{timeout:10000});
  await button('重新打开').click();
  const guest=(await reopened).frameLocator('iframe');
  await guest.getByText('请先授权面板存储',{exact:true}).waitFor();
  await library();
  await permission(id,true);
  const [independent]=await Promise.all([desktop.waitForEvent('window'),button('在独立窗口打开',card(id)).click()]);
  const detached=independent.frameLocator('iframe');
  await detached.getByText('已恢复缩进宽度').waitFor({timeout:10000});
  assert.equal(await detached.getByLabel('缩进宽度').inputValue(),'4');
  await button('删除设置',detached).click();
  await detached.getByText('已删除设置').waitFor();
  assert.equal((await checkSetting(detached)).value,null);
  await independent.close();
  console.log('PASS persisted setting only, revoke closes guest, fresh grant and detached panel deletion');
  await desktop.close();
  await start();
  const remaining=await open(other);
  await remaining.frame.getByText('已恢复缩进宽度').waitFor();
  assert.equal(await remaining.width.inputValue(),'2');
  await library();
  const clean=await open(id);
  assert.equal(await clean.width.inputValue(),'2');
  await button('保存设置',clean.frame).click();
  await clean.frame.getByText('已保存缩进宽度').waitFor();
  console.log('PASS a second restart kept the other package independent');
  await desktop.close();
  const malformed='{"version":0}';
  await writeFile(file,malformed);
  await start();
  const broken=await open(id);
  await broken.frame.getByText(/无法读取面板设置/).waitFor();
  assert.match((await checkSetting(broken.frame,true)).error,/已保留原文件/);
  assert.equal(await readFile(file,'utf8'),malformed);
  console.log('PASS inactive panel denied and invalid settings survived restart and attempted write');
}
try{
  if(process.argv.includes('--sync'))await migrate();
  else await complete();
} finally {
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}
