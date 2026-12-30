// Two disposable workspaces and a WebDAV fixture. No cloud accounts or changes to the system trust store.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const exe=process.env.CONNBASE_TEST_EXE;
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NEXUS_|DEEPSEEK_|NODE_TLS_REJECT_UNAUTHORIZED)/i.test(key))delete env[key];
}
const work=await mkdtemp(join(tmpdir(),'cb-sync-qa-'));
const evidence=resolve(process.env.CONNBASE_TEST_EVIDENCE||join(project,'release','qa','sync'));
const file=join(work,'workspace.cbsync');
const user='local-tester',secret=randomUUID(),phrase=randomUUID(),dbSecret=randomUUID();
const auth='Basic '+Buffer.from(user+':'+secret).toString('base64');
const id=randomUUID();
const connection={id,name:'库存工作台',host:'inventory.example.test',type:'mysql',env:'dev',
  password:dbSecret,port:3306,readOnly:true,tags:['库存'],groupId:'grp-local',
  ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
  ssl:{enabled:false,rejectUnauthorized:true},createdAt:'',updatedAt:''};
const errors=[];
let stopped=0;
let app,page,server,url,mode='normal',remote='',rev=0,creates=0,updates=0,requests=0;

async function serve(){
  execFileSync(process.env.CONNBASE_TEST_OPENSSL||'openssl',[
    'req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','fixture.key','-out','fixture.pem'
  ],{cwd:work,windowsHide:true,stdio:'pipe',timeout:15000});
  env.NODE_EXTRA_CA_CERTS=join(work,'fixture.pem');
  const cert=await readFile(env.NODE_EXTRA_CA_CERTS);
  server=createServer({cert,key:await readFile(join(work,'fixture.key'))},(req,res)=>{
    requests++;
    if(req.url!=='/workspace.cbsync'||req.headers.authorization!==auth||req.headers.cookie){
      errors.push('unexpected HTTP request');res.writeHead(403).end();return;
    }
    if(mode==='denied'){res.writeHead(401).end();return;}
    if(mode==='redirect'){res.writeHead(302,{Location:'/unwanted'}).end();return;}
    if(mode==='oversize'){res.writeHead(200,{'Content-Length':15*1024*1024}).end();return;}
    if(mode==='wait'){
      res.on('close',()=>{if(!res.writableEnded)stopped++;});
      res.writeHead(200);res.write('pending');return;
    }
    if(req.method==='GET'){
      if(!remote){res.writeHead(404).end();return;}
      res.writeHead(200,{ETag:'"'+rev+'"','Set-Cookie':'unused=123; Secure'}).end(remote);return;
    }
    if(req.method!=='PUT'){errors.push('unexpected verb');res.writeHead(405).end();return;}
    if(remote ? req.headers['if-match']!=='"'+rev+'"' : req.headers['if-none-match']!=='*'){
      errors.push('missing conditional write');res.writeHead(412).end();return;
    }
    if(mode==='conflict'){res.writeHead(412).end();return;}
    let body='';
    req.setEncoding('utf8').on('data',s=>{body+=s;}).on('end',()=>{
      if(remote)updates++;else creates++;
      remote=body;rev++;res.writeHead(201).end();
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  url='https://127.0.0.1:'+server.address().port+'/workspace.cbsync';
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
  await app.evaluate(({BrowserWindow,dialog},file)=>{
    globalThis.fetch=async()=>{throw Error('offline');};
    BrowserWindow.getAllWindows()[0].setSize(960,600);
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
    dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
  },file);
  page.setDefaultTimeout(10000);
  page.on('pageerror',e=>errors.push(e.name));
  await page.context().setOffline(true);
  await button('同步工作台').waitFor();
}
async function ready(send,web){
  await click('同步工作台');
  assert.ok(await field('操作').evaluate(el=>el===document.activeElement));
  if(!send)await field('操作').selectOption('receive');
  if(web){
    await field('位置').selectOption('webdav');
    await field('WebDAV 文件地址').fill(url);
    await field('WebDAV 用户名').fill(user);
    await field('应用密码').fill(secret);
  }
  await field('同步口令').fill(phrase);
  if(send){
    assert.ok(!(await field('包含收藏的 SQL').isChecked()));
    await field('再次输入同步口令').fill('mismatch');
    assert.ok(await button(web?'预览上传':'选择文件并预览').isDisabled());
    await field('再次输入同步口令').fill(phrase);
    await field('包含收藏的 SQL').check();
  }
  assert.equal(await field('同步口令').getAttribute('type'),'password');
}
async function preview(label){
  await click(label);
  await dialog().getByRole('button',{name:'返回修改'}).or(dialog().getByRole('alert')).first().waitFor();
  const err=dialog().getByRole('alert');
  if(await err.count())throw Error(await err.innerText());
  assert.ok(await button('返回修改').evaluate(el=>el===document.activeElement));
}
async function apply(label){
  await click(label);
  await dialog().waitFor({state:'hidden'});
}
async function shot(name){
  assert.ok(await dialog().evaluate(el=>el.scrollWidth<=el.clientWidth+2 && el.getBoundingClientRect().bottom<=innerHeight));
  const text=await dialog().innerText();
  for(const s of [secret,phrase,dbSecret,auth,'SELECT 37'])assert.ok(!text.includes(s));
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
async function state(){
  return page.evaluate(async()=>{
    const {connections,workspace}=window.nexusApi;
    const list=(await connections.list()).connections,snippets=await workspace.getSnippets();
    return {names:list.map(c=>c.name),protected:list.map(c=>!!c.savedSecrets?.length),
      settings:await workspace.getSettings(),queries:snippets.map(s=>s.content).sort()};
  });
}

async function services(){
  for(const name of ['source','target']){
    const home=join(work,name);
    await mkdir(home);
    offlineProfile.createOfflineProfile(home,{},name==='source'?[connection]:[]);
  }
  const confirm=response=>app.evaluate(({dialog},response)=>{
    dialog.showMessageBox=async(_owner,options)=>{
      if(options.title!=='确认工作台同步'||options.cancelId!==0||options.defaultId!==0||
        !options.detail.includes('含 1 项同步服务凭据'))throw Error('Expected one service credential');
      return {response};
    };
  },response);
  const profiles=()=>page.evaluate(()=>window.nexusApi.workspace.syncDavProfiles());
  const status=()=>page.evaluate(()=>window.nexusApi.workspace.syncStatus());
  const choose=async()=>{
    await dialog().locator('summary').filter({hasText:'同步服务凭据'}).click();
    const item=dialog().getByRole('checkbox',{name:/WebDAV/});
    assert.equal(await item.isChecked(),false);
    await item.focus();
    await page.keyboard.press('Space');
    assert.equal(await item.isChecked(),true);
  };
  const useSaved=async send=>{
    await click('同步工作台');
    if(!send)await field('操作').selectOption('receive');
    await field('位置').selectOption('webdav');
    await field('本机 WebDAV 账号').selectOption({index:1});
    assert.equal(await field('应用密码').count(),0);
    assert.equal(await field('WebDAV 文件地址').inputValue(),url);
    assert.equal(await field('WebDAV 文件地址').isEditable(),false);
    await field('同步口令').fill(phrase);
    if(send){
      await field('再次输入同步口令').fill(phrase);
      await field('包含收藏的 SQL').check();
    }
  };
  await boot('source');
  await ready(true,true);
  await click('加密保存 WebDAV 账号');
  await field('本机 WebDAV 账号').waitFor();
  assert.equal(requests,0);
  assert.equal(await field('应用密码').count(),0);
  const [saved]=await profiles();
  assert.equal(saved.url,url);
  assert.ok(!JSON.stringify(saved).includes(secret));
  await field('定时上传').selectOption('60');
  await click('选择保存内容');
  await choose();
  await click('使用所选内容');
  await preview('预览上传');
  await dialog().getByText(/选中的同步服务凭据将写入远端加密快照/).waitFor();
  assert.ok(!(await dialog().innerText()).includes('应用密码和同步口令仅加密保存在本机'));
  await shot('remote-warning');
  await click('取消');
  await dialog().waitFor({state:'hidden'});
  assert.equal(creates,0);
  assert.equal(await status(),null);
  await useSaved(true);
  console.log('PASS scheduled preview warns about selected service credentials, cancellation left remote and timer untouched');
  await preview('预览上传');
  await apply('确认上传');
  assert.equal(creates,1);
  assert.equal(await status(),null);
  await app.close();
  const initial=requests;
  await boot('source');
  await page.locator('button[title="切换深色主题"]').click();
  await ready(true,false);
  await click('选择保存内容');
  for(const name of ['连接','收藏 SQL','界面设置'])await click('清空'+name);
  await choose();
  await shot('services-dark');
  await click('使用所选内容');
  await confirm(0);
  await preview('选择文件并预览');
  await click('确认保存');
  await dialog().getByText(/已取消敏感内容/).waitFor();
  await assert.rejects(readFile(file),{code:'ENOENT'});
  await confirm(1);
  await preview('选择文件并预览');
  await apply('确认保存');
  const raw=await readFile(file,'utf8');
  assert.equal(JSON.parse(raw).version,5);
  for(const value of [url,user,secret,phrase,auth,saved.id])assert.ok(!raw.includes(value));
  console.log('PASS independent WebDAV profile, real authenticated HTTPS, restart, keyboard selection, native denial and encrypted v5 file');
  await app.close();
  await boot('target');
  await confirm(1);
  await ready(false,false);
  await preview('选择文件并预览');
  assert.ok(await button('确认恢复').isDisabled());
  await shot('unchecked');
  await click('选择恢复内容');
  await choose();
  await click('更新预览');
  await dialog().getByText(/同步服务 · WebDAV/).waitFor();
  await shot('review-light');
  await apply('确认恢复');
  assert.equal(requests,initial);
  assert.equal(await status(),null);
  assert.deepEqual((await state()).names,[]);
  const [restored]=await profiles();
  assert.notEqual(restored.id,saved.id);
  assert.ok(!JSON.stringify(restored).includes(secret));
  await app.close();
  await boot('target');
  await useSaved(false);
  assert.equal(requests,initial);
  await shot('saved-account');
  const rejected=await page.evaluate(async({url,profileId,phrase})=>{
    const scope={models:'all',modelSecrets:[],serviceSecrets:[],panels:[],connections:'all',profiles:'all',
      connectionSecrets:[],profileSecrets:[],snippets:'all',settings:'all',pins:true};
    try{
      await window.nexusApi.workspace.syncPreview({direction:'receive',destination:{kind:'savedDav',url,profileId},scope,password:phrase});
      return false;
    }catch(e){return String(e).includes('地址不符');}
  },{url:url.replace('workspace','other'),profileId:restored.id,phrase});
  assert.ok(rejected);
  assert.equal(requests,initial);
  await preview('预览恢复');
  await apply('确认恢复');
  assert.deepEqual((await state()).names,[connection.name]);
  assert.ok(requests>initial);
  console.log('PASS no default import, no service traffic, changed local ID, no password in UI, wrong path rejected before GET, restart and HTTPS restore');
  await useSaved(true);
  await field('定时上传').selectOption('60');
  await preview('预览上传');
  await apply('上传并开启定时任务');
  assert.equal((await status()).minutes,60);
  const last=requests;
  await useSaved(false);
  await click('移除 WebDAV 账号');
  await click('确认移除 WebDAV 账号');
  await field('应用密码').waitFor();
  assert.equal(await status(),null);
  assert.equal(requests,last);
  assert.deepEqual(await profiles(),[]);
  await app.close();
  await boot('target');
  assert.deepEqual(await profiles(),[]);
  assert.equal(await status(),null);
  assert.equal(updates,1);
  assert.deepEqual(errors,[]);
  console.log('PASS explicit scheduled update, account removal closed dependent task only, restart without stored password or timer');
}

async function credentials(){
  for(const name of ['sender','receiver']){
    const home=join(work,name);
    await mkdir(home);
    offlineProfile.createOfflineProfile(home,{},name==='sender'?[connection]:[]);
  }
  const allow=()=>app.evaluate(({dialog})=>{
    dialog.showMessageBox=async(_,options)=>{
      if(options.title!=='确认工作台同步'||options.cancelId!==0||options.defaultId!==0||
        !options.message.includes('2 项登录凭据'))throw Error('Expected two selected logins');
      return {response:1};
    };
  });
  const save=(name,replace)=>page.evaluate(({name,replace})=>window.nexusApi.connections.saveNetworkProfile({
    name,env:'dev',kind:'socks5',host:'gateway.invalid',port:1080,auth:'password',
    username:'qa',password:crypto.randomUUID(),replace,
  }),{name,replace});
  const choose=async()=>{
    await dialog().locator('summary').filter({hasText:'登录凭据'}).click();
    for(const label of [/首个代理 · 密码/,/库存工作台 · 密码/]){
      const item=dialog().getByRole('checkbox',{name:label});
      assert.ok(!await item.isChecked());
      await item.check();
    }
  };
  await boot('sender');
  await allow();
  const {id,revision}=await save('首个代理');
  await ready(true,true);
  await field('定时上传').selectOption('60');
  await click('选择保存内容');
  await click('全选网络配置');
  await choose();
  await click('使用所选内容');
  await preview('预览上传');
  await shot('schedule-logins');
  await apply('上传并开启定时任务');
  assert.equal(creates,1);
  await app.close();
  await boot('sender');
  await save('后加代理');
  await click('同步工作台');
  await click('立即检查');
  await dialog().getByText('已上传并核对。').waitFor();
  assert.equal(updates,1);
  assert.equal(JSON.parse(remote).version,5);
  assert.ok([dbSecret,phrase,secret,connection.host].every(s=>!remote.includes(s)));
  await click('取消');
  const before=remote,traffic=requests;
  await save('首个代理',{id,revision});
  await click('同步工作台');
  await click('立即检查');
  await dialog().getByText(/登录凭据已更改/).waitFor();
  await shot('paused-logins');
  assert.equal(requests,traffic);
  assert.ok(remote===before);
  await app.close();
  console.log('PASS approved logins with HTTPS WebDAV, restart and metadata change uploaded, rotated credential paused without making a request');

  await boot('receiver');
  await allow();
  await ready(false,true);
  await preview('预览恢复');
  await dialog().getByText(/快照含 2 项凭据，已选 0 项/).waitFor();
  await click('选择恢复内容');
  await choose();
  assert.equal(await dialog().getByRole('checkbox',{name:/后加代理 · 密码/}).count(),0);
  await click('更新预览');
  await dialog().getByText('将恢复 2 项登录凭据').waitFor();
  await apply('确认恢复');
  const profiles=await page.evaluate(()=>window.nexusApi.connections.networkProfiles());
  assert.deepEqual(profiles.map(p=>p.ready),[true,false]);
  assert.deepEqual((await state()).protected,[true]);
  const local=join(work,'receiver','nexusdb-store.json');
  const saved=await readFile(local,'utf8');
  assert.ok(!saved.includes(dbSecret));
  const old=JSON.stringify({...JSON.parse(remote),version:4});
  await writeFile(file,old);
  await ready(false,false);
  await click('选择文件并预览');
  await dialog().getByText(/无法读取快照/).waitFor();
  assert.ok((await readFile(local,'utf8'))===saved);
  assert.ok((await readFile(file,'utf8'))===old);
  assert.deepEqual(errors,[]);
  console.log('PASS credentials unchecked on receive, later account has metadata only, v4 rejected with source and target preserved');
}

async function selection(){
  for(const name of ['author','reader','copy']){
    const home=join(work,name);
    await mkdir(home);
    offlineProfile.createOfflineProfile(home,{},name==='author'?[connection,{...connection,id:randomUUID(),
      name:'保留在原机',host:'private.example.test',tags:['本机标签']}]:[]);
  }
  const choose=label=>dialog().getByRole('checkbox',{name:label});
  const schedule=()=>page.evaluate(()=>window.nexusApi.workspace.syncStatus());
  await boot('author');
  await page.locator('button[title="切换深色主题"]').click();
  await page.getByRole('separator',{name:'调整侧栏宽度'}).press('ArrowRight');
  for(let i=1;i<=7;i++)await saveQuery('未选查询 '+i,'SELECT '+i);
  const title='月度库存';
  await saveQuery(title,'SELECT 37');
  await ready(true,true);
  await field('定时上传').selectOption('1');
  await click('选择保存内容');
  await click('清空连接');
  await click('清空收藏 SQL');
  await click('清空界面设置');
  assert.ok(await button('使用所选内容').isDisabled());
  await choose(/库存工作台/).focus();
  await page.keyboard.press('Space');
  await click('全选收藏 SQL');
  await field('搜索收藏 SQL').fill('月度');
  await click('只选匹配项');
  assert.ok(await choose(/月度库存/).isChecked());
  await field('搜索收藏 SQL').fill('');
  assert.equal(await dialog().getByRole('checkbox',{name:/未选查询/}).count(),7);
  assert.equal(await dialog().getByRole('checkbox',{name:/未选查询/,checked:true}).count(),0);
  await field('搜索收藏 SQL').fill('月度');
  await choose('主题').check();
  await shot('scope-editor');
  await click('使用所选内容');
  await click('选择保存内容');
  await click('全选连接');
  await click('放弃修改');
  await preview('预览上传');
  await dialog().getByText('查看快照中的连接和 SQL 标题').click();
  const review=await dialog().innerText();
  for(const s of ['库存工作台','月度库存','深色主题','只跟踪选中的 SQL'])assert.ok(review.includes(s));
  for(const s of ['保留在原机','未选查询','SELECT 37','private.example.test','侧栏'])assert.ok(!review.includes(s));
  await shot('scope-send');
  await apply('上传并开启定时任务');
  const job=await schedule();
  assert.equal(job.scope.connections.length,1);
  assert.equal(job.scope.snippets.length,1);
  assert.deepEqual(job.scope.settings,['theme']);
  assert.equal(creates,1);
  assert.equal(updates,0);
  const sent=remote;
  await app.close();
  await boot('author');
  await saveQuery('重启后新增','SELECT 55');
  const before=requests;
  await click('同步工作台');
  await click('立即检查');
  await dialog().getByText(/内容没有变化/).waitFor();
  assert.equal(requests,before);
  await click('取消');
  await page.evaluate(async id=>{
    const api=window.nexusApi.workspace;
    const item=(await api.getSnippets()).find(s=>s.id===id);
    await api.saveSnippet({...item,content:'SELECT 42'});
  },job.scope.snippets[0]);
  await click('同步工作台');
  await click('立即检查');
  await dialog().getByText('已上传并核对。').waitFor();
  assert.equal(updates,1);
  assert.ok(remote!==sent);
  await click('取消');
  await page.evaluate(id=>window.nexusApi.workspace.deleteSnippet(id),job.scope.snippets[0]);
  const saved=remote,traffic=requests;
  await click('同步工作台');
  await click('立即检查');
  await dialog().getByText(/所选条目已变化/).waitFor();
  assert.equal((await schedule()).paused,'scope');
  assert.equal(requests,traffic);
  assert.ok(remote===saved);
  await shot('scope-paused');
  console.log('PASS picker search, keyboard, discard, selected upload, restart, ignored additions and removed selection pause');
  await app.close();
  await boot('reader');
  await ready(false,true);
  await preview('预览恢复');
  await click('选择恢复内容');
  await click('清空连接');
  await click('清空界面设置');
  await shot('scope-receive');
  await click('更新预览');
  await dialog().getByText(/仅恢复所选内容/).waitFor();
  await dialog().getByText(/未绑定连接/).waitFor();
  assert.deepEqual((await state()).queries,[]);
  await shot('scope-partial');
  await apply('确认恢复');
  const partial=await state();
  assert.deepEqual(partial.queries,['SELECT 42']);
  assert.deepEqual(partial.names,[]);
  assert.equal(partial.settings.theme,'light');
  assert.equal(await page.evaluate(async()=>(await window.nexusApi.workspace.getSnippets())[0].connectionId),undefined);
  await ready(true,true);
  await click('预览上传');
  await dialog().getByText(/完整恢复/).waitFor();
  assert.ok(remote===saved);
  await click('取消');
  await app.close();
  await boot('copy');
  await ready(false,true);
  await preview('预览恢复');
  await apply('确认恢复');
  const full=await state();
  assert.deepEqual(full.queries,['SELECT 42']);
  assert.deepEqual(full.names,[connection.name]);
  assert.deepEqual(full.protected,[false]);
  assert.equal(full.settings.theme,'dark');
  assert.notEqual(full.settings.sidebarWidth,256);
  assert.ok(await page.evaluate(async()=>{
    const {workspace,connections}=window.nexusApi;
    return (await workspace.getSnippets())[0].connectionId===(await connections.list()).connections[0].id;
  }));
  assert.deepEqual(errors,[]);
  console.log('PASS second workspace restores only unbound SQL, cannot overwrite, full restore keeps intended binding and theme only');
}

async function complete(){
  for(const name of ['a','b']){
    const home=join(work,name);
    await mkdir(home);
    offlineProfile.createOfflineProfile(home,{},[name==='a'?connection:{...connection,id:randomUUID(),host:'other.example.test'}]);
  }
  await boot('a');
  await saveQuery('按月统计','SELECT 37');
  const split=page.getByRole('separator',{name:'调整侧栏宽度'});
  await split.press('ArrowRight');
  await ready(true,false);
  await preview('选择文件并预览');
  await apply('确认保存');
  const archive=await readFile(file,'utf8');
  for(const s of [dbSecret,phrase,connection.host,'SELECT 37'])assert.ok(!archive.includes(s));
  await ready(true,true);
  await preview('预览上传');
  await shot('light');
  await apply('确认上传');
  assert.equal(creates,1);
  for(const s of [dbSecret,secret,phrase,connection.host,'SELECT 37'])assert.ok(!remote.includes(s));
  console.log('PASS new archive and HTTPS conditional creation, no plaintext credentials, query or endpoint');
  await app.close();
  await boot('b');
  await saveQuery('按月统计','SELECT 41');
  await page.locator('button[title="切换深色主题"]').click();
  await ready(true,true);
  await click('预览上传');
  await dialog().getByText(/另一台设备/).waitFor();
  await click('取消');
  await ready(false,true);
  await preview('预览恢复');
  await dialog().getByText(/另存 2 份副本/).waitFor();
  await dialog().getByText('查看快照中的连接和 SQL 标题').click();
  await dialog().getByText(/inventory\.example\.test/).waitFor();
  await shot('dark');
  await page.keyboard.press('Escape');
  await dialog().waitFor({state:'hidden'});
  assert.equal((await state()).names.length,1);
  await ready(false,true);
  await preview('预览恢复');
  await apply('确认恢复');
  const restored=await state();
  assert.deepEqual(restored.queries,['SELECT 37','SELECT 41']);
  assert.deepEqual(restored.protected,[true,false]);
  assert.equal(restored.settings.sidebarWidth,256);
  assert.equal(restored.settings.theme,'light');
  assert.ok(restored.names[1].includes('同步副本'));
  await page.getByText(restored.names[1],{exact:true}).first().waitFor();
  console.log('PASS two conflicting records, cancel, preserve local passwords, restore without grants and apply layout');
  await ready(false,false);
  await preview('选择文件并预览');
  await apply('确认恢复');
  assert.deepEqual(await state(),restored);
  await app.close();
  await boot('b');
  assert.deepEqual(await state(),restored);
  await ready(true,true);
  await preview('预览上传');
  mode='conflict';
  await click('确认上传');
  await dialog().getByText(/远端快照已变化/).waitFor();
  assert.equal(updates,0);
  mode='normal';
  await preview('预览上传');
  await apply('确认上传');
  assert.equal(updates,1);
  console.log('PASS duplicate restore, restart, concurrent PUT rejected and subsequent matching ETag update verified');
  await app.close();
  await boot('a');
  await ready(true,true);
  await click('预览上传');
  await dialog().getByText(/另一台设备/).waitFor();
  assert.equal(updates,1);
  await click('取消');
  const kept=await state();
  await ready(false,true);
  for(const [kind,pattern] of [['redirect',/跳转/],['oversize',/超过大小/]]){
    mode=kind;
    await click('预览恢复');
    await dialog().getByText(pattern).waitFor();
  }
  mode='wait';
  const before=requests;
  await click('预览恢复');
  for(let i=0;i<80&&requests===before;i++)await new Promise(done=>setTimeout(done,30));
  assert.ok(requests>before);
  await click('停止');
  await dialog().getByText(/已取消/).waitFor();
  await click('取消');
  await writeFile(file,'incomplete');
  await ready(false,false);
  await click('选择文件并预览');
  await dialog().getByText(/无法读取快照/).waitFor();
  assert.equal(await readFile(file,'utf8'),'incomplete');
  assert.deepEqual(await state(),kept);
  assert.deepEqual(errors,[]);
  console.log('PASS stale workstation, redirect, response size, interrupted GET and damaged offline snapshot');
  await click('取消');
  const master=randomUUID();
  await page.evaluate(pass=>window.nexusApi.security.configure('',pass,5,true),master);
  mode='normal';
  const old=await page.evaluate(async ({url,user,secret,phrase})=>{
    const req={direction:'receive',destination:{kind:'webdav',url,username:user,secret},password:phrase,
      scope:{models:'all',modelSecrets:[],serviceSecrets:[],panels:[],connections:'all',profiles:'all',connectionSecrets:[],profileSecrets:[],snippets:'all',settings:'all',pins:true}};
    return (await window.nexusApi.workspace.syncPreview(req)).id;
  },{url,user,secret,phrase});
  async function lockAndUnlock(){
    await page.evaluate(()=>window.nexusApi.security.lock());
    const input=page.getByLabel('主密码 *',{exact:true});
    await input.waitFor();
    await input.fill(master);
    await input.press('Enter');
    await button('同步工作台').waitFor();
  }
  await lockAndUnlock();
  mode='normal';
  await assert.rejects(page.evaluate(({url,user,secret,phrase,old})=>window.nexusApi.workspace.syncApply({
    direction:'receive',destination:{kind:'webdav',url,username:user,secret},password:phrase,scope:{models:'all',modelSecrets:[],serviceSecrets:[],panels:[],connections:'all',profiles:'all',connectionSecrets:[],profileSecrets:[],snippets:'all',settings:'all',pins:true},
  },old),{url,user,secret,phrase,old}),/预览已失效/);
  assert.deepEqual(await state(),kept);
  const cut=stopped;
  mode='wait';
  const start=requests;
  await ready(false,true);
  await click('预览恢复');
  for(let n=0;n<100 && requests===start;n++)await new Promise(done=>setTimeout(done,20));
  assert.ok(requests>start);
  await lockAndUnlock();
  assert.ok(stopped>cut);
  assert.deepEqual(await state(),kept);
  mode='normal';
  await app.close();
  delete env.NODE_EXTRA_CA_CERTS;
  await boot('b');
  await ready(false,true);
  const trusted=requests;
  await click('预览恢复');
  await dialog().getByText(/WebDAV 请求失败/).waitFor();
  assert.equal(requests,trusted);
  assert.deepEqual(await state(),restored);
  assert.deepEqual(errors,[]);
  console.log('PASS lock aborts pending HTTPS, no restore after unlock, untrusted TLS rejected before sending credentials');
  await app.close();
  env.NODE_EXTRA_CA_CERTS=join(work,'fixture.pem');
  await boot('b');
  const schedule=()=>page.evaluate(()=>window.nexusApi.workspace.syncStatus());
  const setup=async()=>{
    await ready(true,true);
    assert.equal(await field('定时上传').inputValue(),'');
    await field('定时上传').selectOption('1');
    await preview('预览上传');
    await dialog().getByText(/应用密码和同步口令仅加密保存在本机/).waitFor();
    await shot('schedule-review');
    await apply('上传并开启定时任务');
  };
  const prior=remote;
  await setup();
  const scheduled=await schedule();
  assert.ok(scheduled.minutes===1 && scheduled.scope.snippets==='all' && scheduled.location===url);
  assert.equal(scheduled.nextCheck-scheduled.lastUpload,60000);
  for(const value of [user,secret,phrase,auth,dbSecret,'SELECT 37']){
    assert.ok(!JSON.stringify(scheduled).includes(value));
    assert.ok(!(await readFile(join(work,'b','nexusdb-store.json'),'utf8')).includes(value));
  }
  const initialWrites=updates;
  await saveQuery('新增的收藏','SELECT 47');
  await app.close();
  await boot('b');
  assert.equal((await schedule()).id,scheduled.id);
  await click('同步工作台');
  await dialog().getByText(/下次检查/).waitFor();
  await shot('schedule-active');
  await click('取消');
  assert.equal(updates,initialWrites);
  console.log('PASS scheduled scope, readback, encrypted local settings and restart. Waiting for the real one-minute timer.');
  const limit=Date.now()+85000;
  while(Date.now()<limit && (updates===initialWrites || (await schedule()).running))
    await new Promise(done=>setTimeout(done,300));
  const after=await schedule();
  assert.equal(updates,initialWrites+1);
  assert.ok(after.lastUpload>=scheduled.nextCheck && !after.running && !after.retry && !after.paused);
  assert.ok(!remote.includes('SELECT 47'));
  const traffic=requests;
  await click('同步工作台');
  await click('立即检查');
  await dialog().getByText(/内容没有变化/).waitFor();
  assert.equal(requests,traffic);
  await click('取消');
  await ready(false,true);
  await preview('预览恢复');
  await dialog().getByText(/恢复后将暂停本机定时上传/).waitFor();
  await dialog().getByText('查看快照中的连接和 SQL 标题').click();
  await dialog().getByText('SQL · 新增的收藏',{exact:true}).waitFor();
  await click('取消');
  console.log('PASS real HTTPS scheduled upload after restart, skip unchanged, remotely verified new saved query');

  await page.evaluate(pass=>window.nexusApi.security.configure('',pass,5,true),master);
  await saveQuery('锁定时不得上传','SELECT 53');
  const scheduledStart=requests,initialStops=stopped;
  mode='wait';
  await click('同步工作台');
  await click('立即检查');
  for(let n=0;n<100 && requests===scheduledStart;n++)await new Promise(done=>setTimeout(done,20));
  assert.ok(requests>scheduledStart);
  await lockAndUnlock();
  assert.ok(stopped>initialStops);
  assert.equal(updates,initialWrites+1);
  assert.equal((await schedule()).id,scheduled.id);
  mode='normal';
  const current=remote;
  remote=prior;rev++;
  await page.locator('button[title="切换深色主题"]').click();
  await click('同步工作台');
  await click('立即检查');
  await dialog().getByText(/定时上传已暂停/).waitFor();
  assert.equal((await schedule()).paused,'remote');
  assert.equal(updates,initialWrites+1);
  assert.ok(remote===prior);
  await shot('schedule-paused');
  await click('关闭定时上传');
  await click('保留任务');
  assert.equal((await schedule()).id,scheduled.id);
  await click('关闭定时上传');
  await click('确认关闭');
  await button('关闭定时上传').waitFor({state:'detached'});
  assert.equal(await schedule(),null);
  await click('取消');
  remote=current;rev++;
  await setup();
  assert.notEqual((await schedule()).id,scheduled.id);
  const savedRemote=remote;
  await saveQuery('权限已经撤销','SELECT 59');
  mode='denied';
  await click('同步工作台');
  const beforeDenied=requests;
  await click('立即检查');
  await dialog().getByText(/拒绝访问/).waitFor();
  assert.equal((await schedule()).paused,'credentials');
  assert.equal(requests,beforeDenied+1);
  assert.ok(remote===savedRemote);
  mode='normal';
  await page.evaluate(pass=>window.nexusApi.security.clearCredentials(pass),master);
  await page.waitForFunction(async()=>window.nexusApi && (await window.nexusApi.workspace.syncStatus())===null);
  assert.ok(remote===savedRemote);
  assert.deepEqual(errors,[]);
  console.log('PASS lock aborts automatic read, remote conflict and refused access pause, disable and clear remove local schedule only');
}
try{
  await mkdir(evidence,{recursive:true});
  await serve();
  if(process.argv.includes('--selection'))await selection();
  else if(process.argv.includes('--services'))await services();
  else if(process.argv.includes('--credentials'))await credentials();
  else await complete();
}catch(e){
  console.error([dbSecret,secret,phrase,auth,work].reduce((s,key)=>s.replaceAll(key,'[redacted]'),String(e.stack||e)).slice(0,1100));
  if(page&&!page.isClosed()){
    const alerts=await dialog().getByRole('alert').allTextContents();
    console.error([dbSecret,secret,phrase,auth,work].reduce((s,key)=>s.replaceAll(key,'[redacted]'),alerts.join(' ')).slice(0,240));
  }
  process.exitCode=1;
}finally{
  await app?.close().catch(()=>{});
  server?.closeAllConnections();
  server?.close();
  await rm(work,{recursive:true,force:true,maxRetries:6,retryDelay:300});
}
