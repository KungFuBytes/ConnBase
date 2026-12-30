// Test a packaged desktop or development build with an offline, disposable user profile.
import {strict as assert} from 'node:assert';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const profile=await mkdtemp(join(tmpdir(),'cb-panel-ai-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.panel-ai';
let desktop,page,host;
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
        !options.detail.includes('example.panel-ai'))throw Error('Unexpected prompt');
      const response=globalThis.nextGrant??0;
      globalThis.nextGrant=0;
      return {response};
    };
  });
  await page.evaluate(async port=>{
    const agent=window.nexusApi.agent;
    await agent.saveProfile({id:'loopback',name:'本机测试',kind:'openai-compatible',
      model:'local-fixture',baseUrl:'http://127.0.0.1:'+port+'/v1'});
    await agent.saveConfig({activeProfileId:'loopback',offlineMode:true,schemaOnlyPrivacy:false});
  },server.address().port);
  await page.reload();
  await library();
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1024,660));
}
const evidence=join(project,'release','qa','panel-ai');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  await setPicker(join(project,'examples/sdk/panel-ai.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  assert.ok(text.includes('ai:conversation'));
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}



const focus=()=>button('进入面板').click();
const child=host=>host.frameLocator('iframe');

async function open(){
  const [host]=await Promise.all([desktop.context().waitForEvent('page'),button('在工作台打开面板',card(id)).click()]);
  host.setDefaultTimeout(6000);
  host.on('console',msg=>{if(msg.type()==='error')console.error(msg.text().slice(0,240));});
  await focus();
  await child(host).locator('#ask:enabled').waitFor();
  return host;
}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(check){
  for(let attempt=0;attempt<140;attempt++){
    if(await check())return;
    await delay(60);
  }
  throw Error('Condition not reached');
}
const requests=[];
let hold=false,closed=0;
const server=createServer(async(req,res)=>{
  if(req.url!=='/v1/chat/completions' || req.method!=='POST' || req.headers.authorization){
    res.writeHead(400).end();
    return;
  }
  const data=[];
  for await(const piece of req)data.push(piece);
  const body=JSON.parse(Buffer.concat(data).toString('utf8'));
  requests.push(body);
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  if(hold){
    res.flushHeaders();
    res.once('close',()=>closed++);
    return;
  }
  const delta=body.tools && body.messages.at(-1).role==='user'?
    {tool_calls:[{index:0,id:'compute',type:'function',function:{name:body.tools[0].function.name,
      arguments:JSON.stringify({text:'10,20,30,90'})}}]}:
    {content:'本机验收回答 '+requests.length};
  res.end('data: '+JSON.stringify({choices:[{index:0,delta}]})+'\n\ndata: [DONE]\n\n');
});
const permit=async(channel,enabled=true)=>{
  if(enabled)await desktop.evaluate(()=>{globalThis.nextGrant=1;});
  await page.evaluate(({id,channel,enabled})=>window.nexusApi.plugins.setAccess(id,channel,enabled),{id,channel,enabled});
};
const chat=()=>page.getByRole('region',{name:'ConnBase AI',exact:true});
const preview=()=>page.getByRole('dialog',{name:'提交预览'});
const status=text=>child(host).locator('output').filter({hasText:text}).waitFor({timeout:5500});
const click=async name=>{
  await focus();
  await delay(390);
  await button(name,child(host)).click();
};
async function shortcut(){
  await focus();
  await desktop.evaluate(({webContents})=>{
    const contents=webContents.getFocusedWebContents();
    if(!contents)throw Error('Missing panel focus');
    for(const type of ['keyDown','keyUp'])contents.sendInputEvent({type,keyCode:'L',modifiers:['control']});
  });
  await chat().waitFor();
}
const draft=()=>chat().getByLabel('消息草稿');
const back=async()=>{await button('返回工作台',chat()).click();await button('进入面板').waitFor();};
const confirm=()=>button('确认发送',preview()).click();
const screenshot=name=>page.screenshot({path:join(evidence,name+'.png'),scale:'css'});
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  await start();
  await install();
  host=await open();
  await click('分析快照');
  await status(/授权/);
  assert.equal(await chat().isVisible(),false);
  await permit('ai:conversation');
  await click('用计算工具分析');
  await status(/单独授权/);
  await click('更新推荐问题');
  await status(/Ctrl/);
  await shortcut();
  const suggestion=()=>button('检查 当前批次 的耗时波动',chat());
  await suggestion().waitFor();
  await page.getByText('已保存工具',{exact:true}).waitFor({state:'hidden'});
  await screenshot('suggestions');
  await suggestion().click();
  await preview().waitFor();
  assert.match(await preview().innerText(),/Ask · 仅快照与对话/);
  assert.match(await preview().innerText(),/"count":10/);
  assert.equal(requests.length,0);
  await button('返回编辑',preview()).click();
  await back();
  console.log('PASS no grant, separate tool permission, Ctrl+L and review before sending');
  await click('分析快照');
  await draft().waitFor();
  assert.equal(await preview().isVisible(),false);
  assert.match(await draft().inputValue(),/有哪些异常/);
  await button('预览并发送',chat()).click();
  await preview().getByText(/local-fixture/).waitFor();
  assert.equal(requests.length,0);
  await screenshot('ask');
  await confirm();
  await chat().getByText('本机验收回答 1',{exact:true}).waitFor();
  assert.equal(requests[0].tools,undefined);
  assert.match(requests[0].messages[1].content,/"count":10/);
  await back();
  await focus();
  await child(host).locator('#times').fill('10,20,30,90');
  await delay(600);
  await click('清除推荐');
  await status(/已清除/);
  await shortcut();
  await draft().fill('继续分析波动');
  assert.equal(await chat().getByText('当前面板的推荐问题').count(),0);
  await draft().press('Enter');
  assert.match(await preview().innerText(),/"count":10/);
  assert.equal(requests.length,1);
  await confirm();
  await chat().getByText('本机验收回答 2',{exact:true}).waitFor();
  assert.equal(requests[1].messages[1].content,requests[0].messages[1].content);
  assert.equal(requests[1].messages.at(-2).content,'本机验收回答 1');
  const file=join(profile,'conversation.txt');
  await desktop.evaluate(({session},path)=>{
    session.defaultSession.once('will-download',(_e,item)=>item.setSavePath(path));
  },file);
  await draft().fill('unsent draft');
  await button('导出问答',chat()).click();
  await until(async()=>!!(await readFile(file,'utf8').catch(()=>'')));
  const exported=await readFile(file,'utf8');
  assert.match(exported,/本机验收回答 2/);
  assert.doesNotMatch(exported,/unsent draft|milliseconds|local-fixture/);
  await back();
  console.log('PASS immutable Ask snapshot, explicit follow-up, clear suggestions and completed pairs export');

  await page.locator('button[title="切换深色主题"]').click();
  await child(host).locator('html[data-cb-theme="dark"]').waitFor();
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(900,600));
  await permit('workspace:tabs');
  await permit('ai');
  await click('用计算工具分析');
  await preview().waitFor();
  assert.match(await preview().innerText(),/Agent · 仅本插件计算工具/);
  assert.match(await preview().innerText(),/"count":4/);
  assert.equal(requests.length,2);
  await screenshot('agent');
  await page.keyboard.press('Escape');
  await preview().waitFor({state:'hidden'});
  await draft().fill('检查样本'.repeat(80));
  await draft().press('Enter');
  assert.ok(await preview().evaluate(node=>node.scrollWidth<=node.clientWidth+1));
  await button('返回编辑',preview()).click();
  await draft().fill('请用本插件计算中位数和 P95，再解释耗时分布。');
  await button('预览并发送',chat()).click();
  assert.equal(requests.length,2);
  await confirm();
  await chat().getByText('本机验收回答 4',{exact:true}).waitFor();
  assert.equal(requests[2].tools.length,1);
  assert.match(requests[2].tools[0].function.name,/^cb_example_panel_ai_/);
  assert.equal(requests[3].messages.at(-1).role,'tool');
  assert.match(requests[3].messages.at(-1).content,/"median":25/);
  await screenshot('answer');
  await back();
  assert.doesNotMatch(await child(host).locator('body').innerText(),/本机验收回答|local-fixture/);
  console.log('PASS Agent uses one authorized local QuickJS tool, real result returned to loopback model');

  const previous=host;
  [host]=await Promise.all([desktop.context().waitForEvent('page'),click('打开耗时分布')]);
  host.setDefaultTimeout(6500);
  await status(/Ctrl/);
  await shortcut();
  await chat().getByText('当前面板的推荐问题').click();
  const questions=chat().locator('.cbai-suggestions button');
  assert.deepEqual(await questions.allInnerTexts(),['检查 分布样本 的慢任务','评估样本量']);
  await questions.first().click();
  await preview().waitFor();
  assert.match(await preview().innerText(),/durations/);
  assert.equal(requests.length,4);
  hold=true;
  await confirm();
  await until(()=>requests.length===5);
  await button('停止',chat()).click();
  await until(()=>closed===1);
  await draft().fill('再次核对');
  await button('预览并发送',chat()).click();
  await confirm();
  await until(()=>requests.length===6);
  await permit('ai',false);
  await until(()=>closed===2);
  await chat().getByText(/原面板已关闭或授权已变化/).first().waitFor();
  await draft().fill('不应重发');
  assert.equal(await button('预览并发送',chat()).isEnabled(),false);
  await permit('ai',true);
  assert.equal(await button('预览并发送',chat()).isEnabled(),false);
  await back();
  await click('分析快照');
  await draft().waitFor();
  await permit('ai:conversation',false);
  await chat().getByText(/原面板已关闭或授权已变化/).first().waitFor();
  assert.equal(await button('预览并发送',chat()).isEnabled(),false);
  assert.equal(requests.length,6);
  assert.equal(previous.isClosed(),false);
  console.log('PASS scoped manifest defaults, cancel, revoke mid-stream, no grant revival or implicit sends');
}catch(error){
  if(host&&!host.isClosed())console.error('panel',await child(host).locator('body').innerText({timeout:800}).catch(()=>'unavailable'));
  if(page&&!page.isClosed())console.error('shell',(await page.locator('body').innerText()).slice(-350));
  throw error;
}finally{
  await desktop?.close();
  server.closeAllConnections();
  server.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}
