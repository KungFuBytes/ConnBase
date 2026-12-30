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
const profile=await mkdtemp(join(tmpdir(),'cb-panel-resources-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.line-chart';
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
        !options.detail.includes('example.line-chart'))throw Error('Unexpected prompt');
      const response=globalThis.nextGrant??0;
      globalThis.nextGrant=0;
      return {response};
    };
  });
  await library();
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1080,700));
}
const evidence=join(project,'release','qa','panel-resources');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  await setPicker(join(project,'examples/sdk/panel-resources.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  assert.ok(text.includes('panel:fullscreen'));
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}


const language=()=>page.getByRole('combobox',{name:'插件语言'});
const focus=()=>button('进入面板').click();
const child=host=>host.frameLocator('iframe');
const input=host=>child(host).locator('#input');
async function open(){
  const [host]=await Promise.all([desktop.context().waitForEvent('page'),button('在工作台打开面板',card(id)).click()]);
  host.setDefaultTimeout(6000);
  host.on('console',msg=>{if(msg.type()==='error')console.error(msg.text().slice(0,240));});
  await focus();
  await child(host).locator('#run:enabled').waitFor();
  return host;
}
async function permit(){
  await button('调用权限',card(id)).click();
  const perms=page.getByRole('dialog',{name:'调用权限'});
  await desktop.evaluate(()=>{globalThis.nextGrant=1;});
  await button('授权 面板全屏',perms).click();
  await button('撤销 面板全屏',perms).waitFor();
  await button('完成',perms).click();
}
const request=(host,path)=>input(host).evaluate((_,path)=>new Promise((resolve,reject)=>{
  const id='asset_'+Date.now();
  const timer=setTimeout(()=>reject(Error('no reply')),2000);
  const receive=e=>{
    if(e.source===parent && e.data?.id===id && e.data.type==='connbase.assetResult'){
      clearTimeout(timer);
      removeEventListener('message',receive);
      resolve(e.data.error?'denied':e.data.mime);
    }
  };
  addEventListener('message',receive);
  parent.postMessage({type:'connbase.readAsset',id,path},'*');
}),path);
async function expand(host){
  await child(host).locator('#expand').click();
  await host.waitForFunction(()=>document.fullscreenElement===document.querySelector('iframe'));
  assert.equal(await input(host).evaluate(()=>!!document.fullscreenElement),true);
}
let host;
try{
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  await start();
  await install();
  await card(id).getByText('行长分析',{exact:true}).first().waitFor();
  host=await open();
  const frame=child(host);
  const base=await input(host).evaluate(()=>document.baseURI);
  assert.match(base,/^cb-asset:\/\/p-[0-9a-f-]+\/$/);
  await frame.locator('header img').evaluate(img=>img.decode());
  await frame.locator('style[data-chart-css]').waitFor({state:'attached'});
  assert.equal(await frame.locator('style[data-chart-css]').evaluate(el=>!!el.sheet),true);
  assert.equal(await frame.locator('#result').evaluate(el=>getComputedStyle(el).display),'grid');
  assert.equal(await request(host,'assets/labels.json'),'application/json');
  for(const path of ['../manifest.json','assets/private.js','assets/../panel.html',base+'assets/labels.json','file:///C:/boot.ini'])
    assert.equal(await request(host,path),'denied');
  assert.equal(await input(host).evaluate(()=>typeof window.require+':'+typeof window.nexusApi),'undefined:undefined');
  const text='JSON\nConnBase\n中文\n🙂';
  await input(host).fill(text);
  await button('比较行长',frame).click();
  await frame.locator('#result strong').last().waitFor();
  const values=()=>frame.locator('#result strong').allTextContents();
  assert.deepEqual(await values(),['4','8','2','1']);
  await host.screenshot({path:join(evidence,'chart-light.png'),scale:'css'});
  await button('全屏',frame).click();
  await frame.getByText(/请先在调用权限中授权/).waitFor();
  assert.equal(await input(host).evaluate(()=>Promise.race([
    document.documentElement.requestFullscreen().then(()=>'allowed',e=>e.name),
    new Promise(resolve=>setTimeout(()=>resolve('timeout'),1000)),
  ])),'NotAllowedError');
  assert.equal(await host.evaluate(()=>!!document.fullscreenElement),false);
  assert.equal(await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isFullScreen()),false);
  console.log('PASS scoped CSS/SVG/JSON, nested dynamic import, invalid path denial and fullscreen blocked before approval');
  await library();
  await permit();
  await language().selectOption('en');
  await card(id).getByText('Line lengths',{exact:true}).first().waitFor();
  await button('在工作台打开面板',card(id)).click();
  await focus();
  await button('关闭标签页 Line lengths · 面板').waitFor();
  await frame.locator('html[lang=en]').waitFor();
  await page.locator('button[title="切换深色主题"]').click();
  await frame.locator('html[data-cb-theme="dark"]').waitFor();
  await frame.getByText('Lines shown · 4',{exact:true}).waitFor();
  assert.equal(await input(host).inputValue(),text);
  assert.deepEqual(await values(),['4','8','2','1']);
  await host.screenshot({path:join(evidence,'chart-dark.png'),scale:'css'});
  await focus();
  await expand(host);
  await desktop.evaluate(({webContents})=>{
    const active=webContents.getFocusedWebContents();
    if(!active)throw Error('no focus');
    active.sendInputEvent({type:'keyDown',keyCode:'Escape'});
    active.sendInputEvent({type:'keyUp',keyCode:'Escape'});
  });
  await host.waitForFunction(()=>!document.fullscreenElement);
  await frame.getByText('Full screen',{exact:true}).waitFor();
  assert.equal(await input(host).inputValue(),text);
  console.log('PASS live locale, theme, foreground fullscreen and Escape preserve input and chart');
  await focus();
  await expand(host);
  await page.evaluate(key=>window.nexusApi.plugins.setAccess(key,'panel:fullscreen',false),id);
  await host.waitForFunction(()=>!document.fullscreenElement);
  await button('Full screen',frame).click();
  await frame.getByText(/Allow panel fullscreen/).waitFor();
  await library();
  const [win]=await Promise.all([desktop.waitForEvent('window'),button('在独立窗口打开',card(id)).click()]);
  win.setDefaultTimeout(6500);
  await child(win).locator('#run:enabled').waitFor();
  assert.notEqual(await input(win).evaluate(()=>document.baseURI),base);
  assert.equal(await input(win).evaluate((_,other)=>new Promise(resolve=>{
    const img=new Image();
    img.onload=()=>resolve(true);
    img.onerror=()=>resolve(false);
    img.src=other+'assets/chart.svg';
  }),base),false);
  await win.close();
  await desktop.close();
  await start();
  assert.equal(await language().inputValue(),'en');
  await card(id).getByText('Line lengths',{exact:true}).first().waitFor();
  host=await open();
  assert.equal(await input(host).inputValue(),'');
  assert.notEqual(await input(host).evaluate(()=>document.baseURI),base);
  await button('Full screen',child(host)).click();
  await child(host).getByText(/Allow panel fullscreen/).waitFor();
  await library();
  await language().selectOption('zh-CN');
  await card(id).getByText('行长分析',{exact:true}).first().waitFor();
  await child(host).getByText('比较行长',{exact:true}).waitFor();
  console.log('PASS fullscreen revoke forces exit, independent sessions, persisted language and clean restart');
}catch(error){
  if(host&&!host.isClosed()){
    console.error('panel',await child(host).locator('body').innerText({timeout:700}).catch(()=>'unavailable'));
    console.error('outer fullscreen',await host.evaluate(()=>!!document.fullscreenElement));
  }
  if(page&&!page.isClosed())console.error('shell',(await page.locator('body').innerText()).slice(-390));
  throw error;
}finally{
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}
