// Isolated workspaces, temporary TLS and disposable tokens. Only the loopback fixture receives requests.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {createServer} from 'node:https';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import {transferServices} from './verify-service-transfer.mjs';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const exe=process.env.CONNBASE_TEST_EXE;
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NEXUS_|DEEPSEEK_|NODE_TLS_REJECT_UNAUTHORIZED)/i.test(key))delete env[key];
}
const work=await mkdtemp(join(tmpdir(),'cb-snippet-qa-'));
const evidence=resolve(process.env.CONNBASE_TEST_EVIDENCE||join(project,'release','qa','snippets'));
const phrase=randomUUID(),master=randomUUID(),filename='connbase-sync.json';
const fixtures={
  github:{base:'/hub/gists',id:'abc123cd'.repeat(4)},
  gitee:{base:'/gee/api/v5/gists',id:'Test89'},
  gitlab:{base:'/team/api/v4/snippets',id:'71'},
};
const errors=[],writes=[];
for(const spec of Object.values(fixtures))spec.token=randomUUID();
const privateValues=[phrase,master,work,...Object.values(fixtures).map(s=>s.token)];
const safe=s=>privateValues.reduce((v,key)=>v.replaceAll(key,'[redacted]'),String(s));
let app,page,server,origin,instance,requests=0,mode='',aborted=false;

async function handle(req,res){
  requests++;
  const provider=Object.keys(fixtures).find(k=>req.url.startsWith(fixtures[k].base));
  if(!provider)throw Error('Unexpected request');
  const f=fixtures[provider],lab=provider==='gitlab';
  const suffix=req.url.slice(f.base.length);
  const create=req.method==='POST',raw=suffix==='/'+f.id+'/raw';
  assert.ok(create?suffix==='':suffix==='/'+f.id || raw&&lab&&req.method==='GET');
  assert.ok(!req.headers.cookie);
  assert.ok(lab?req.headers['private-token']===f.token&&!req.headers.authorization:
    req.headers.authorization==='Bearer '+f.token&&!req.headers['private-token']);
  if(mode==='denied'){res.writeHead(403).end(f.token);return;}
  if(mode==='redirect'){res.writeHead(302,{Location:'/unwanted'}).end();return;}
  if(mode==='wait'){
    res.on('close',()=>{if(!res.writableEnded)aborted=true;});
    res.writeHead(200);res.write('pending');return;
  }
  if(req.method!=='GET'){
    assert.equal(req.method,!f.value?'POST':lab?'PUT':'PATCH');
    let body='';
    req.setEncoding('utf8');
    for await(const chunk of req)body+=chunk;
    for(const s of [...privateValues,'SELECT 932','演示收藏'])assert.ok(!body.includes(s));
    const data=JSON.parse(body),files=data.files;
    if(lab){
      if(create)assert.equal(data.visibility,'private');
      else assert.equal(files[0].action,'update');
      assert.ok(files.length===1&&files[0].file_path===filename);
      f.value=files[0].content;
    }else{
      if(create)assert.equal(data.public,false);
      assert.deepEqual(Object.keys(files),[filename]);
      f.value=files[filename].content;
    }
    assert.equal(JSON.parse(f.value).format,'ConnBase Sync');
    writes.push(provider+' '+req.method);
  }
  assert.ok(f.value);
  const info=lab?{id:Number(f.id),visibility:mode==='public'?'public':'private',project_id:null,
    file_name:filename,files:[{path:filename}]}:
    {id:f.id,public:false,files:{[filename]:{filename,content:f.value}}};
  res.writeHead(create?201:200,{'Set-Cookie':'unused=123; Secure'});
  res.end(raw?f.value:JSON.stringify(create&&provider==='gitee'?[info]:info));
}

async function serve(){
  execFileSync(process.env.CONNBASE_TEST_OPENSSL||'openssl',[
    'req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','fixture.key','-out','fixture.pem'
  ],{cwd:work,windowsHide:true,stdio:'pipe',timeout:15000});
  env.NODE_EXTRA_CA_CERTS=join(work,'fixture.pem');
  const cert=await readFile(env.NODE_EXTRA_CA_CERTS);
  server=createServer({cert,key:await readFile(join(work,'fixture.key'))},(req,res)=>{
    void handle(req,res).catch(e=>{errors.push(safe(e.stack));res.writeHead(400).end();});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  origin='https://127.0.0.1:'+server.address().port;
  instance=origin+'/team';
}
const dialog=()=>page.getByRole('dialog');
const button=name=>page.getByRole('button',{name,exact:true});
const click=name=>button(name).click();
const field=name=>dialog().getByLabel(name,{exact:true});
async function boot(name){
  const home=join(work,name);
  app=await _electron.launch({executablePath:exe?resolve(exe):createRequire(import.meta.url)('electron'),
    cwd:project,env,timeout:35000,args:['--user-data-dir='+home,...(exe?[]:[project])]});
  page=await app.firstWindow({timeout:25000});
  assert.equal(resolve(await app.evaluate(({app})=>app.getPath('userData'))),resolve(home));
  await app.evaluate(({BrowserWindow},origin)=>{
    globalThis.fetch=async()=>{throw Error('Offline');};
    BrowserWindow.getAllWindows()[0].setSize(960,600);
    // Map only the two fixed cloud hosts in this test process. GitLab uses its real configurable URL.
    const https=process.getBuiltinModule('node:https'),request=https.request;
    https.request=(url,options,receive)=>{
      const u=new URL(url);
      if(u.origin==='https://api.github.com')url=origin+'/hub'+u.pathname+u.search;
      else if(u.origin==='https://gitee.com')url=origin+'/gee'+u.pathname+u.search;
      else if(u.origin!==origin)throw Error('Offline');
      return request(url,options,receive);
    };
  },origin);
  page.setDefaultTimeout(10000);
  page.on('pageerror',e=>errors.push(e.name));
  await page.context().setOffline(true);
  await button('同步工作台').waitFor();
}

const profiles=()=>page.evaluate(()=>window.nexusApi.workspace.syncProfiles());
const queries=()=>page.evaluate(async()=>(await window.nexusApi.workspace.getSnippets()).map(s=>s.content));
const wait=pat=>dialog().getByText(pat).first().waitFor();
const remember='在本机加密保存访问令牌';
async function shot(name){
  assert.ok(await dialog().evaluate(el=>el.scrollWidth<=el.clientWidth+2 && el.getBoundingClientRect().bottom<=innerHeight));
  const t=await dialog().innerText();
  assert.ok(safe(t)===t);
  await dialog().screenshot({path:join(evidence,name+'.png'),animations:'disabled',scale:'css'});
}
async function saveQuery(title,query){
  await page.evaluate(async({title,query})=>{
    const {connections,workspace}=window.nexusApi;
    const conn=(await connections.list()).connections[0];
    await workspace.saveSnippet({id:crypto.randomUUID(),title,content:query,connectionId:conn?.id,
      dbType:'mysql',createdAt:'',updatedAt:'',tags:[]});
  },{title,query});
}
async function ready(provider,{saved=false,send=true,existing=false}={}){
  const spec=fixtures[provider];
  await click('同步工作台');
  if(!send)await field('操作').selectOption('receive');
  await field('位置').selectOption(provider);
  if(provider==='gitlab'){
    if(!saved)await field('GitLab 实例地址').fill(instance);
    assert.equal(await field('GitLab 实例地址').inputValue(),instance);
  }
  assert.equal(await field('访问令牌').getAttribute('type'),'password');
  assert.ok(!(await field('访问令牌').inputValue()));
  assert.equal(await field('片段 ID').inputValue(),saved?spec.id:'');
  assert.equal(await field(remember).isChecked(),saved);
  if(!saved){
    if(existing)await field('片段 ID').fill(spec.id);
    await field('访问令牌').fill(spec.token);
    await field(remember).check();
  }
  await field('同步口令').fill(phrase);
  if(send){
    await field('再次输入同步口令').fill(phrase);
    assert.ok(!(await field('包含收藏的 SQL').isChecked()));
    await field('包含收藏的 SQL').check();
  }
  assert.equal(await field('定时上传').count(),0);
}
async function upload(provider,update=false){
  const before=requests;
  await click('预览上传');
  await button('确认上传').waitFor();
  assert.equal(requests===before,!update);
  assert.ok(await button('返回修改').evaluate(el=>el===document.activeElement));
  if(provider==='github')await wait(/持有 Secret Gist/);
  if(update)await wait(/避免多台设备/);
  if(!update||provider==='gitlab')await shot(provider+(update?'-update':'-preview'));
  await click('确认上传');
  await button('完成').waitFor();
  assert.equal(await field('片段 ID').inputValue(),fixtures[provider].id);
  if(!update&&provider==='gitlab')await shot('created');
  await click('完成');
}
async function cancel(){
  await click('取消');
  await dialog().waitFor({state:'hidden'});
}
try{
  await mkdir(evidence,{recursive:true});
  await serve();
  for(const folder of ['a','b','copy']){
    const home=join(work,folder);
    await mkdir(home);
    offlineProfile.createOfflineProfile(home);
  }
  await boot('a');
  await saveQuery('演示收藏','SELECT 932');
  for(const provider of Object.keys(fixtures)){
    await ready(provider);
    if(provider==='github'){
      await field('位置').selectOption('gitee');
      assert.ok(!(await field('访问令牌').inputValue()));
      assert.ok(!(await field('同步口令').inputValue()));
      await cancel();
      await ready(provider);
    }
    await upload(provider);
  }
  assert.deepEqual(writes,['github POST','gitee POST','gitlab POST']);
  assert.equal((await profiles()).length,3);
  assert.ok(safe(JSON.stringify(await profiles()))===JSON.stringify(await profiles()));
  console.log('PASS three encrypted uploads via local HTTPS, private visibility, separate credentials, readback and saved IDs');
  await app.close();
  await boot('a');
  await page.locator('button[title="切换深色主题"]').click();
  await ready('gitlab',{saved:true});
  await field('访问令牌').fill(fixtures.gitlab.token);
  await field('GitLab 实例地址').fill(instance+'2');
  assert.ok(!(await field('访问令牌').inputValue()));
  assert.equal(await field('片段 ID').inputValue(),'');
  assert.ok(!(await field(remember).isChecked()));
  assert.ok(await button('预览上传').isDisabled());
  await cancel();
  for(const provider of Object.keys(fixtures)){
    await ready(provider,{saved:true});
    await upload(provider,true);
  }
  assert.deepEqual(writes.slice(3),['github PATCH','gitee PATCH','gitlab PUT']);
  console.log('PASS restart, credential isolation between deployments, confirmed updates using protected tokens');
  const transfer=send=>transferServices({app,page,work,send,phrase,logins:3,secrets:Object.values(fixtures).map(s=>s.token)});
  const prior=requests;
  await transfer(true);
  await app.close();
  await boot('copy');
  await transfer(false);
  assert.equal(requests,prior);
  assert.deepEqual(await queries(),[]);
  await app.close();
  await boot('copy');
  assert.equal((await profiles()).length,3);
  for(const provider of Object.keys(fixtures)){
    await ready(provider,{saved:true,send:false});
    await click('预览恢复');
    await button('确认恢复').waitFor();
    await cancel();
  }
  assert.equal(writes.length,6);
  console.log('PASS three snippet logins migrated without requests or SQL, verified saved tokens via HTTPS after restart');
  await app.close();
  await boot('b');
  await ready('gitlab',{existing:true,send:false});
  for(const [key,expected] of [['denied',/服务拒绝访问/],['redirect',/接口发生跳转/],['public',/可见性/]]){
    mode=key;
    const before=requests;
    await click('预览恢复');
    await wait(expected);
    assert.equal(requests,before+1);
    assert.ok(!(await dialog().innerText()).includes(fixtures.gitlab.token));
  }
  mode='wait';
  const before=requests;
  await click('预览恢复');
  for(let n=0;requests===before&&n<100;n++)await new Promise(done=>setTimeout(done,30));
  assert.ok(requests>before);
  await click('停止');
  await wait(/同步已取消/);
  for(let n=0;!aborted&&n<100;n++)await new Promise(done=>setTimeout(done,30));
  assert.ok(aborted);
  mode='';
  await click('预览恢复');
  await button('确认恢复').waitFor();
  await shot('restore');
  await cancel();
  assert.deepEqual(await queries(),[]);
  assert.deepEqual(await profiles(),[]);
  await ready('gitlab',{existing:true});
  await click('预览上传');
  await wait(/另一台设备/);
  await cancel();
  assert.equal(writes.length,6);
  console.log('PASS denied, redirect, public response, cancellation, and preview alone cannot allow overwrite');
  await ready('gitlab',{existing:true,send:false});
  await click('预览恢复');
  await click('确认恢复');
  await dialog().waitFor({state:'hidden'});
  assert.deepEqual(await queries(),['SELECT 932']);
  await saveQuery('第二台','SELECT 933');
  await ready('gitlab',{saved:true});
  await upload('gitlab',true);
  const last=fixtures.gitlab.value;
  await app.close();
  await boot('a');
  await ready('gitlab',{saved:true});
  await click('预览上传');
  await wait(/另一台设备/);
  assert.ok(await dialog().getByRole('alert').evaluate(el=>
    el.getBoundingClientRect().bottom<=el.closest('dialog').querySelector('footer').getBoundingClientRect().top));
  await shot('conflict');
  await click('移除本机记录');
  await click('保留记录');
  await click('移除本机记录');
  await click('确认移除');
  await page.waitForFunction(el=>el.isConnected && el.value==='' && !el.matches(':disabled'),
    await field('片段 ID').elementHandle(),{timeout:10000});
  assert.equal(await button('移除本机记录').count(),0);
  assert.equal(await field('片段 ID').inputValue(),'');
  assert.ok(await button('预览上传').isDisabled());
  await cancel();
  assert.equal((await profiles()).length,2);
  await page.evaluate(pass=>window.nexusApi.security.configure('',pass,5,true),master);
  await page.evaluate(pass=>window.nexusApi.security.clearCredentials(pass),master);
  await page.waitForFunction(async()=>window.nexusApi && (await window.nexusApi.workspace.syncProfiles()).every(p=>!p.hasToken));
  assert.deepEqual((await profiles()).map(p=>p.provider).sort(),['gitee','github']);
  assert.equal(writes.length,7);
  assert.ok(last===fixtures.gitlab.value);
  assert.deepEqual(errors,[]);
  console.log('PASS restored SQL on a second workspace, stale uploader blocked, local forget and clear preserve the remote');
}catch(e){
  console.error(safe(e.stack||e).slice(0,1120));
  if(page&&!page.isClosed())console.error(safe((await dialog().getByRole('alert').allTextContents()).join(' ')).slice(0,360));
  if(errors.length)console.error(safe(errors[0]).slice(0,300));
  process.exitCode=1;
}finally{
  await app?.close().catch(()=>{});
  server?.closeAllConnections();
  server?.close();
  if(dirname(resolve(work))===resolve(tmpdir()) && basename(work).startsWith('cb-snippet-qa-'))
    await rm(work,{recursive:true,force:true,maxRetries:6,retryDelay:300});
}
