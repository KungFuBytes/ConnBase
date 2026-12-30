// Run after pnpm build. A separate temporary CLI and app trust only the ephemeral reviewer.
import {spawnSync,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:https';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {cp,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {_electron} from 'playwright';

const root=resolve(fileURLToPath(new URL('../',import.meta.url)));
const base=await realpath(tmpdir());
const dir=await mkdtemp(join(base,'connbase-publishers-'));
const profile=join(dir,'profile');
const appDir=join(dir,'app'),out=join(appDir,'dist-electron');
const require=createRequire(import.meta.url);
const env={...process.env};
for(const name of Object.keys(env))if(/^(?:CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_|NODE_OPTIONS)/i.test(name))delete env[name];
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const trust=publicKey.export({type:'spki',format:'pem'});
const temp=process.env.CONNBASE_TEST_EVIDENCE||join(root,'release/qa/publishers');
const errors=[];
let desktop,page;
const cli=join(out,'cli.cjs');
const rootFile=join(dir,'reviewer.pem');
const reviewer={CONNBASE_CATALOG_SIGNING_KEY:rootFile};
const actor=(file)=>({CONNBASE_PUBLISHER_KEY:join(dir,file+'.pem')});
async function host(){
  await mkdir(temp,{recursive:true});
  await writeFile(rootFile,privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600});
  await mkdir(out,{recursive:true});
  await mkdir(profile);
  await writeFile(join(appDir,'package.json'),JSON.stringify({name:'connbase-publisher-check',main:'dist-electron/main.cjs',version:'2.0.0-beta.4'}));
  await cp(join(root,'dist'),join(appDir,'dist'),{recursive:true});
  for(const file of ['preload.cjs','panel-preload.cjs','sandbox.cjs'])await cp(join(root,'dist-electron',file),join(out,file));
  await build({absWorkingDir:root,entryPoints:{main:'src/main/index.ts',cli:'sdk/cli.ts'},
    bundle:true,platform:'node',target:'node22',format:'cjs',outdir:out,outExtension:{'.js':'.cjs'},
    define:{__CONNBASE_UPDATE_ORIGIN__:'""',__CONNBASE_DIAGNOSTICS_ORIGIN__:'""'},external:['electron'],
    plugins:[{name:'temporary-test-identity',setup(builder){
      builder.onLoad({filter:/[\\/]driverTrust\.ts$/},()=>({loader:'ts',contents:'export const DRIVER_PUBLIC_KEY = '+JSON.stringify(trust)}));
    }}]});
  await build({absWorkingDir:root,entryPoints:['sdk/cli.ts'],outfile:join(out,'stock.cjs'),
    bundle:true,platform:'node',target:'node22',format:'cjs',external:['electron']});
}
let server,feedUrl,release,downloads=0,rejected=0;
async function startCatalogServer(){
  execFileSync(process.env.CONNBASE_TEST_OPENSSL||'openssl',[
    'req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','fixture.key','-out','fixture.pem'
  ],{cwd:dir,windowsHide:true,stdio:'pipe',timeout:15000});
  env.NODE_EXTRA_CA_CERTS=join(dir,'fixture.pem');
  server=createServer({cert:await readFile(env.NODE_EXTRA_CA_CERTS),key:await readFile(join(dir,'fixture.key'))},(req,res)=>{
    if(req.url!=='/current.cbtrust'||req.method!=='GET'||req.headers.cookie||req.headers.authorization||
       req.headers.referer||req.headers['accept-encoding']!=='identity'){
      rejected++;res.writeHead(400);res.end();return;
    }
    downloads++;
    if(release==='hold'){
      res.on('close',()=>server.emit('stopped'));
      res.writeHead(200);res.write('partial');
      server.emit('held');return;
    }
    if(!release){res.writeHead(302,{location:'/other.cbtrust'});res.end();return;}
    res.writeHead(200,{'Content-Length':release.length,'Set-Cookie':'ignored=1; Secure'});
    res.end(release);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  feedUrl='https://127.0.0.1:'+server.address().port+'/current.cbtrust';
}
async function settings(){
  const button=btn('发行目录');
  await button.focus();await button.press('Enter');
  const dialog=page.getByRole('dialog',{name:'发行目录'});
  await dialog.waitFor();
  return dialog;
}
async function closeSettings(dialog){
  await btn('完成',dialog).click();
  await dialog.waitFor({state:'hidden'});
}
async function subscribe(){
  const dialog=await settings();
  const input=dialog.getByLabel('签名目录地址');
  const enable=btn('验证并订阅',dialog);
  await input.fill(feedUrl+'?token=forbidden');
  await dialog.getByText(/请输入以 .cbtrust/).waitFor();
  assert.ok(await enable.isDisabled());
  await input.fill(feedUrl);
  for(const accept of [false,true]){
    await desktop.evaluate(({dialog},{accept,url})=>{
      const real=dialog.showMessageBox;
      dialog.showMessageBox=async(...args)=>{
        dialog.showMessageBox=real;
        const o=args.at(-1);
        if(o.defaultId!==0||o.cancelId!==0||!o.detail.includes(url)||!o.detail.includes('撤销记录不能回退'))
          throw Error('Expected a separate source confirmation');
        return {response:accept?1:0};
      };
    },{accept,url:feedUrl});
    await enable.click();
    if(!accept){
      await page.waitForFunction(()=>!document.querySelector('dialog input[type=url]')?.disabled);
      assert.equal(downloads,0);
    }
  }
  await dialog.getByText(/上次核验|下载失败|验证或写入失败|无法保存新订阅/).first().waitFor();
  const state=await page.evaluate(()=>window.nexusApi.tools.publisherFeed());
  assert.ok(!state.error,state.error);
  assert.equal(state.url,feedUrl);
  assert.equal(downloads,1);
  assert.equal((await summary()).serial,2);
  assert.ok(!(await readFile(join(profile,'publisher-feed.json'),'utf8')).includes(feedUrl));
  await input.focus();
  await shot('subscription');
  await closeSettings(dialog);
  console.log('PASS HTTPS subscription needs explicit consent, identical issue skipped and approved address encrypted');
}
async function waitForCatalog(serial){
  const deadline=Date.now()+12000;
  do{
    const current=await summary();
    if(current.serial===serial)return;
    await new Promise(done=>setTimeout(done,100));
  }while(Date.now()<deadline);
  assert.equal((await summary()).serial,serial);
}
async function refreshKey(){
  const dialog=await settings();
  const button=btn('立即检查',dialog);
  for(const [file,reason] of [['modified.cbtrust',/签名无效/],['1.cbtrust',/版本过旧/],[null,/下载失败/]]){
    release=file?await readFile(join(dir,file)):null;
    const before=downloads;
    await button.click();
    await dialog.getByText(reason).waitFor();
    assert.equal((await page.evaluate(()=>window.nexusApi.tools.publisherFeed())).running,false);
    assert.equal(downloads,before+1);
    assert.equal((await summary()).serial,2);
  }
  await shot('subscription-error');
  release=await readFile(join(dir,'3.cbtrust'));
  await button.click();
  await dialog.getByText('第 3 期',{exact:true}).waitFor();
  await closeSettings(dialog);
  assert.equal(rejected,0);
  console.log('PASS bad signature, older catalog and redirect leave current issue intact, verified revocation delivered by HTTPS');
}
async function automatic(){
  await waitForCatalog(4);
  const dialog=await settings();
  await dialog.getByText('第 4 期',{exact:true}).waitFor();
  await dialog.getByText(/上次核验/).waitFor();
  await shot('automatic');
  const input=dialog.getByLabel('签名目录地址');
  await input.fill(feedUrl.replace('current.cbtrust','a'.repeat(1450)+'.cbtrust'));
  await btn('验证并更换',dialog).waitFor();
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().bottom<=innerHeight+1));
  await input.fill(feedUrl);
  await closeSettings(dialog);
  assert.equal(rejected,0);
  assert.equal(downloads,6);
  assert.equal((await page.evaluate(()=>window.nexusApi.tools.publisherFeed())).url,feedUrl);
  console.log('PASS automatic startup update, no cookies, credentials or redirects');
}
async function lockDuringCheck(tool){
  const next=(await summary()).serial+1;
  await catalog(next,[],[tool.publisher.keyId]);
  await page.bringToFront();
  const master=randomUUID();
  await page.evaluate(key=>window.nexusApi.security.configure('',key,15,true),master);
  const started=once(server,'held',{signal:AbortSignal.timeout(8000)});
  const ended=once(server,'stopped',{signal:AbortSignal.timeout(10000)});
  release='hold';
  const pending=page.evaluate(()=>window.nexusApi.tools.checkCatalog()).catch(()=>null);
  await started;
  await page.evaluate(()=>window.nexusApi.security.lock());
  await page.getByRole('heading',{name:'工作台已锁定'}).waitFor();
  await ended;await pending;
  assert.ok((await readFile(join(profile,'plugins','publishers.cbtrust'))).equals(await readFile(join(dir,(next-1)+'.cbtrust'))));
  release=await readFile(join(dir,next+'.cbtrust'));
  const before=downloads;
  await page.getByLabel('主密码 *',{exact:true}).fill(master);
  await btn('解锁').click();
  await page.getByText('连接工作台',{exact:true}).waitFor();
  await waitForCatalog(next);
  assert.equal(downloads,before+1);
  await library();
  await checkOff(tool,/密钥已撤销/);
  assert.equal(await access(tool),false);
  const dialog=await settings();
  await btn('关闭订阅',dialog).click();
  await dialog.getByText('已关闭',{exact:true}).waitFor();
  await closeSettings(dialog);
  assert.equal((await page.evaluate(()=>window.nexusApi.tools.publisherFeed())).url,null);
  assert.equal((await summary()).serial,next);
  assert.equal(rejected,0);
  console.log('PASS lock aborted an actual HTTPS stream, unlock applied a new revocation outside Extension Center, unsubscribe retained it');
}
async function rejectTestIssuer(exe){
  // A stock build must not trust the throwaway issuer even after the user
  // approves this HTTPS source and the server presents a valid certificate.
  await desktop.close();desktop=null;
  const empty=join(dir,'stock');await mkdir(empty);
  await start(exe,empty);
  await library();
  await denied('1.cbtrust',/签名无效/);
  const dialog=await settings();
  const before=downloads;
  await dialog.getByLabel('签名目录地址').fill(feedUrl);
  await desktop.evaluate(({dialog},url)=>{
    const original=dialog.showMessageBox;
    dialog.showMessageBox=async(...args)=>{
      dialog.showMessageBox=original;
      return {response:args.at(-1)?.detail?.includes(url)?1:0};
    };
  },feedUrl);
  await btn('验证并订阅',dialog).click();
  await dialog.locator('[data-tone="warning"]').waitFor();
  const source=await page.evaluate(()=>window.nexusApi.tools.publisherFeed());
  assert.match(source.error,/签名无效/);
  assert.equal(source.url,null);
  assert.equal((await summary()).serial,0);
  assert.equal(downloads,before+1);
  await shot('untrusted-issuer');
  for(const file of [join(empty,'plugins','publishers.cbtrust'),join(empty,'publisher-feed.json')])
    await assert.rejects(readFile(file),{code:'ENOENT'});
  console.log('PASS packaged app rejects the temporary authority through local and remote imports without creating a subscription');
}
async function start(exe,directory=profile){
  desktop=await _electron.launch({executablePath:exe?resolve(exe):require('electron'),env,cwd:appDir,timeout:45000,
    args:['--user-data-dir='+directory,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND',...(exe?[]:[appDir]) ]});
  assert.equal(await realpath(await desktop.evaluate(({app})=>app.getPath('userData'))),directory);
  page=await desktop.firstWindow({timeout:30000});
  page.on('pageerror',e=>errors.push(e.message));
  await page.context().setOffline(true);
  page.setDefaultTimeout(15000);
  await page.getByText('连接工作台',{exact:true}).waitFor();
}

function run(args,keys={},failure,entry=cli){
  const result=spawnSync(process.execPath,[entry,...args],{cwd:dir,env:{...env,...keys},windowsHide:true,encoding:'utf8'});
  assert.doesNotMatch(result.stdout+result.stderr,/BEGIN .*PRIVATE KEY/);
  if(failure){
    assert.equal(result.status,1);
    assert.match(result.stderr,failure);
    return;
  }
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}
async function author(name){
  const key=actor(name);
  const {keyId}=run(['publisher-key',key.CONNBASE_PUBLISHER_KEY]);
  assert.equal(keyId,run(['publisher-key'],key).keyId);
  run(['publisher-key',key.CONNBASE_PUBLISHER_KEY],{},/无法新建/);
  return {keyId,githubUrl:name==='alice'?'https://github.com/alice/indent':'',
    giteeUrl:name==='bob'?'https://gitee.com/bob/indent':''};
}
async function pack(name,publisher,version){
  const file=name+version+'.cbp',folder=join(dir,name+version);
  await cp(join(root,'examples/sdk/panel-state'),folder,{recursive:true});
  const path=join(folder,'manifest.json');
  const info=JSON.parse(await readFile(path,'utf8'));
  const id=name+'.indent';
  await writeFile(path,JSON.stringify({...info,name:name+' · JSON 缩进',id,version,author:name,publisher}));
  const pkg=run(['pack',folder,file],actor(name));
  assert.deepEqual(pkg.publisher,publisher);
  assert.deepEqual(run(['check',file]),pkg);
  return {name,id,file,folder,version,publisher,sha256:pkg.sha256};
}
async function catalog(serial,tools,revokedKeys=[],revokedVersions=[],failure){
  const file=serial+'.cbtrust',plan=serial+'.json';
  await writeFile(join(dir,plan),JSON.stringify({serial,previous:serial>1?(serial-1)+'.cbtrust':'',
    packages:tools.map(({file,sha256})=>({file,sha256})),revokedKeys,revokedVersions}));
  if(failure)return run(['catalog-sign',plan,file],reviewer,failure);
  run(['catalog-sign',plan,file],{CONNBASE_CATALOG_SIGNING_KEY:actor('bob').CONNBASE_PUBLISHER_KEY},/审核私钥/);
  const result=run(['catalog-sign',plan,file],reviewer);
  assert.equal(result.serial,serial);
  assert.equal(run(['catalog-check',file]).serial,serial);
  run(['catalog-check',file],{},/签名无效/,join(out,'stock.cjs'));
}
const btn=(name,scope=page)=>scope.getByRole('button',{name,exact:true});
const row=({id})=>page.locator('[data-plugin="'+id+'"]');
const summary=()=>page.evaluate(()=>window.nexusApi.tools.publisherStatus());
const access=({id})=>page.evaluate(async id=>(await window.nexusApi.plugins.getAccess(id))['storage:local'],id);
const picker=file=>desktop.evaluate(({dialog},path)=>{
  const open=dialog.showOpenDialog;
  dialog.showOpenDialog=async()=>{dialog.showOpenDialog=open;return {canceled:false,filePaths:[path]};};
},join(dir,file));
async function library(){
  await btn('扩展中心').click();
  await page.getByRole('button',{name:/^已安装/}).click();
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1024,680));
}
async function shot(name){
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:join(temp,name+'.png')});
}
async function approve(serial,affected='',accept=true){
  await picker(serial+'.cbtrust');
  await desktop.evaluate(({dialog},{serial,affected,accept})=>{
    const real=dialog.showMessageBox;
    dialog.showMessageBox=async(...args)=>{
      dialog.showMessageBox=real;
      const o=args.at(-1);
      if(o.defaultId!==0 || o.cancelId!==0 || o.message!=='导入第 '+serial+' 期发行目录？' ||
        !o.detail.includes(affected || '没有需要停用的插件') || o.detail.includes('bob.indent'))
        throw Error('Unexpected confirmation');
      return {response:accept?1:0};
    };
  },{serial,affected,accept});
  const dialog=await settings();
  const button=btn('导入本地目录',dialog);
  await button.focus();
  await button.press('Enter');
  await page.waitForFunction(()=>!Array.from(document.querySelectorAll('dialog button')).find(b=>b.innerText.includes('导入本地目录'))?.disabled);
  if(accept)await dialog.getByText('第 '+serial+' 期',{exact:true}).waitFor();
  await closeSettings(dialog);
  assert.equal((await summary()).serial,accept?serial:serial-1);
}
async function denied(file,pattern){
  await picker(file);
  await assert.rejects(page.evaluate(catalog=>catalog?window.nexusApi.tools.importCatalog():
    window.nexusApi.tools.preview(),file.endsWith('.cbtrust')),pattern);
}
async function install(tool,update=false){
  await picker(tool.file);
  await btn('导入本地插件').click();
  const dialog=page.getByRole('dialog');
  await dialog.getByText(tool.id,{exact:true}).waitFor();
  const text=await dialog.innerText();
  for(const expected of [tool.publisher.keyId,tool.publisher.githubUrl||tool.publisher.giteeUrl,
    tool.sha256,'已核对作者签名'])assert.ok(text.includes(expected));
  assert.doesNotMatch(text,/未验证作者|驱动签名/);
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  if(update)await shot('approved-update');
  await dialog.getByRole('checkbox').check();
  await btn(update?'确认更新':'确认安装',dialog).click();
  await dialog.waitFor({state:'hidden'});
  await row(tool).getByText('v'+tool.version,{exact:true}).waitFor();
}
async function grant(tool){
  await desktop.evaluate(({dialog})=>{
    const real=dialog.showMessageBox;
    dialog.showMessageBox=async(_owner,opts)=>{
      dialog.showMessageBox=real;
      if(opts.message!=='允许插件在本机保存面板设置？')throw Error('Unexpected grant');
      return {response:1};
    };
  });
  await page.evaluate(id=>window.nexusApi.plugins.setAccess(id,'storage:local',true),tool.id);
  assert.equal(await access(tool),true);
}
async function open(tool){
  const [child]=await Promise.all([desktop.waitForEvent('window',{timeout:10000}),
    btn('在独立窗口打开',row(tool)).click()]);
  const frame=child.frameLocator('iframe');
  await frame.getByLabel('输入 JSON').fill('{"count":7}');
  await btn('格式化',frame).click();
  await frame.getByText('格式化完成').waitFor();
  assert.equal(await frame.getByLabel('格式化结果').inputValue(),'{\n  "count": 7\n}');
  return child;
}
async function checkOff(tool,pattern){
  await row(tool).getByRole('alert').filter({hasText:pattern}).waitFor();
  assert.equal(await row(tool).getByRole('button',{name:'启用',disabled:false}).count(),0);
  await denied(tool.file,pattern);
  await assert.rejects(page.evaluate(id=>window.nexusApi.tools.setEnabled(id,true),tool.id),pattern);
  await assert.rejects(page.evaluate(id=>window.nexusApi.plugins.openPanel(id),tool.id),/停用|未启用|撤销/);
}

try{
  await host();
  await startCatalogServer();
  const alice=await author('alice'),bob=await author('bob');
  const a=await pack('alice',alice,'1.0.0'),b=await pack('bob',bob,'1.0.0'),upgrade=await pack('alice',alice,'1.1.0');
  run(['pack',a.folder,'wrong.cbp'],actor('bob'),/不匹配/);
  run(['pack',a.folder,'wrong.cbp'],{},/CONNBASE_PUBLISHER_KEY/);
  await catalog(1,[{...a,sha256:b.sha256}],[],[],/不符/);
  await catalog(1,[a,b]);
  await catalog(2,[upgrade],[],[{id:a.id,version:a.version}]);
  await catalog(3,[],[alice.keyId]);
  await catalog(4,[upgrade],[],[],/撤销/);
  await catalog(4,[],['ac'.repeat(32)]);
  release=await readFile(join(dir,'2.cbtrust'));
  const tampered=await readFile(join(dir,'3.cbtrust'));
  tampered[0]^=1;
  await writeFile(join(dir,'modified.cbtrust'),tampered);
  console.log('PASS independent author keys, exact reviewer hashes, pinned issuer, signed updates and cumulative revocations');
  await start();
  await library();
  await denied(a.file,/发行目录/);
  await denied('modified.cbtrust',/签名无效/);
  await approve(1,'',false);
  await denied(a.file,/发行目录/);
  await approve(1);
  await install(a);
  await install(b);
  await denied(upgrade.file,/没有此版本/);
  await grant(a);
  await grant(b);
  const first=await open(a);
  const other=await open(b);
  await page.bringToFront();
  await approve(2,a.id);
  await subscribe();
  await checkOff(a,/版本已撤销/);
  assert.equal(first.isClosed(),true);
  assert.equal(other.isClosed(),false);
  assert.equal(await access(a),false);
  assert.equal(await access(b),true);
  await install(upgrade,true);
  assert.equal(await access(upgrade),false);
  await btn('核验来源与权限',row(upgrade)).click();
  await row(upgrade).getByText(/作者签名有效/).waitFor();
  assert.doesNotMatch(await row(upgrade).innerText(),/驱动签名|未验证作者/);
  await grant(upgrade);
  const updated=await open(upgrade);
  console.log('PASS cancelled import, two running panels, version withdrawal, permission cleanup and verified upgrade');
  await page.bringToFront();
  await page.locator('button[title="切换深色主题"]').click();
  await refreshKey();
  await checkOff(upgrade,/密钥已撤销/);
  assert.equal(updated.isClosed(),true);
  assert.equal(other.isClosed(),false);
  assert.equal(await access(upgrade),false);
  await denied('1.cbtrust',/过旧/);
  await denied('modified.cbtrust',/签名无效/);
  await row(upgrade).scrollIntoViewIfNeeded();
  await shot('revoked-key');
  assert.deepEqual(await summary(),{serial:3,releases:3,revokedKeys:1,revokedVersions:1});
  release=await readFile(join(dir,'4.cbtrust'));
  await desktop.close();desktop=null;
  await start();
  await library();
  await automatic();
  await checkOff(upgrade,/密钥已撤销/);
  assert.equal(await access(b),true);
  await open(b);
  await lockDuringCheck(b);
  if(process.env.CONNBASE_TEST_EXE)await rejectTestIssuer(process.env.CONNBASE_TEST_EXE);
  assert.deepEqual(errors,[]);
  console.log('PASS immediate key withdrawal, rollback and tampering rejected, second author still runs after restart');
} catch(error){
  if(page && !page.isClosed())await page.screenshot({path:join(temp,'failure.png')}).catch(()=>{});
  throw error;
} finally {
  if(desktop)await desktop.close().catch(()=>{});
  server?.closeAllConnections();
  server?.close();
  if(dirname(dir)===base)await rm(dir,{recursive:true,force:true,maxRetries:5});
}
