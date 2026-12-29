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
const profile=await mkdtemp(join(tmpdir(),'cb-panel-clipboard-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.clipboard-note';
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
const evidence=join(project,'release','qa','clipboard');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  await setPicker(join(project,'examples/sdk/clipboard.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  for(const key of ['read','write'])assert.ok(text.includes('clipboard:'+key));
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}

// Replace only this disposable app's native clipboard methods. Never touch the user's clipboard.
async function isolate(){
  await desktop.evaluate(({clipboard,dialog,BrowserWindow})=>{
    const state=globalThis.clipFixture={allow:false,reads:0,texts:[],images:[],prompts:[]};
    BrowserWindow.getAllWindows()[0].setSize(1024,660);
    const methods={
      readText:()=>{state.reads++;return '示例文本 123';},
      writeText:t=>{state.texts.push(t);},
      writeImage:image=>{
        const png=image.toPNG();
        state.images.push({header:png.subarray(0,8).toString('hex'),...image.getSize()});
      }
    };
    for(const [key,fn] of Object.entries(methods)){
      if(typeof clipboard[key]!=='function')throw Error('missing clipboard method');
      clipboard[key]=fn;
      if(clipboard[key]!==fn)throw Error('clipboard fixture unavailable');
    }
    dialog.showMessageBox=async(_owner,options)=>{
      if(options.defaultId!==0 || options.cancelId!==0 || !options.detail.includes('example.clipboard-note'))
        throw Error('unexpected prompt');
      const grant=options.title==='ConnBase · 插件权限';
      const operation=options.title==='ConnBase · 系统剪贴板';
      state.prompts.push(options.message);
      const allow=state.allow && (grant || operation);
      state.allow=false;
      return {response:allow?1:0,checkboxChecked:false};
    };
  });
}
const approval=allow=>desktop.evaluate((_app,value)=>{globalThis.clipFixture.allow=value;},allow);
const stats=()=>desktop.evaluate(()=>globalThis.clipFixture);
async function permit(channel,enabled,accept=true){
  const name=channel==='read'?'读取剪贴板':'写入剪贴板';
  await button('调用权限',card(id)).click();
  const perms=page.getByRole('dialog',{name:'调用权限'});
  await approval(enabled&&accept);
  await button((enabled?'授权':'撤销')+' '+name,perms).click();
  await button((enabled&&accept?'撤销':'授权')+' '+name,perms).waitFor();
  await button('完成',perms).click();
  const grants=await page.evaluate(key=>window.nexusApi.plugins.getAccess(key),id);
  assert.deepEqual([grants.ai,grants.cli,grants.mcp],[false,false,false]);
  assert.equal(grants['clipboard:'+channel],enabled&&accept);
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
  throw Error('Expected visible clipboard panel');
}
try{
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  await start();
  await isolate();
  await install();
  await permit('read',true,false);
  await permit('write',true);
  const opened=desktop.context().waitForEvent('page',{timeout:10000});
  await open();
  const child=await opened;
  child.setDefaultTimeout(7000);
  const frame=child.frameLocator('iframe');
  const status=frame.locator('#status'), note=frame.locator('#note');
  async function action(name,expected,allow=false){
    await approval(allow);
    const control=button(name,frame);
    await control.click();
    try{await frame.getByText(expected,{exact:true}).waitFor();}
    catch(error){
      console.log('Unexpected status:',await status.innerText(),(await stats()).prompts);
      throw error;
    }
  }
  await note.fill('保留原始输入');
  await action('粘贴文本','请在「调用权限」中授权读取剪贴板');
  assert.equal((await stats()).reads,0);
  assert.equal(await note.inputValue(),'保留原始输入');
  await action('复制文本','已取消剪贴板操作');
  assert.deepEqual((await stats()).texts,[]);
  await action('复制文本','已复制文本',true);
  assert.deepEqual((await stats()).texts,['保留原始输入']);
  assert.equal((await stats()).reads,0);
  console.log('PASS 1024x660, read denied, independent write grant, cancel and copy isolated text');
  await library();
  await permit('read',true);
  const decisions=(await stats()).prompts.length;
  const denied=await frame.locator('body').evaluate(()=>new Promise(resolve=>{
    const receive=event=>{
      if(event.source!==parent || event.data.type!=='connbase.clipboardResult' || event.data.id!=='hidden')return;
      window.removeEventListener('message',receive);
      resolve(!!event.data.error && !('value' in event.data));
    };
    window.addEventListener('message',receive);
    parent.postMessage({type:'connbase.clipboard',op:'readText',id:'hidden'},'*');
    setTimeout(()=>resolve(false),3000);
  }));
  assert.equal(denied,true);
  assert.equal((await stats()).prompts.length,decisions);
  assert.equal((await stats()).reads,0);
  await open();
  await action('粘贴文本','已取消剪贴板操作');
  assert.equal((await stats()).reads,0);
  assert.equal(await note.inputValue(),'保留原始输入');
  await approval(true);
  await button('粘贴文本',frame).focus();
  await button('粘贴文本',frame).press('Enter');
  await frame.getByText('已粘贴文本',{exact:true}).waitFor();
  assert.equal(await note.inputValue(),'示例文本 123');
  assert.equal((await stats()).reads,1);
  await action('复制图片','已复制图片',true);
  assert.deepEqual((await stats()).images,[{header:'89504e470d0a1a0a',width:1024,height:146}]);
  await child.screenshot({path:join(evidence,'note.png'),animations:'disabled'});
  await page.locator('button[title="切换深色主题"]').click();
  await frame.locator('html[data-cb-theme="dark"]').waitFor();
  assert.equal(await note.inputValue(),'示例文本 123');
  await frame.getByText('已复制图片',{exact:true}).waitFor();
  await child.screenshot({path:join(evidence,'note-dark.png'),animations:'disabled'});
  await note.fill('文本'.repeat(5000));
  await action('复制图片','图片生成失败，请把内容缩短到 4096 字符和 32 行以内。');
  assert.equal((await stats()).images.length,1);
  assert.ok(await frame.locator('body').evaluate(el=>el.scrollWidth<=innerWidth));
  console.log('PASS keyboard approval, real PNG decoding, both themes, long input, oversized image rejected');
  await library();
  const [independent]=await Promise.all([desktop.waitForEvent('window'),button('在独立窗口打开',card(id)).click()]);
  independent.setDefaultTimeout(7000);
  const other=independent.frameLocator('iframe');
  assert.equal(await other.locator('#note').inputValue(),'');
  await approval(true);
  await button('粘贴文本',other).click();
  await other.getByText('已粘贴文本',{exact:true}).waitFor();
  assert.equal(await other.locator('#note').inputValue(),'示例文本 123');
  assert.equal((await stats()).reads,2);
  await independent.close();
  console.log('PASS hidden request blocked without prompting, separate window uses its own approval');
  await permit('read',false);
  await open();
  await action('粘贴文本','请在「调用权限」中授权读取剪贴板');
  assert.equal((await stats()).reads,2);
  await note.fill('仍可复制');
  await action('复制文本','已复制文本',true);
  assert.deepEqual((await stats()).texts,['保留原始输入','仍可复制']);
  await library();
  await permit('write',false);
  await open();
  await action('复制文本','请在「调用权限」中授权写入剪贴板');
  assert.equal((await stats()).texts.length,2);
  await button('关闭标签页 剪贴便签 · 面板').click();
  console.log('PASS revoke reading independently, revoke writing, no user clipboard access');
}finally{
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}
