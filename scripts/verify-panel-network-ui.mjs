// Test a packaged desktop or development build with an offline, disposable user profile.
import {strict as assert} from 'node:assert';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:https';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const profile=await mkdtemp(join(tmpdir(),'cb-panel-network-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.public-repository',site='https://api.github.com';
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
const evidence=join(project,'release','qa','network');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  await setPicker(join(project,'examples/sdk/network.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  assert.ok(text.includes('network:'+site));
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}


// Route only the disposable Electron instance to a local HTTPS fixture. Keep TLS verification on.
// The production binary has no network-test flag, local exception or embedded test certificate.
let server,mode='ok',closedEarly=0;
const calls=[];
async function serve(){
  execFileSync(process.env.CONNBASE_TEST_OPENSSL||'openssl',[
    'req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=panel.example.org',
    '-addext','subjectAltName=DNS:panel.example.org','-keyout','fixture.key','-out','fixture.pem'
  ],{cwd:profile,windowsHide:true,stdio:'pipe',timeout:15000});
  const cert=await readFile(join(profile,'fixture.pem'),'utf8');
  server=createServer({cert,key:await readFile(join(profile,'fixture.key'))},(request,response)=>{
    calls.push({url:request.url,headers:request.headers,method:request.method});
    if(mode!=='deny')response.setHeader('Access-Control-Allow-Origin','*');
    response.setHeader('Set-Cookie','fixture=mock; Secure');
    response.setHeader('Content-Type','application/json;charset=utf-8');
    if(mode==='slow'){
      response.on('close',()=>{if(!response.writableEnded)closedEarly++;});
      response.write('{"unfinished":');
      return;
    }
    if(mode==='redirect'){
      response.writeHead(302,{Location:'/unexpected'});
      response.end();
      return;
    }
    response.end(JSON.stringify({full_name:request.url.split('/').slice(-2).join('/'),
      stargazers_count:37,default_branch:'qa-fixture',pushed_at:'2026-01-02T04:05:06Z'}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {cert,port:server.address().port};
}
async function isolate(fixture){
  await desktop.evaluate(({dialog,BrowserWindow},{cert,port})=>{
    const state=globalThis.networkFixture={allow:false,prompts:[],dns:0,requests:0,privateIp:false,wrongCert:false};
    BrowserWindow.getAllWindows()[0].setSize(1024,660);
    dialog.showMessageBox=async(_owner,options)=>{
      if(options.defaultId!==0 || options.cancelId!==0 || !options.detail.includes('example.public-repository'))
        throw Error('unexpected prompt');
      if(options.title==='ConnBase · 网络访问')state.prompts.push(options.detail);
      const allow=state.allow && ['ConnBase · 插件权限','ConnBase · 网络访问'].includes(options.title);
      state.allow=false;
      return {response:allow?1:0,checkboxChecked:false};
    };
    const dns=process.getBuiltinModule('node:dns/promises');
    const https=process.getBuiltinModule('node:https');
    const localRequest=https.request;
    dns.lookup=async(host,opts)=>{
      if(host!=='api.github.com'||!opts.all)throw Error('unexpected DNS');
      state.dns++;
      return [{address:state.privateIp?'127.0.0.1':'93.184.216.34',family:4}];
    };
    https.request=(target,opts,reply)=>{
      if(target.origin!=='https://api.github.com' || opts.agent!==false || opts.rejectUnauthorized!==true ||
         opts.servername!==target.hostname || !opts.signal)throw Error('unexpected TLS options');
      let pinned;
      opts.lookup(target.hostname,{},(err,address)=>{if(!err)pinned=address;});
      if(pinned!=='93.184.216.34')throw Error('missing pin');
      state.requests++;
      const url=new URL('https://panel.example.org:'+port);
      url.pathname=target.pathname;
      url.search=target.search;
      return localRequest(url,{...opts,ca:cert,servername:state.wrongCert?'invalid.example.org':url.hostname,
        lookup:(_host,_opts,done)=>done(null,'127.0.0.1',4)},reply);
    };
  },fixture);
}
const setState=data=>desktop.evaluate((_app,changes)=>{Object.assign(globalThis.networkFixture,changes);},data);
const state=()=>desktop.evaluate(()=>globalThis.networkFixture);
async function permit(enabled,accept=true){
  const name='访问 '+site;
  await button('调用权限',card(id)).click();
  const perms=page.getByRole('dialog',{name:'调用权限'});
  await setState({allow:enabled&&accept});
  await button((enabled?'授权':'撤销')+' '+name,perms).click();
  await button((enabled&&accept?'撤销':'授权')+' '+name,perms).waitFor();
  await button('完成',perms).click();
  const grants=await page.evaluate(key=>window.nexusApi.plugins.getAccess(key),id);
  assert.deepEqual([grants.ai,grants.cli,grants.mcp],[false,false,false]);
  assert.equal(grants['network:'+site],enabled&&accept);
}
async function until(check){
  const limit=Date.now()+6500;
  while(!check()){
    if(Date.now()>limit)throw Error('Timed out waiting for local TLS fixture');
    await new Promise(resolve=>setTimeout(resolve,40));
  }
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
  throw Error('Expected visible network panel');
}

try{
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  const fixture=await serve();
  await start();
  await install();
  await isolate(fixture);
  await permit(true,false);
  const opened=desktop.context().waitForEvent('page',{timeout:10000});
  await open();
  const child=await opened;
  child.setDefaultTimeout(8000);
  const frame=child.frameLocator('iframe');
  const status=frame.locator('#status');
  const wait=async text=>{
    try{await frame.getByText(text,{exact:typeof text==='string'}).waitFor();}
    catch(error){console.log('Unexpected status:',await status.innerText(),(await state()).dns,(await state()).requests);throw error;}
  };
  const run=async(allow=true)=>{
    await button('进入面板').click();
    await child.waitForFunction(()=>document.hasFocus());
    await setState({allow});
    await button('获取概览',frame).click();
  };
  await run(false);
  await wait('请在「调用权限」中授权访问 '+site);
  assert.equal((await state()).prompts.length,0);
  await library();
  await permit(true);
  await open();
  await run(false);
  await wait('已取消请求');
  assert.equal((await state()).dns,0);
  assert.ok((await state()).prompts[0].includes('GET '+site+'/repos/KungFuBytes/ConnBase'));
  assert.equal(await frame.locator('body').evaluate(async()=>{
    try{await fetch('https://api.github.com/');return true;}catch{return false;}
  }),false);
  assert.equal((await state()).dns,0);
  console.log('PASS denied grant, per-request cancel before DNS and raw guest fetch blocked');
  await setState({allow:true});
  await button('获取概览',frame).press('Enter');
  await wait('已更新仓库信息');
  await wait('qa-fixture');
  await wait('37');
  assert.equal(calls[0].url,'/repos/KungFuBytes/ConnBase');
  await child.screenshot({path:join(evidence,'network.png'),animations:'disabled'});
  await page.locator('button[title="切换深色主题"]').click();
  await frame.locator('html[data-cb-theme="dark"]').waitFor();
  await wait('qa-fixture');
  await child.screenshot({path:join(evidence,'network-dark.png'),animations:'disabled'});
  await frame.locator('select').selectOption({label:'ConnBase-Plugins'});
  await run();
  await wait('KungFuBytes/ConnBase-Plugins');
  assert.equal(calls.length,2);
  for(const {method,headers} of calls){
    assert.equal(method,'GET');
    assert.equal(headers.origin,'null');
    for(const name of ['authorization','cookie','referer'])assert.equal(headers[name],undefined);
  }
  console.log('PASS real local TLS response, two explicit approvals, keyboard and theme retention, no credentials or cookies');
  for(const value of ['privateIp','wrongCert']){
    await setState({[value]:true});
    await run();
    await wait(value==='privateIp'?/非公网地址/:/HTTPS 证书/);
    await setState({[value]:false});
  }
  assert.equal(calls.length,2);
  assert.equal((await state()).requests,3);
  for(mode of ['redirect','deny']){
    await run();
    await wait(mode==='redirect'?/重定向/:/公开跨域读取/);
  }
  assert.equal(calls.length,4);
  assert.ok(!calls.some(c=>c.url==='/unexpected'));
  console.log('PASS private address, certificate mismatch, redirect and missing CORS rejected');
  mode='slow';
  await run();
  await until(()=>calls.length===5);
  await button('取消请求',frame).click();
  await wait('已取消请求');
  await until(()=>closedEarly===1);
  await run();
  await until(()=>calls.length===6);
  await library();
  await until(()=>closedEarly===2);
  await permit(false);
  await open();
  await wait('访问权限已撤销');
  const seen=(await state()).prompts.length;
  await run(false);
  await wait('请在「调用权限」中授权访问 '+site);
  assert.equal((await state()).prompts.length,seen);
  await button('关闭标签页 公开仓库概览 · 面板').click();
  console.log('PASS cancel and hide interrupt slow responses, revoked origin stays blocked and tab closes');
}finally{
  await desktop?.close();
  server?.closeAllConnections();
  server?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}
