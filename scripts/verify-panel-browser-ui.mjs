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
const profile=await mkdtemp(join(tmpdir(),'cb-panel-browser-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.project-links',github='https://github.com',gitee='https://gitee.com';
let desktop,page;
const button=(name,root=page)=>root.getByRole('button',{name,exact:true});
const card=key=>page.locator('[data-plugin="'+key+'"]');
async function library(){
  await button('扩展中心').click();
  await page.getByRole('region',{name:'已安装插件',exact:true}).waitFor();
}
async function start(){
  desktop=await _electron.launch({executablePath,cwd:project,env,timeout:35000,
    args:['--user-data-dir='+profile,...(exe?[]:[project])]});
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  await desktop.evaluate(()=>{globalThis.fetch=async()=>{throw Error('offline');};});
  page=await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(10000);
  await page.context().setOffline(true);
  await library();
}
const evidence=join(project,'release','qa','browser');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  await setPicker(join(project,'examples/sdk/browser.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  for(const site of [github,gitee])assert.ok(text.includes('browser:'+site));
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}


async function open(){
  await button('在工作台打开面板',card(id)).click();
  await page.locator('[data-panel-slot="'+id+'"]').waitFor();
  const end=Date.now()+7000;
  while(Date.now()<end){
    const ready=await desktop.evaluate(({BrowserWindow,WebContentsView})=>
      BrowserWindow.getAllWindows()[0].contentView.children.some(v=>v instanceof WebContentsView && v.getVisible()));
    if(ready){
      await button('进入面板').click();
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,40));
  }
  throw Error('Expected visible browser panel');
}

// Simulate only the OS handoff and the library permission prompt. The link confirmation is real.
async function isolate(){
  await desktop.evaluate(({dialog,shell,BrowserWindow})=>{
    BrowserWindow.getAllWindows()[0].setSize(1024,660);
    const state=globalThis.linksFixture={allow:false,opened:[],fail:false};
    shell.openExternal=async url=>{
      if(state.fail)throw Error('private failure '+url);
      state.opened.push(url);
    };
    dialog.showMessageBox=async(_owner,options)=>{
      if(options.title!=='ConnBase · 插件权限' || options.defaultId!==0 || options.cancelId!==0 ||
        !options.detail.includes('example.project-links') || !options.detail.includes('浏览器'))
        throw Error('unexpected prompt');
      const allow=state.allow;
      state.allow=false;
      return {response:allow?1:0,checkboxChecked:false};
    };
  });
}
const setState=update=>desktop.evaluate((_app,update)=>Object.assign(globalThis.linksFixture,update),update);
const calls=()=>desktop.evaluate(()=>globalThis.linksFixture.opened);
async function permit(site,enabled,accept=true){
  const name='浏览器打开 '+site;
  await button('调用权限',card(id)).click();
  const perms=page.getByRole('dialog',{name:'调用权限'});
  await setState({allow:enabled&&accept});
  await button((enabled?'授权':'撤销')+' '+name,perms).click();
  await button((enabled&&accept?'撤销':'授权')+' '+name,perms).waitFor();
  await button('完成',perms).click();
  const grants=await page.evaluate(key=>window.nexusApi.plugins.getAccess(key),id);
  assert.deepEqual([grants.ai,grants.cli,grants.mcp],[false,false,false]);
  assert.equal(grants['browser:'+site],enabled&&accept);
  assert.equal(grants['network:'+site],undefined);
}
async function prompt(frame,expected,key=false){
  const action=button('用浏览器打开',frame);
  const [dialog]=await Promise.all([desktop.waitForEvent('window',{timeout:9000}),key?action.press('Enter'):action.click()]);
  dialog.setDefaultTimeout(8000);
  await button('取消',dialog).waitFor();
  await dialog.waitForFunction(()=>document.hasFocus() && document.activeElement?.id==='cancel');
  assert.ok((await dialog.locator('#plugin').innerText()).includes(id));
  assert.equal(await dialog.locator('#site').textContent(),new URL(expected).origin);
  assert.equal(await dialog.getByLabel('完整网址').inputValue(),expected);
  assert.equal(await dialog.evaluate(()=>typeof window.nexusApi+':'+typeof window.require),'undefined:undefined');
  return dialog;
}
async function finish(dialog,response){
  const closed=dialog.waitForEvent('close');
  try{
    if(response==='yes')await button('打开网页',dialog).click();
    else if(response==='x')await dialog.close();
    else await dialog.keyboard.press(response);
  }catch(error){
    // Electron can destroy this modal on keydown, before Playwright dispatches keyup.
    if(!dialog.isClosed() || !/Target page, context or browser has been closed/.test(error.message))throw error;
  }
  await closed;
}
try{
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  await start();
  await install();
  await isolate();
  await permit(github,true,false);
  const opened=desktop.context().waitForEvent('page',{timeout:10000});
  await open();
  const child=await opened;
  child.setDefaultTimeout(8000);
  const frame=child.frameLocator('iframe');
  const state=text=>frame.getByText(text,{exact:true}).waitFor();
  const go=button('用浏览器打开',frame);
  const focus=async()=>{
    await button('进入面板').click();
    await child.waitForFunction(()=>document.hasFocus());
  };
  await go.click();
  await state('请在「调用权限」中授权浏览器打开 '+github);
  assert.deepEqual(await calls(),[]);
  const sandbox=await frame.locator('body').evaluate(async el=>{
    const f=document.createElement('form');
    f.action='https://github.com/';
    const blocked=new Promise(resolve=>{
      document.addEventListener('securitypolicyviolation',e=>resolve(e.violatedDirective),{once:true});
      setTimeout(()=>resolve('timeout'),2000);
    });
    el.appendChild(f);
    f.submit();
    const directive=await blocked;
    f.remove();
    return {directive,popup:window.open('https://github.com/')===null,location:location.href};
  });
  assert.deepEqual(sandbox,{directive:'form-action',popup:true,location:'about:srcdoc'});
  await library();
  await permit(github,true);
  await open();
  const ghUrl=github+'/KungFuBytes/ConnBase';
  const first=await prompt(frame,ghUrl,true);
  await first.screenshot({path:join(evidence,'confirm.png'),animations:'disabled'});
  await finish(first,'Enter');
  await state('已取消打开');
  assert.deepEqual(await calls(),[]);
  await focus();
  await finish(await prompt(frame,ghUrl),'Escape');
  await state('已取消打开');
  // Ask through the same sandbox bridge with a long URL. No page text or link is ever injected as markup.
  await focus();
  const long=ghUrl+'?q='+'a'.repeat(1800)+'#end';
  await frame.locator('body').evaluate((el,url)=>{
    const link=document.createElement('button');
    link.textContent='长网址';
    link.onclick=()=>{
      parent.postMessage({type:'connbase.openUrl',id:'long',url},'*');
      parent.postMessage({type:'connbase.openUrl',id:'twice',url},'*');
    };
    el.appendChild(link);
    window.replies={};
    window.addEventListener('message',event=>{
      if(event.source===parent && event.data.type==='connbase.openUrlResult')window.replies[event.data.id]=event.data;
    });
  },long);
  const [preview]=await Promise.all([desktop.waitForEvent('window'),button('长网址',frame).click()]);
  await preview.waitForFunction(()=>document.hasFocus() && document.activeElement?.id==='cancel');
  const address=preview.getByLabel('完整网址');
  assert.equal(await address.inputValue(),long);
  assert.equal(await address.evaluate(el=>el.scrollHeight>el.clientHeight && el.scrollWidth<=el.clientWidth+1),true);
  await address.press('Control+End');
  assert.equal(await address.evaluate(el=>el.selectionStart===el.value.length),true);
  await finish(preview,'Escape');
  await frame.locator('body').evaluate(()=>new Promise((resolve,reject)=>{
    const limit=Date.now()+3000;
    const poll=()=>{
      if(window.replies.long?.opened===false && window.replies.twice?.error)return resolve();
      if(Date.now()>limit)return reject(new Error('expected a single consent'));
      setTimeout(poll,25);
    };
    poll();
  }));
  await button('长网址',frame).evaluate(el=>el.remove());
  assert.deepEqual(await calls(),[]);
  console.log('PASS long URL fully visible with keyboard scrolling, duplicate request declined');
  await focus();
  await finish(await prompt(frame,ghUrl),'yes');
  await state('已交给系统浏览器');
  assert.deepEqual(await calls(),[ghUrl]);
  console.log('PASS direct form navigation and popups blocked, denied site, local form submit, trusted confirmation, Enter/Escape cancel and one approval');
  await frame.locator('#site').selectOption('gitee');
  await focus();
  await go.click();
  await state('请在「调用权限」中授权浏览器打开 '+gitee);
  assert.deepEqual(await calls(),[ghUrl]);
  await library();
  await permit(gitee,true);
  await open();
  await frame.locator('#project').selectOption('plugins');
  await page.locator('button[title="切换深色主题"]').click();
  await frame.locator('html[data-cb-theme="dark"]').waitFor();
  assert.equal(await frame.locator('#project').inputValue(),'plugins');
  assert.equal(await frame.locator('#site').inputValue(),'gitee');
  const geUrl=gitee+'/chaolemen/connbase-plugins';
  await focus();
  await child.screenshot({path:join(evidence,'panel-dark.png'),animations:'disabled'});
  const second=await prompt(frame,geUrl);
  await second.locator('html[data-cb-theme="dark"]').waitFor();
  await second.screenshot({path:join(evidence,'confirm-dark.png'),animations:'disabled'});
  await finish(second,'yes');
  await state('已交给系统浏览器');
  assert.deepEqual(await calls(),[ghUrl,geUrl]);
  console.log('PASS separate Gitee origin, keyboard focus, dark theme, project and site selection retained');
  await focus();
  const pending=await prompt(frame,geUrl);
  const stopped=pending.waitForEvent('close');
  await page.evaluate(({id,site})=>window.nexusApi.plugins.setAccess(id,'browser:'+site,false),{id,site:gitee});
  await stopped;
  assert.deepEqual(await calls(),[ghUrl,geUrl]);
  await focus();
  await go.click();
  await state('请在「调用权限」中授权浏览器打开 '+gitee);
  await frame.locator('#site').selectOption('github');
  await focus();
  await setState({fail:true});
  await finish(await prompt(frame,ghUrl+'-Plugins'),'yes');
  await state('无法打开网页，请检查默认浏览器和面板状态');
  assert.deepEqual(await calls(),[ghUrl,geUrl]);
  await setState({fail:false});
  console.log('PASS revocation closes pending prompt, still-approved site remains usable, sanitized OS errors');
  await library();
  const [independent]=await Promise.all([desktop.waitForEvent('window'),button('在独立窗口打开',card(id)).click()]);
  independent.setDefaultTimeout(8000);
  const other=independent.frameLocator('iframe');
  const detached=await prompt(other,ghUrl);
  await finish(detached,'x');
  await other.getByText('已取消打开',{exact:true}).waitFor();
  const last=await prompt(other,ghUrl);
  const end=last.waitForEvent('close');
  await independent.close();
  await end;
  assert.deepEqual(await calls(),[ghUrl,geUrl]);
  await permit(github,false);
  await open();
  await button('关闭标签页 项目主页 · 面板').click();
  console.log('PASS separate window, close button, pending prompt disposed with parent, no system browser opened');
}finally{
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}
