// Built CLI, real TLS WebDAV fixture, two browser sessions, optional Electron interoperability.
// All user data and trust anchors belong to this invocation.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {once} from 'node:events';
import {copyFile,mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {chromium,_electron} from 'playwright';
import {unzipSync} from 'fflate';
import {setTimeout as wait} from 'node:timers/promises';

const root=await mkdtemp(join(tmpdir(),'connbase-websync-'));
const env={...process.env};
for(const key of Object.keys(env))if(/^(CONNBASE_|NODE_PATH|NODE_TLS_REJECT_UNAUTHORIZED|ELECTRON_RUN_AS_NODE|NEXUS_|VITE_DEV_SERVER_URL)/.test(key))delete env[key];
const evidence=resolve(process.env.CONNBASE_TEST_EVIDENCE||'release/qa/web-sync');
const random=()=>randomBytes(32).toString('hex');
const sha=v=>createHash('sha256').update(v).digest('hex');
const keys=[random(),random(),random()],phrase=randomUUID(),secret=randomUUID(),user='fixture';
const auth='Basic '+Buffer.from(user+':'+secret).toString('base64');
const profile=join(root,'profile.json'),dbPath=join(root,'data.sqlite'),driver=join(root,'sqlite.cbp');
let daemon,url,server,proc,browser,app,page,original,origin,remote,writes=0,requests=0,hold=false,interrupted=0;
const errors=[];
const click=label=>page.getByRole('button',{name:label,exact:true}).click();
const field=id=>page.locator('#ws-'+id);
const message=async text=>{
  await page.waitForFunction(t=>{
    const e=document.getElementById('ws-message');
    return e.dataset.error==='true'||e.textContent.includes(t);
  },text);
  const result=await field('message').innerText();
  assert.ok(result.includes(text),result);
};
const checkLayout=async()=>{
  assert.ok(await page.evaluate(()=>[document.documentElement,document.getElementById('ws'),document.getElementById('ws-body')]
    .every(e=>e.scrollWidth<=e.clientWidth+1)));
  assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
};
// Optional isolated Python interpreter with WsgiDAV installed. No WebDAV credentials on argv.
async function startDav(){
  await mkdir(join(root,'share'));
  daemon=spawn(process.env.CONNBASE_TEST_WSGIDAV,['-I','-u','-c',`
import io, os, ssl, sys
from wsgidav.wsgidav_app import WsgiDAVApp
from wsgiref.simple_server import make_server, WSGIRequestHandler
class Quiet(WSGIRequestHandler):
    def log_message(self, *args):
        pass
password = sys.stdin.readline().strip()
app = WsgiDAVApp({
    "provider_mapping": {"/": os.path.abspath("share")}, "verbose": 0,
    "http_authenticator": {"accept_basic": True, "accept_digest": False, "default_to_digest": False},
    "simple_dc": {"user_mapping": {"*": {"fixture": {"password": password}}}}
})
# wsgiref exposes a socket with no EOF until the peer closes it. WsgiDAV streams until EOF.
def bounded(environ, start):
    size = int(environ.get("CONTENT_LENGTH") or "0")
    if not 0 <= size <= 13*1024*1024:
        raise ValueError("invalid fixture length")
    environ["wsgi.input"] = io.BytesIO(environ["wsgi.input"].read(size))
    return app(environ, start)
httpd = make_server("127.0.0.1", 0, bounded, handler_class=Quiet)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("fixture.pem","fixture.key")
httpd.socket = context.wrap_socket(httpd.socket, server_side=True)
print(httpd.server_port)
httpd.serve_forever()
`],{cwd:root,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
  daemon.stdin.end(secret+'\n');
  const [out]=await Promise.race([once(daemon.stdout,'data',{signal:AbortSignal.timeout(15000)}),
    once(daemon,'exit').then(()=>{throw Error('WsgiDAV could not start');})]);
  const port=out.toString().trim();assert.match(port,/^\d+$/);
  url='https://127.0.0.1:'+port+'/workspace.zip';
}
async function fixture(){
  execFileSync(process.env.CONNBASE_TEST_OPENSSL||'openssl',[
    'req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','fixture.key','-out','fixture.pem'
  ],{cwd:root,windowsHide:true,stdio:'pipe',timeout:15000});
  env.NODE_EXTRA_CA_CERTS=join(root,'fixture.pem');
  if(process.env.CONNBASE_TEST_WSGIDAV)return startDav();
  server=createServer({cert:await readFile(env.NODE_EXTRA_CA_CERTS),key:await readFile(join(root,'fixture.key'))},(req,res)=>{
    requests++;
    if(req.url!=='/workspace.zip'||req.headers.authorization!==auth||req.headers.cookie||
       !['ConnBase','WebSync Fixture/1'].includes(req.headers['user-agent'])){
      errors.push('unexpected request');res.writeHead(403).end();return;
    }
    if(hold){
      res.on('close',()=>{if(!res.writableEnded)interrupted++;});
      res.writeHead(200);res.write('pending');return;
    }
    if(req.method==='GET'){
      if(!remote){res.writeHead(404).end();return;}
      res.writeHead(200,{ETag:'"'+writes+'"'}).end(remote);return;
    }
    if(req.method!=='PUT'||req.headers['content-type']!=='application/zip'||
        (remote?req.headers['if-match']!=='"'+writes+'"':req.headers['if-none-match']!=='*')){
      errors.push('unexpected write');res.writeHead(412).end();return;
    }
    const chunks=[];
    req.on('data',b=>chunks.push(b)).on('end',()=>{
      remote=Buffer.concat(chunks);writes++;res.writeHead(201).end();
    });
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  url='https://127.0.0.1:'+server.address().port+'/workspace.zip';
}
async function boot(){
  await mkdir(evidence,{recursive:true});
  env.CONNBASE_WEB_SYNC_DIR=join(root,'vaults');
  env.CONNBASE_WEB_SYNC_KEY_FILE=join(root,'service.key');
  env.CONNBASE_WEBDAV_USER_AGENT='WebSync Fixture/1';
  await mkdir(env.CONNBASE_WEB_SYNC_DIR);
  await writeFile(env.CONNBASE_WEB_SYNC_KEY_FILE,random(),{mode:0o600});
  const db=new DatabaseSync(dbPath);
  try{db.exec('CREATE TABLE demo(id INTEGER PRIMARY KEY,label TEXT);INSERT INTO demo VALUES(1,\'first\'),(2,\'second\')');}
  finally{db.close();}
  original=await readFile(dbPath);
  await copyFile(join(process.env.CONNBASE_TEST_DEV_CBP_DIR||'examples/optional','sqlite.cbp'),driver);
  const name='sample',operations=['schema','rows'];
  const connections=[{id:name,driver:'sqlite',file:'data.sqlite',package:'sqlite.cbp',sha256:sha(await readFile(driver)),
    tables:[{id:'items',name:'demo',columns:['id','label'],operations}]}];
  const webGrants=keys.map((k,i)=>({id:'grant'+i,tokenSha256:sha(k),expiresAt:new Date(Date.now()+3600000).toISOString(),
    tables:[{connection:name,table:'items',operations:i===0?operations:['schema']}],
    sync:i===2?null:{workspace:'work'+i,targets:[url],sources:i===0?[name]:[]}}));
  await writeFile(profile,JSON.stringify({schemaVersion:3,connections,webGrants}));
  const cli=join(root,'cli.cjs');
  await copyFile('dist-electron/cli.cjs',cli);
  proc=spawn(process.execPath,[cli,'--profile',profile,'web','--port','0'],
    {cwd:root,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const [out]=await Promise.race([once(proc.stdout,'data',{signal:AbortSignal.timeout(18000)}),
    once(proc,'exit').then(()=>{throw Error('CLI stopped');})]);
  origin=out.toString().trim();assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  browser=await chromium.launch();
  page=await browser.newPage({viewport:{width:1000,height:790},colorScheme:'light'});
  page.setDefaultTimeout(11000);
  page.on('pageerror',e=>errors.push(e.name));
  page.on('dialog',d=>d.accept());
  await page.goto(origin);
}
async function login(i){
  await page.getByLabel('访问令牌').fill(keys[i]);
  await click('查看已授权的表');
  await page.getByText(/2 个字段/).waitFor();
}
async function open(){
  await click('同步工作台');
  await field('title').waitFor();
}
async function logout(){
  await click('退出');
  await page.locator('#login').waitFor();
  assert.ok(!await page.locator('#workspace').isVisible());
  assert.ok(await page.evaluate(()=>[...document.querySelectorAll('textarea,input[type=password]')].every(e=>!e.value)));
}
async function signInDav(send){
  await click(send?'上传备份':'恢复备份');
  await field('user').fill(user);await field('secret').fill(secret);
  await field('password').fill(phrase);
  if(send)await field('repeat').fill(phrase);
}
async function preview(text){
  await click(text);await message('3 分钟');
  const body=await page.locator('#ws').innerText();
  for(const value of [user+':'+secret,phrase,secret,keys[0],'SELECT 73'])assert.ok(!body.includes(value));
  await checkLayout();
}
async function upload(){
  await login(2);
  assert.ok(!await page.locator('#workspace').isVisible());
  await logout();
  await login(0);
  await open();
  await field('theme').selectOption('dark');await field('limit').fill('1');
  await click('保存偏好');await message('已保存浏览偏好');
  assert.equal(await page.evaluate(()=>document.documentElement.dataset.cbTheme),'dark');
  await click('导入连接信息');await message('连接信息已导入');
  await field('title').fill('报表 <em>今日</em>');await field('text').fill('SELECT 73');
  await click('保存 SQL');await message('已保存 SQL');
  await signInDav(true);
  await click('加密保存 WebDAV 账号');await message('账号已加密保存');
  assert.equal(await field('secret').inputValue(),'');
  await field('interval').selectOption('1');
  await page.locator('summary').filter({hasText:'SQL 收藏'}).click();
  await field('scope').getByLabel('全部',{exact:false}).filter({visible:true}).check();
  await preview('预览上传');
  await page.locator('#ws').screenshot({path:join(evidence,'web-upload.png')});
  await click('确认上传');await message('上传完成');
  if(daemon)remote=await readFile(join(root,'share','workspace.zip'));
  else assert.equal(writes,1);
  const files=unzipSync(remote);
  assert.deepEqual(Object.keys(files),['workspace.cbsync']);
  const raw=Buffer.from(files['workspace.cbsync']).toString();
  assert.equal(JSON.parse(raw).version,5);
  for(const s of ['SELECT 73',secret,phrase,'报表',keys[0],dbPath])assert.ok(!raw.includes(s));
  await field('title').fill('更新后');await field('text').fill('SELECT 74');
  await click('保存 SQL');await message('已保存 SQL');
  const initial=sha(remote);
  if(process.argv.includes('--timer')){
    await page.setViewportSize({width:960,height:768});
    const by=Date.now()+98000;
    while(Date.now()<by){
      if(daemon)remote=await readFile(join(root,'share','workspace.zip'));
      if(sha(remote)!==initial)break;
      await wait(750);
    }
    await page.waitForTimeout(1500);
    await click('立即检查');await message('内容未变化');
    console.log('PASS real one-minute automatic upload and unchanged next check');
  }else{
    await click('立即检查');await message('已上传并核验');
  }
  if(daemon)remote=await readFile(join(root,'share','workspace.zip'));
  else assert.equal(writes,2);
  assert.notEqual(sha(remote),initial);
  await click('关闭');await click('数据');await page.getByText('第 1 页 · 1 行').waitFor();
  await logout();
  console.log('PASS browser save, masked account, conditional ZIP create and scheduled update, theme and page size');
}
async function restore(){
  await page.setViewportSize({width:375,height:640});
  await login(1);await open();
  assert.equal(await field('sql').locator('option').count(),1);
  assert.ok(!await field('source').isVisible());
  await signInDav(false);
  await field('password').fill(randomUUID());
  await click('读取并预览');await message('无法读取快照');
  await field('password').fill(phrase);
  await preview('读取并预览');
  await page.locator('summary').filter({hasText:'SQL 收藏'}).click();
  const row=field('scope').getByLabel('更新后');
  await row.uncheck();await preview('重新预览');
  assert.ok((await field('summary').innerText()).includes('仅恢复所选内容'));
  await page.locator('summary').filter({hasText:'SQL 收藏'}).click();
  await row.check();await preview('重新预览');
  await page.locator('#ws').screenshot({path:join(evidence,'web-restore.png')});
  await click('确认恢复');await message('恢复完成');
  await field('sql').selectOption({label:'更新后'});
  await page.waitForFunction(()=>document.getElementById('ws-text').value==='SELECT 74');
  assert.equal(await page.evaluate(()=>document.documentElement.dataset.cbTheme),'dark');
  assert.equal(await field('entries').locator('li').count(),1);
  await checkLayout();
  await click('关闭');
  assert.ok(await page.locator('#rows').isDisabled());
  assert.equal(await page.locator('#db option').count(),1);
  if(daemon){
    await logout();
    console.log('PASS real WsgiDAV ZIP restore, preview reselection, narrow layout and read grants');
    return;
  }
  await open();
  await signInDav(false);
  hold=true;
  const before=requests;
  await click('读取并预览');
  for(let i=0;i<40&&requests===before;i++)await wait(100);
  assert.ok(requests>before);
  const raw=JSON.parse(await readFile(profile,'utf8'));
  raw.webGrants.splice(1,1);
  await writeFile(profile,JSON.stringify(raw));
  await page.locator('#login').waitFor();
  assert.equal(interrupted,1);hold=false;
  assert.equal(await field('password').inputValue(),'');
  assert.equal(writes,2);
  console.log('PASS second grant, wrong phrase, scoped re-preview, SQL restore, intact read grants, narrow layout, in-flight revocation');
}

async function desktop(){
  if(!process.env.CONNBASE_TEST_EXE)return;
  const {default:fixtures}=await import('../dist-fixtures/offline-profile.cjs');
  const home=join(root,'desktop');
  await mkdir(home);fixtures.createOfflineProfile(home,{},[]);
  const config={...env};
  for(const key of Object.keys(config))if(key.startsWith('CONNBASE_'))delete config[key];
  app=await _electron.launch({executablePath:resolve(process.env.CONNBASE_TEST_EXE),env:config,
    args:['--user-data-dir='+home],timeout:35000});
  const desk=await app.firstWindow({timeout:25000});
  assert.equal(resolve(await app.evaluate(({app})=>app.getPath('userData'))),resolve(home));
  await desk.context().setOffline(true);
  await app.evaluate(()=>{globalThis.fetch=async()=>{throw Error('offline');};});
  desk.on('pageerror',e=>errors.push(e.name));
  desk.setDefaultTimeout(13000);
  const button=name=>desk.getByRole('button',{name,exact:true});
  const dialog=desk.getByRole('dialog');
  const label=name=>dialog.getByLabel(name,{exact:true});
  await button('同步工作台').click();
  await label('操作').selectOption('receive');await label('位置').selectOption('webdav');
  await label('WebDAV 文件地址').fill(url);await label('WebDAV 用户名').fill(user);
  await label('应用密码').fill(secret);await label('同步口令').fill(phrase);
  await button('预览恢复').click();
  await button('确认恢复').click();
  await dialog.waitFor({state:'hidden'});
  const result=await desk.evaluate(async()=>{
    const {connections,workspace}=window.nexusApi;
    const c=(await connections.list()).connections[0];
    return [c.name,!!c.filePath,!!c.savedSecrets?.length,(await workspace.getSnippets())[0].content,
      (await workspace.getSettings()).theme];
  });
  assert.deepEqual(result,['sample',false,false,'SELECT 74','dark']);
  console.log('PASS Windows desktop restored the browser ZIP, SQL and theme without the server SQLite path or any credential');
}
try{
  await fixture();await boot();await upload();await restore();await desktop();
  assert.deepEqual(errors,[]);assert.deepEqual(await readFile(dbPath),original);
} catch(e){
  if(page&&!page.isClosed())console.error('UI',await field('message').textContent().catch(()=>''),errors);
  throw e;
} finally{
  if(app)await app.close();
  if(browser)await browser.close();
  if(proc&&proc.exitCode===null){const exit=once(proc,'exit');proc.kill();await exit;}
  if(server){server.close();server.closeAllConnections();}
  if(daemon&&daemon.exitCode===null){const closed=once(daemon,'exit');daemon.kill();await closed;}
  await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:250});
}
