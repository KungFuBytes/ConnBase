// Test a packaged desktop or development build with an offline, disposable user profile.
import {strict as assert} from 'node:assert';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const profile=await mkdtemp(join(tmpdir(),'cb-panel-workspace-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.workspace-notes';
let desktop,page;
const button=(name,root=page)=>root.getByRole('button',{name,exact:true});
const card=key=>page.locator('[data-plugin="'+key+'"]');
async function library(){
  await button('扩展中心').click();
  await page.getByRole('button',{name:/^已安装/}).click();
}
async function start(){
  desktop=await _electron.launch({executablePath,cwd:project,env,timeout:35000,
    args:['--user-data-dir='+profile,...(exe?[]:[project])]});
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  await desktop.evaluate(()=>{globalThis.fetch=async()=>{throw Error('offline');};});
  page=await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(10000);
  await page.context().setOffline(true);
  await desktop.evaluate(({dialog})=>{
    // Accept only the next expected sandbox permission prompt.
    dialog.showMessageBox=async(...args)=>{
      const options=args.at(-1);
      if(options.title!=='ConnBase · 插件权限' || options.defaultId!==0 || options.cancelId!==0 ||
        !options.detail.includes('example.workspace-notes'))throw Error('Unexpected prompt');
      const response=globalThis.nextGrant??0;
      globalThis.nextGrant=0;
      return {response};
    };
  });
  await library();
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1080,700));
}
const evidence=join(project,'release','qa','workspace');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  await setPicker(join(project,'examples/sdk/workspace.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  for(const service of ['workspace:tabs','workspace:files','workspace:floating'])assert.ok(text.includes(service));
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}

async function permit(service,name,enabled,accept=true){
  await button('调用权限',card(id)).click();
  const perms=page.getByRole('dialog',{name:'调用权限'});
  await desktop.evaluate((_,yes)=>{globalThis.nextGrant=yes?1:0;},enabled&&accept);
  await button((enabled?'授权':'撤销')+' '+name,perms).click();
  await button((enabled&&accept?'撤销':'授权')+' '+name,perms).waitFor();
  await button('完成',perms).click();
  const grants=await page.evaluate(key=>window.nexusApi.plugins.getAccess(key),id);
  assert.deepEqual([grants.ai,grants.cli,grants.mcp],[false,false,false]);
  assert.equal(grants['workspace:'+service],enabled&&accept);
}

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const focus=async()=>{
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(w=>!w.isAlwaysOnTop()).focus());
  await button('进入面板').click();
};
const frame=host=>host.frameLocator('iframe');
const note=host=>frame(host).locator('#note');
const status=(host,text)=>frame(host).locator('output').filter({hasText:text}).waitFor({timeout:4500});
const click=async(host,name)=>{
  await sleep(350);
  await button(name,frame(host)).click();
};
const closeTab=label=>button('关闭标签页 '+label);
const current=async()=>{
  const host=await desktop.context().waitForEvent('page',{timeout:8000});
  host.setDefaultTimeout(6500);
  await note(host).waitFor();
  return host;
};
async function open(){
  const [host]=await Promise.all([current(),button('在工作台打开面板',card(id)).click()]);
  await focus();
  return host;
}
const widgets=()=>desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()
  .filter(w=>w.isAlwaysOnTop()).map(w=>w.getBounds()));
const cursor=point=>desktop.evaluate(({screen},p)=>{
  globalThis.fixturePoint=p;
  screen.getCursorScreenPoint=()=>globalThis.fixturePoint;
},point);
const pin=async host=>{
  const [win]=await Promise.all([current(),click(host,'置顶便笺')]);
  await button('关闭浮窗',win).waitFor();
  return win;
};
let root;
try{
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  await start();
  await install();
  await permit('tabs','工作台标签',true,false);
  root=await open();
  const mainLabel='工作便笺 · 面板';
  const input='修订记录\n核对目录权限';
  await note(root).fill(input);
  await click(root,'打开统计标签');
  await status(root,'授权工作台标签');
  await click(root,'置顶便笺');
  await status(root,'授权置顶浮窗');
  await click(root,'文件服务');
  await status(root,'授权打开文件服务');
  assert.deepEqual(await widgets(),[]);
  await library();
  for(const [service,name] of [['tabs','工作台标签'],['floating','置顶浮窗'],['files','打开文件服务']])
    await permit(service,name,true);
  await button('在工作台打开面板',card(id)).click();
  await focus();
  assert.equal(await note(root).inputValue(),input);
  console.log('PASS packaged manifest, three independent grants, denial and original tab retained');
  await frame(root).locator('#title').fill('草稿 2');
  await click(root,'应用标题');
  await closeTab('工作便笺 · 草稿 2').waitFor();
  await status(root,'当前标题为「工作便笺 · 草稿 2」');
  await click(root,'还原标题');
  await closeTab(mainLabel).waitFor();
  const [child]=await Promise.all([current(),click(root,'打开统计标签')]);
  await focus();
  await closeTab('工作便笺 · 字符统计').waitFor();
  assert.equal(await note(child).inputValue(),input);
  await note(child).fill('保留编辑');
  await click(child,'回到便笺');
  await focus();
  assert.equal(await note(root).inputValue(),input);
  await click(root,'打开统计标签');
  await focus();
  assert.equal(await note(child).inputValue(),'保留编辑');
  assert.equal(await page.locator('[data-panel-slot="'+id+'"]').count(),2);
  await click(child,'关闭当前');
  await closeTab('工作便笺 · 字符统计').waitFor({state:'hidden'});
  await focus();
  await click(root,'打开脚本工作台');
  await closeTab('字符统计').click();
  await focus();
  console.log('PASS set/get/reset title, isolated declared panel, retained drafts, close self, script workbench');
  await click(root,'文件服务');
  const chooser=page.getByRole('dialog',{name:'选择文件服务'});
  await chooser.getByText(/请先连接提供文件服务的连接器/).waitFor();
  await chooser.screenshot({path:join(evidence,'chooser.png')});
  await page.keyboard.press('Escape');
  await chooser.waitFor({state:'hidden'});
  await focus();
  await root.screenshot({path:join(evidence,'notes-light.png')});
  const widget=await pin(root);
  assert.equal(await note(widget).inputValue(),input);
  await note(widget).fill('单独编辑');
  assert.equal((await widgets()).length,1);
  await focus();
  await click(root,'置顶便笺');
  await status(root,'保留原有内容');
  assert.equal(await note(widget).inputValue(),'单独编辑');
  assert.equal((await widgets()).length,1);
  await click(widget,'放大');
  await button('还原',frame(widget)).waitFor();
  assert.equal((await widgets())[0].width,580);
  await click(widget,'还原');
  await button('放大',frame(widget)).waitFor();
  await click(widget,'文件服务');
  await chooser.waitFor();
  await page.keyboard.press('Escape');
  await chooser.waitFor({state:'hidden'});
  await page.locator('button[title="切换深色主题"]').click();
  await frame(widget).locator('html[data-cb-theme="dark"]').waitFor();
  await widget.locator('html[data-cb-theme="dark"]').waitFor();
  assert.equal(await note(widget).inputValue(),'单独编辑');
  await widget.screenshot({path:join(evidence,'floating-dark.png')});
  await focus();
  await frame(root).locator('#view').selectOption('lines');
  const second=await pin(root);
  assert.equal((await widgets()).length,2);
  await click(second,'关闭当前');
  await button('关闭浮窗',second).waitFor({state:'hidden'}).catch(()=>assert.ok(second.isClosed()));
  assert.equal((await widgets()).length,1);
  console.log('PASS singleton per entry, sizing, light/dark, host file chooser from tab and widget, close self');
  // Simulate native cursor samples, without moving the operator's mouse. Window movement and timers are real.
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(w=>w.isAlwaysOnTop()).focus());
  const area=await desktop.evaluate(({screen,BrowserWindow})=>
    screen.getDisplayMatching(BrowserWindow.getAllWindows().find(w=>w.isAlwaysOnTop()).getBounds()).workArea);
  const [initial]=await widgets();
  await cursor({x:initial.x+40,y:initial.y+14});
  await widget.mouse.move(40,14);
  await widget.mouse.down();
  await sleep(100);
  await cursor({x:area.x,y:area.y+95});
  await sleep(100);
  await widget.mouse.up();
  await sleep(200);
  const [snap]=await widgets();
  assert.equal(snap.x,area.x);
  assert.equal(snap.y,area.y+81);
  await cursor({x:area.x+area.width-10,y:area.y+area.height-20});
  await sleep(3050);
  assert.equal((await widgets())[0].x,area.x+8-snap.width);
  await cursor({x:area.x+3,y:snap.y+10});
  await sleep(250);
  assert.deepEqual((await widgets())[0],snap);
  await button('关闭浮窗',widget).click();
  await sleep(200);
  assert.equal((await widgets()).length,0);
  await desktop.close();
  await start();
  root=await open();
  assert.equal(await note(root).inputValue(),'');
  const restored=await pin(root);
  assert.deepEqual((await widgets())[0],snap);
  assert.equal(await note(restored).inputValue(),'');
  await click(restored,'回到便笺');
  await focus();
  await click(root,'关闭全部浮窗');
  await status(root,'已关闭浮窗');
  assert.equal((await widgets()).length,0);
  await pin(root);
  await focus();
  await library();
  await permit('floating','置顶浮窗',false);
  assert.equal((await widgets()).length,0);
  await button('在工作台打开面板',card(id)).click();
  await focus();
  await Promise.all([current(),click(root,'打开统计标签')]);
  await focus();
  await library();
  await permit('tabs','工作台标签',false);
  await button('在工作台打开面板',card(id)).click();
  await focus();
  assert.equal(await page.locator('[data-panel-slot="'+id+'"]').count(),1);
  await click(root,'打开统计标签');
  await status(root,'授权工作台标签');
  console.log('PASS native drag, edge dock/reveal, restart geometry only, close all and grant revocation');
}catch(error){
  console.error(String(error).slice(0,450));
  console.error((await page.locator('body').innerText()).slice(0,250));
  await page.screenshot({path:join(evidence,'failure.png')});
  for(const p of desktop?.context().pages()??[]){
    try{
      const status=await frame(p).locator('output').innerText({timeout:200});
      console.error('panel status:',status);
    }catch{/* shell or closing page */}
  }
  throw error;
}finally{
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}
