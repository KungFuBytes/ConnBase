// Run after pnpm build. Only a disposable test host trusts the in-memory signing identity.
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {cp,readdir,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {_electron} from 'playwright';
import {createDemo} from '../examples/sdk/filesystem/demo.cjs';

const root=resolve(fileURLToPath(new URL('../',import.meta.url)));
const base=await realpath(tmpdir());
const dir=await mkdtemp(join(base,'connbase-files-'));
const profile=join(dir,'profile');
const appDir=join(dir,'app'),out=join(appDir,'dist-electron');
const require=createRequire(import.meta.url);
const env={...process.env};
for(const name of Object.keys(env))if(/^(?:CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_|NODE_OPTIONS)/i.test(name))delete env[name];
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const trust=publicKey.export({type:'spki',format:'pem'});
const temp=process.env.CONNBASE_TEST_EVIDENCE||join(root,'release/qa/virtual-files');
const demo=join(root,'examples/sdk/filesystem');
const server=createDemo();
const errors=[];
let desktop,page,objects;
async function host() {
  await mkdir(out,{recursive:true});
  await mkdir(profile);
  await writeFile(join(appDir,'package.json'),JSON.stringify({name:'connbase-files-check',main:'dist-electron/main.cjs',version:'2.0.0-beta.4'}));
  await cp(join(root,'dist'),join(appDir,'dist'),{recursive:true});
  for(const file of ['preload.cjs','panel-preload.cjs','sandbox.cjs'])await cp(join(root,'dist-electron',file),join(out,file));
  await build({absWorkingDir:root,entryPoints:{main:'src/main/index.ts',pack:'src/main/tools/buildPackage.ts'},
    bundle:true,platform:'node',target:'node22',format:'cjs',outdir:out,outExtension:{'.js':'.cjs'},
    define:{__CONNBASE_UPDATE_ORIGIN__:'""',__CONNBASE_DIAGNOSTICS_ORIGIN__:'""'},external:['electron'],
    plugins:[{name:'temporary-test-identity',setup(builder){
      builder.onLoad({filter:/[\\/]driverTrust\.ts$/},()=>({loader:'ts',contents:'export const DRIVER_PUBLIC_KEY = '+JSON.stringify(trust)}));
    }}]});
  const {buildToolPackage}=require(join(out,'pack.cjs'));
  const manifest=JSON.parse(await readFile(join(demo,'manifest.json'),'utf8'));
  let driver=await readFile(join(demo,'driver.cjs'));
  if(objects){
    manifest.extension.runtime.profile.filesystems.unshift({scope:'standalone',id:'objects',label:'对象文件',
      rootUri:'s3://private-test/one/',capabilities:['read','write','download','upload']});
    driver=Buffer.concat([driver,Buffer.from('\n'),await readFile(join(root,'scripts/fixtures/minioProvider.cjs'))]);
  }
  const bytes=buildToolPackage(Buffer.from(JSON.stringify(manifest)),driver,undefined,sums=>sign(null,sums,privateKey));
  await writeFile(join(dir,'filebox.cbp'),bytes);
  const manual=join(root,'examples/sdk/file-library');
  const help=buildToolPackage(await readFile(join(manual,'manifest.json')),await readFile(join(manual,'driver.cjs')),
    undefined,sums=>sign(null,sums,privateKey));
  await writeFile(join(dir,'manual.cbp'),help);
}
async function rejectTemporarySigner(executablePath){
  const stock=join(dir,'stock');
  await mkdir(stock);
  desktop=await _electron.launch({executablePath:await realpath(executablePath),env,cwd:stock,timeout:45000,chromiumSandbox:true,
    args:['--user-data-dir='+stock,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  try{
    page=await desktop.firstWindow({timeout:30000});
    await page.context().setOffline(true);
    await page.getByText('连接工作台',{exact:true}).waitFor({timeout:30000});
    assert.equal(await realpath(await desktop.evaluate(({app})=>app.getPath('userData'))),stock);
    assert.ok(await desktop.evaluate(({app})=>app.isPackaged));
    const list=()=>page.evaluate(async()=>(await window.nexusApi.tools.list()).map(t=>t.id).sort());
    const initial=await list();
    assert.ok(!initial.includes('example.manual')&&!initial.includes('example.filebox'));
    for(const id of ['manual','filebox']){
      await selectPackage(id);
      const rejected=await page.evaluate(async()=>{
        try{await window.nexusApi.tools.preview();return false;}
        catch(e){return String(e).includes('连接器签名无效');}
      });
      assert.equal(rejected,true,'Packaged application did not reject the unknown signing key for '+id);
    }
    assert.deepEqual(await list(),initial);
    console.log('PASS packaged application rejects both CBPs signed by the disposable test authority, installed plugins unchanged');
  }finally{
    await desktop.close();
    desktop=undefined;
    page=undefined;
  }
}
async function start(){
  desktop=await _electron.launch({executablePath:require('electron'),env,cwd:appDir,timeout:45000,
    args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND',appDir]});
  assert.equal(await realpath(await desktop.evaluate(({app})=>app.getPath('userData'))),profile);
  page=await desktop.firstWindow({timeout:30000});
  page.on('pageerror',e=>errors.push(e.message));
  await page.context().setOffline(true);
  page.setDefaultTimeout(15000);
  await page.getByText('连接工作台',{exact:true}).waitFor();
}
async function selectPackage(driver){
  await desktop.evaluate(({dialog},file)=>{
    const open=dialog.showOpenDialog;
    dialog.showOpenDialog=async()=>{dialog.showOpenDialog=open;return {canceled:false,filePaths:[file]};};
  },join(dir,driver+'.cbp'));
}

const btn=(name,scope=page)=>scope.getByRole('button',{name,exact:true});
const modal=()=>page.getByRole('dialog');
const tab=()=>page.getByRole('region',{name:'文件浏览器',exact:true});
const click=async name=>btn(name,tab()).click();
const file=()=>btn('notes.txt',tab());
async function consent(yes=true,pluginId='example.filebox'){
  await desktop.evaluate(({dialog},{response,pluginId})=>{
    const real=dialog.showMessageBox;
    dialog.showMessageBox=async(...args)=>{
      dialog.showMessageBox=real;
      const opts=args.at(-1);
      if(!opts.title.includes('文件服务')||opts.defaultId!==0||opts.cancelId!==0||!opts.detail.includes(pluginId) ||
         pluginId==='example.manual'&&!opts.detail.includes('独立文件服务'))
        throw Error('Unexpected approval');
      return {response};
    };
  },{response:yes?1:0,pluginId});
}
async function action(name){
  await consent();
  await btn(name,modal()).click();
  await modal().waitFor({state:'hidden'});
  await page.getByText('操作已完成。',{exact:true}).waitFor();
  await file().waitFor();
}
function intercept(n){
  const [serve]=server.listeners('request');
  return new Promise(resolve=>{
    server.off('request',serve);
    function pause(req,res){
      if(--n>0)return serve(req,res);
      server.off('request',pause);server.on('request',serve);
      const closed=new Promise(done=>res.once('close',done));
      resolve({resume:()=>serve(req,res),discard:()=>{req.resume();return closed;}});
    }
    server.on('request',pause);
  });
}
async function waitFor(task){
  let timer;
  try{return await Promise.race([task,new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error('文件请求未及时到达或结束')),12000);
  })]);}finally{clearTimeout(timer);}
}
async function choosePath(path,saving=false){
  await desktop.evaluate(({dialog},{path,saving})=>{
    const key=saving?'showSaveDialog':'showOpenDialog',original=dialog[key];
    dialog[key]=async(...args)=>{
      dialog[key]=original;
      const options=args.at(-1);
      if(saving&&!options.properties.includes('showOverwriteConfirmation'))throw Error('missing overwrite confirmation');
      return saving?{canceled:false,filePath:path}:{canceled:false,filePaths:[path]};
    };
  },{path,saving});
}

async function verifyObjectFiles(){
  const name='test.bin',source=join(dir,name),dest=join(dir,'minio-download.bin');
  const bytes=randomBytes(6*1024*1024+127);
  const digest=b=>createHash('sha256').update(b).digest('hex');
  await writeFile(source,bytes);
  await desktop.evaluate((_,session)=>{process.env.CONNBASE_QA_PRESIGNED=session;},objects.session);
  await btn('对象文件 · 文件柜',page.getByRole('region',{name:'独立文件服务'})).click();
  await consent();
  await click('授权浏览');
  await btn('上传文件',tab()).waitFor();
  await desktop.evaluate(()=>{delete process.env.CONNBASE_QA_PRESIGNED;});
  await consent();
  await choosePath(source);
  await click('上传文件');
  await btn('下载 '+name,tab()).waitFor();
  assert.equal(objects.inspect('digest'),digest(bytes));
  await choosePath(dest,true);
  await click('下载 '+name);
  await tab().getByText(/已下载 test\.bin/).waitFor();
  assert.ok((await readFile(dest)).equals(bytes));
  await tab().screenshot({path:join(temp,'objects.png'),animations:'disabled',scale:'css'});
  // Pause at confirmation after the host has read the original version. Never expose URLs to the renderer.
  await desktop.evaluate(({dialog})=>{
    const original=dialog.showMessageBox;
    globalThis.overwriteReady=new Promise(ready=>{
      dialog.showMessageBox=async(...args)=>{
        dialog.showMessageBox=original;
        const opts=args.at(-1);
        if(!opts.detail.includes('上传并覆盖')||!opts.detail.includes('s3://private-test/one/test.bin')||
          opts.defaultId!==0||opts.cancelId!==0)throw Error('overwrite confirmation missing');
        return new Promise(answer=>{globalThis.finishConfirm=answer;ready();});
      };
    });
  });
  await choosePath(source);
  await click('上传文件');
  await waitFor(desktop.evaluate(()=>globalThis.overwriteReady));
  objects.inspect('replace');
  await desktop.evaluate(()=>{
    globalThis.finishConfirm({response:1});
    delete globalThis.finishConfirm;
    delete globalThis.overwriteReady;
  });
  await tab().getByText(/未能确认上传结果|文件可能已变化/).waitFor();
  assert.equal(objects.inspect('digest'),digest('other-client'));
  await click('刷新');
  await btn('下载 '+name,tab()).waitFor();
  await choosePath(dest,true);
  await click('下载 '+name);
  await tab().getByText(/已下载 test\.bin/).waitFor();
  assert.equal(await readFile(dest,'utf8'),'other-client');
  await btn('关闭标签页 对象文件 · 文件柜').click();
  console.log('PASS mixed signed driver, unbound MinIO HTTPS, 6 MiB + 127 bytes in both directions, boto3 hash and concurrent PUT protected');
}

const manualTab='入门手册 · 离线资料库';
async function openManual(){
  await selectPackage('manual');
  await page.evaluate(async()=>{
    const api=window.nexusApi.tools;
    const {tool,token}=await api.preview();
    if(tool.connector.profile.transport!=='standalone')throw Error('wrong mode');
    await api.install(token);
    if(!(await api.verifyPackage(tool.id,tool.version)).signed)throw Error('manual signature');
  });
  await page.reload();
  const home=page.getByRole('region',{name:'独立文件服务'});
  await btn(manualTab,home).waitFor();
  assert.equal(await page.locator('[data-connector="example.manual"]').count(),0);
  await btn(manualTab,home).press('Enter');
  await consent(false,'example.manual');
  await click('授权浏览');
  await tab().getByText('已取消浏览。').waitFor();
  assert.equal(await btn('开始使用.txt',tab()).count(),0);
  await consent(true,'example.manual');
  await click('授权浏览');
  await btn('开始使用.txt',tab()).waitFor();
  assert.equal(await btn('上传文件',tab()).count(),0);
  await page.screenshot({path:join(temp,'standalone.png'),animations:'disabled',scale:'css'});
  await click('开始使用.txt');
  const content=await modal().getByLabel('文本预览',{exact:true}).inputValue();
  assert.match(content,/入门手册/);
  await page.keyboard.press('Escape');
  const dest=join(dir,'guide.txt');
  await choosePath(dest,true);
  await click('下载 开始使用.txt');
  await tab().getByText(/已下载 开始使用/).waitFor();
  assert.equal(await readFile(dest,'utf8'),content);
  await btn('扩展中心').click();
  await page.getByRole('button',{name:/^已安装/}).click();
  const card=page.locator('[data-plugin="example.manual"]');
  assert.equal(await btn('新建连接',card).count(),0);
  await btn('停用',card).click();
  await btn('启用',card).waitFor();
  assert.equal(await btn('打开 入门手册',card).count(),0);
  await btn('启用',card).click();
  await btn('打开 入门手册',card).click();
  await btn('授权浏览',tab()).waitFor();
  assert.equal(await btn('开始使用.txt',tab()).count(),0);
  await btn('关闭标签页 '+manualTab).click();
  await page.keyboard.press('Control+k');
  await page.getByPlaceholder('搜索连接、对象或命令').fill('example.manual');
  await page.getByRole('option').filter({hasText:'入门手册'}).click();
  await btn('授权浏览',tab()).waitFor();
  await btn('关闭标签页 '+manualTab).click();
  console.log('PASS signed standalone provider without any connection, denial, preview, download, disable, clean reopen and command palette');
}

async function transferFiles(){
  const name='传输样例.bin',source=join(dir,name),dest=join(dir,'received.bin'),uri='box://work/'+encodeURIComponent(name);
  const bytes=randomBytes(12*1024*1024+301);
  const put=async yes=>{await consent(yes);await choosePath(source);await click('上传文件');};
  const get=async()=>{await choosePath(dest,true);await click('下载 '+name);};
  const cancel=async pending=>{
    const hold=await waitFor(pending);
    const closed=hold.discard();
    await tab().getByRole('progressbar',{name:'传输进度'}).waitFor();
    assert.ok(await tab().evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    assert.ok(await tab().getByRole('table').evaluate(el=>{
      const area=el.parentElement;
      return area.scrollWidth<=area.clientWidth+1&&Array.from(el.querySelectorAll('td button')).every(
        button=>button.getBoundingClientRect().right<=area.getBoundingClientRect().right+1);
    }),'文件操作超出可见范围');
    await tab().screenshot({path:join(temp,'transfer-progress.png'),animations:'disabled',scale:'css'});
    await click('取消传输');
    await waitFor(closed);
    await tab().getByText('本次传输已取消。').waitFor();
  };
  await writeFile(source,bytes);
  await put(false);
  await tab().getByText('本次传输已取消。').waitFor();
  assert.equal((await storage('read',{uri,maxBytes:1})).success,false);
  const duringUpload=intercept(3);
  await put(true);
  await cancel(duringUpload);
  assert.equal((await storage('read',{uri,maxBytes:1})).success,false);
  await put(true);
  await tab().getByText('上传完成。').waitFor();
  for(let n=0;n<2;n++)await click('加载更多');
  await btn(name,tab()).waitFor();
  await writeFile(dest,'original');
  const duringDownload=intercept(14);
  await get();
  await cancel(duringDownload);
  assert.equal(await readFile(dest,'utf8'),'original');
  assert.ok(!(await readdir(dir)).some(file=>file.startsWith('.connbase-')));
  const beforeRevoke=intercept(4);
  await get();
  const held=await waitFor(beforeRevoke);
  const closed=held.discard();
  await tab().getByRole('progressbar',{name:'传输进度'}).waitFor();
  await click('撤销访问');
  await waitFor(closed);
  await btn('授权浏览',tab()).waitFor();
  assert.equal(await btn(name,tab()).count(),0);
  await consent();
  await click('授权浏览');
  await file().waitFor();
  for(let n=0;n<2;n++)await click('加载更多');
  await btn(name,tab()).waitFor();
  assert.equal(await readFile(dest,'utf8'),'original');
  assert.ok(!(await readdir(dir)).some(file=>file.startsWith('.connbase-')));
  console.log('PASS revoked download closes the real HTTP request, removes its temporary file and requires fresh access');
  await get();
  await tab().getByText(/已下载 传输样例/).waitFor();
  assert.ok(bytes.equals(await readFile(dest)),'different bytes after download');
  console.log('PASS 12 MiB + 301 bytes through HTTP in both directions, denial, upload and download cancellation, original preserved');
  // Stage a replacement. While its commit is pending, a separate client wins the race.
  const beforeCommit=intercept(3+Math.ceil(bytes.length/(256*1024)));
  await put(true);
  const pending=await waitFor(beforeCommit);
  const other=Buffer.from('external').toString('base64');
  assert.equal((await storage('write',{uri,overwrite:true,create:false,dataBase64:other})).success,true);
  await pending.resume();
  await tab().getByText(/未能确认上传结果|文件可能已变化/).waitFor();
  assert.equal((await storage('read',{uri,maxBytes:64})).dataBase64,other);
  await click('刷新');
  await file().waitFor();
  console.log('PASS external overwrite during upload prevents commit, newer remote contents intact');
}
async function storage(method,input){
  const reply=await fetch('http://127.0.0.1:'+server.address().port+'/files',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({method,input:{providerId:'work',connectionId:'external',...input}})});
  return reply.json();
}
try{
  await mkdir(temp,{recursive:true});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  if(process.env.CONNBASE_TEST_MINIO||process.env.CONNBASE_TEST_BOTO){
    const {startObjectStore}=await import('./fixtures/minioFiles.mjs');
    objects=await startObjectStore(dir);
  }
  await host();
  if(process.env.CONNBASE_TEST_EXE)await rejectTemporarySigner(process.env.CONNBASE_TEST_EXE);
  await start();
  await openManual();
  await selectPackage('filebox');
  await page.evaluate(async count=>{
    const api=window.nexusApi.tools;
    const {tool,token}=await api.preview();
    if(tool.connector.profile.filesystems.length!==count)throw Error('Profile mismatch');
    await api.install(token);
    if(!(await api.verifyPackage(tool.id,tool.version)).signed)throw Error('Signature mismatch');
  },objects?3:2);
  await cp(join(root,'examples/sdk/workspace.cbp'),join(dir,'workspace.cbp'));
  await selectPackage('workspace');
  await desktop.evaluate(({dialog})=>{
    const real=dialog.showMessageBox;
    dialog.showMessageBox=async(...args)=>{
      dialog.showMessageBox=real;
      const opts=args.at(-1);
      if(!opts.detail.includes('example.workspace-notes') || !opts.detail.includes('文件服务') ||
        opts.defaultId!==0 || opts.cancelId!==0)throw Error('Unexpected workspace approval');
      return {response:1};
    };
  });
  await page.evaluate(async()=>{
    const api=window.nexusApi;
    const {tool,token}=await api.tools.preview();
    if(tool.id!=='example.workspace-notes')throw Error('Wrong package');
    await api.tools.install(token);
    await api.plugins.setAccess(tool.id,'workspace:files',true);
  });
  await page.reload();
  if(objects)await verifyObjectFiles();
  await page.locator('.cb-engines [data-connector="example.filebox"]').click();
  const field=name=>modal().getByLabel(name,{exact:true});
  await field('连接名称').fill('临时资料库');
  await field('主机地址').fill('127.0.0.1');
  await field('端口').fill(String(server.address().port));
  assert.equal(await field('默认数据库').count(),0);
  await btn('测试连接',modal()).click();
  await modal().getByText(/测试通过|连接成功|测试成功/).first().waitFor();
  await btn('保存并连接',modal()).click();
  await tab().waitFor();
  await consent(false);
  await click('授权浏览');
  await tab().getByText('已取消浏览。').waitFor();
  assert.equal(await file().count(),0);
  await consent();
  await click('授权浏览');
  await file().waitFor();
  console.log('PASS isolated signed driver, loopback connection, initial denial and explicit read approval');
  await btn('docs',tab()).press('Enter');
  await btn('guide.txt',tab()).waitFor();
  await click('上一级');
  await file().waitFor();
  await click('加载更多');
  await click('mark.png');
  const image=modal().getByRole('img');
  await image.waitFor();
  await image.evaluate(img=>img.decode());
  assert.equal(await image.evaluate(img=>img.naturalWidth),1);
  await page.keyboard.press('Escape');
  await modal().waitFor({state:'hidden'});
  await tab().screenshot({path:join(temp,'file-list.png')});
  await click('notes.txt');
  const contents=()=>field('文件内容');
  assert.match(await contents().inputValue(),/第一版/);
  await contents().fill('新的内容\n已保存');
  await consent(false);
  await btn('保存修改',modal()).click();
  await modal().getByText('本次操作已取消。').waitFor();
  const uri='box://work/notes.txt';
  const read=async()=>Buffer.from((await storage('read',{uri,maxBytes:200})).dataBase64,'base64').toString();
  assert.match(await read(),/第一版/);
  await action('保存修改');
  assert.equal(await read(),'新的内容\r\n已保存');
  console.log('PASS directory, keyboard, pagination, PNG bytes and UTF-8 CRLF edit, native cancel and independent HTTP read');
  await click('notes.txt');
  await contents().fill('不能覆盖');
  const updated=await storage('write',{uri,overwrite:true,create:false,dataBase64:Buffer.from('其他连接').toString('base64')});
  assert.equal(updated.success,true);
  await consent();
  await btn('保存修改',modal()).click();
  await modal().getByText(/文件可能已变化/).waitFor();
  assert.equal(await read(),'其他连接');
  assert.equal(await contents().inputValue(),'不能覆盖');
  await page.keyboard.press('Escape');
  await btn('放弃修改',modal()).click();
  await click('刷新');
  await file().waitFor();
  console.log('PASS conflicting update rejected, local editor retained and external version preserved');

  await click('新建文件');
  await field('名称').fill('计划 #1.txt');
  await contents().fill('待办');
  await action('创建文件');
  await click('加载更多');
  await click('重命名 计划 #1.txt');
  await field('新名称').fill('项目清单.txt');
  await action('重命名');
  await click('加载更多');
  await click('删除 项目清单.txt');
  await action('删除');
  await click('新建目录');
  await field('名称').fill('临时资料');
  await action('创建目录');
  await click('加载更多');
  await btn('临时资料',tab()).waitFor();
  await click('删除 docs');
  await field('递归删除目录和所有内容').check();
  await action('删除');
  assert.equal(await btn('docs',tab()).count(),0);
  console.log('PASS create, Unicode rename, file delete, directory creation and explicit recursive removal');
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1024,660));
  await page.locator('[title="切换深色主题"],[title="切换浅色主题"]').first().click();
  await click('加载更多');
  await btn('临时资料',tab()).waitFor();
  const longName='验收'.repeat(96)+'.txt';
  const longEntry=await storage('write',{uri:'box://work/'+encodeURIComponent(longName),create:true,overwrite:false,dataBase64:'YQ=='});
  assert.equal(longEntry.success,true);
  await click('刷新');
  await click('加载更多');
  await btn(longName,tab()).waitFor();
  await btn(longName,tab()).press('Enter');
  assert.equal(await contents().inputValue(),'a');
  assert.ok(await modal().evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.keyboard.press('Escape');
  await modal().waitFor({state:'hidden'});
  assert.ok(await tab().evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await tab().screenshot({path:join(temp,'file-list-small.png')});
  await transferFiles();
  await btn('参考资料').click();
  await consent();
  await click('授权浏览');
  await btn('guide.txt',tab()).waitFor();
  assert.equal(await btn('新建文件',tab()).count(),0);
  assert.equal(await btn('上传文件',tab()).count(),0);
  await choosePath(join(dir,'readonly.txt'),true);
  await click('下载 guide.txt');
  await tab().getByText(/已下载 guide.txt/).waitFor();
  assert.equal(await readFile(join(dir,'readonly.txt'),'utf8'),'只读参考资料');
  await click('guide.txt');
  assert.equal(await field('文本预览').inputValue(),'只读参考资料');
  assert.equal(await btn('保存修改',modal()).count(),0);
  await page.keyboard.press('Escape');
  await click('撤销访问');
  await btn('授权浏览',tab()).waitFor();
  assert.equal(await btn('guide.txt',tab()).count(),0);
  await btn('项目文件').click();
  await file().waitFor();
  await click('撤销访问');
  assert.equal(await file().count(),0);

  await consent();
  await click('授权浏览');
  await file().waitFor();
  const [serve]=server.listeners('request');
  // Hold one real read until its HTTP client closes. A cancelled read cannot open a stale editor.
  server.off('request',serve);
  const received=new Promise(resolve=>{
    server.once('request',(req,res)=>{
      server.on('request',serve);
      req.resume();
      resolve({closed:new Promise(done=>res.once('close',done))});
    });
  });
  const timeout=async task=>{
    let timer;
    try{return await Promise.race([task,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('client did not cancel the loopback request')),5000);
    })]);}finally{clearTimeout(timer);}
  };
  await click('notes.txt');
  const {closed}=await timeout(received);
  await click('撤销访问');
  await timeout(closed);
  await btn('授权浏览',tab()).waitFor();
  assert.equal(await modal().count(),0);
  await btn('关闭标签页 项目文件 · 临时资料库').click();
  await btn('项目文件').click();
  await btn('授权浏览',tab()).waitFor();
  assert.equal(await file().count(),0);
  await consent();
  await click('授权浏览');
  await file().waitFor();
  console.log('PASS abort in-flight HTTP read on revoke, no stale editor or reused grant after reopen');
  await page.keyboard.press('Control+n');
  await modal().getByText('新建 文件柜 连接',{exact:true}).waitFor();
  await field('连接名称').fill('只读复核');
  await field('主机地址').fill('127.0.0.1');
  await field('端口').fill(String(server.address().port));
  await modal().getByRole('checkbox',{name:/只读模式/}).check();
  await btn('保存并连接',modal()).click();
  await tab().getByText('项目文件 · 只读复核',{exact:true}).waitFor();
  await btn('授权浏览',tab()).waitFor();
  assert.equal(await file().count(),0);
  await consent();
  await click('授权浏览');
  await file().waitFor();
  assert.equal(await btn('新建文件',tab()).count(),0);
  assert.equal(await btn('上传文件',tab()).count(),0);
  assert.equal(await btn('下载 notes.txt',tab()).count(),1);
  await click('notes.txt');
  assert.equal(await field('文本预览').inputValue(),'其他连接');
  await page.keyboard.press('Escape');
  await click('撤销访问');
  await btn('切换标签页 项目文件 · 临时资料库').click();
  await file().waitFor();
  assert.ok(await btn('新建文件',tab()).isVisible());
  console.log('PASS read-only connection cannot edit even on writable provider, no grant crossing connections');
  await btn('扩展中心').click();
  await page.getByRole('button',{name:/^已安装/}).click();
  const card=page.locator('[data-plugin="example.workspace-notes"]');
  const [panel]=await Promise.all([desktop.context().waitForEvent('page'),btn('在工作台打开面板',card).click()]);
  const frame=panel.frameLocator('iframe');
  await btn('进入面板').click();
  await frame.locator('body').evaluate(()=>{
    window.replies=[];
    window.addEventListener('message',e=>{if(e.source===window.parent)window.replies.push(e.data);});
  });
  await btn('文件服务',frame).click();
  const pick=modal().getByRole('combobox',{name:'连接与文件服务'});
  await pick.selectOption({label:'离线资料库 · 入门手册（独立）'});
  await btn('打开新标签',modal()).click();
  await btn('授权浏览',tab()).waitFor();
  await consent(true,'example.manual');
  await click('授权浏览');
  await btn('开始使用.txt',tab()).waitFor();
  await btn('切换标签页 工作便笺 · 面板').click();
  await btn('进入面板').click();
  await new Promise(resolve=>setTimeout(resolve,350));
  await btn('文件服务',frame).click();
  await pick.selectOption({label:'临时资料库 · 项目文件'});
  await btn('打开新标签',modal()).click();
  await btn('授权浏览',tab()).waitFor();
  assert.equal(await file().count(),0);
  assert.equal(await btn('切换标签页 项目文件 · 临时资料库').count(),2);
  await consent(false);
  await click('授权浏览');
  await tab().getByText('已取消浏览。').waitFor();
  assert.equal(await file().count(),0);
  await btn('切换标签页 项目文件 · 临时资料库').first().click();
  await file().waitFor();
  await btn('切换标签页 工作便笺 · 面板').click();
  await btn('进入面板').click();
  const messages=await frame.locator('body').evaluate(()=>window.replies);
  assert.ok(messages.some(m=>m.type==='connbase.workspaceResult' && m.value===null));
  assert.doesNotMatch(JSON.stringify(messages),/离线资料库|入门手册|开始使用|example\.manual|临时资料库|notes\.txt|example\.filebox|127\.0\.0\.1|项目文件/);
  await new Promise(resolve=>setTimeout(resolve,350));
  await btn('文件服务',frame).click();
  await pick.waitFor();
  await page.evaluate(()=>window.nexusApi.plugins.setAccess('example.workspace-notes','workspace:files',false));
  await modal().waitFor({state:'hidden'});
  await btn('切换标签页 项目文件 · 临时资料库').first().click();
  await file().waitFor();
  console.log('PASS shell-only provider choice, no path disclosure, fresh grant per launch and chooser revocation');
  assert.deepEqual(errors,[]);
  console.log('PASS long name, small window, both themes, two independent providers, read-only preview and separate revocation');
}catch(error){
  if(page&&!page.isClosed()){
    console.log('Isolated test view', (await page.locator('body').innerText()).slice(-490));
    await page.screenshot({path:join(temp,'last-error.png')});
  }
  throw error;
}finally{
  server.close();
  try{await desktop?.close();}finally{await objects?.close();}
  assert.equal(await realpath(dir),dir);
  assert.equal(dirname(dir),base);
  assert.ok(/^connbase-files-[a-zA-Z0-9]+$/.test(basename(dir)));
  await rm(dir,{recursive:true,maxRetries:5,retryDelay:400});
}
