// Exercise the shipped binaries with a fresh profile. No desktop shortcuts or HKCU registration during tests.
import {spawn,execFileSync} from 'node:child_process';
import {existsSync,readFileSync,mkdtempSync,writeFileSync,statSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';

// WebView2 runtimes prior to Edge 159 may expose embedded views as 'other' or 'webview' CDP targets.
process.env.PW_CHROMIUM_ATTACH_TO_OTHER='1';
const pwReq=createRequire(createRequire(import.meta.url).resolve('playwright'));
const {ws:WS,wsServer:WSServer}=pwReq(join(dirname(pwReq.resolve('playwright-core/package.json')),'lib/utilsBundle.js'));

async function startCdpNormalizer(port){
 const {webSocketDebuggerUrl}=await (await fetch('http://127.0.0.1:'+port+'/json/version',{signal:AbortSignal.timeout(3000)})).json();
 const wss=new WSServer({host:'127.0.0.1',port:0});
 await new Promise((ok,fail)=>{wss.once('listening',ok);wss.once('error',fail)});
 const sockets=new Set();
 wss.on('connection',client=>{
  const upstream=new WS(webSocketDebuggerUrl);
  sockets.add(client);sockets.add(upstream);
  const queue=[];let open=false;
  upstream.on('open',()=>{open=true;while(queue.length)upstream.send(queue.shift())});
  client.on('message',data=>{const text=data.toString();if(open)upstream.send(text);else queue.push(text)});
  upstream.on('message',data=>{
   let text=data.toString();
   try{
    const msg=JSON.parse(text);
    const info=msg?.params?.targetInfo;
    if(info && (info.type==='webview' || String(info.url||'').includes('.connbase.invalid'))){
     info.type='page';
     if(!info.browserContextId)info.browserContextId='connbase-default';
     text=JSON.stringify(msg);
    }
   }catch{}
   if(client.readyState===1)client.send(text);
  });
  const close=()=>{try{client.close()}catch{}try{upstream.close()}catch{}};
  client.on('close',close);client.on('error',close);
  upstream.on('close',close);upstream.on('error',close);
 });
 return {
  endpoint:'ws://127.0.0.1:'+wss.address().port,
  close:async()=>{for(const s of sockets)try{s.terminate?.();s.close?.()}catch{}await new Promise(r=>wss.close(()=>r()))}
 };
}

const root=resolve('release/core-win');
const version=JSON.parse(readFileSync('package.json','utf8')).version;
const data=JSON.parse(readFileSync('plugins/workbenches/data/manifest.json','utf8')).version;
const installer=join(root,'ConnBase-Setup-'+version+'-x64.exe');
const pack=join(root,'ConnBase-Data-'+data+'-for-'+version+'-win-x64.cbw');
const dir=mkdtempSync(join(root,'accept-'));
const profile=join(dir,'profile');
const dest=join(dir,'core');
const exe=join(dest,'ConnBase.exe');
console.log('QA',dir);
for(const file of [installer,pack]){
 const expected=readFileSync(file+'.sha256','utf8').split(' ')[0];
 assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),expected);
}
assert.ok(statSync(installer).size<50_000_000);
function installCore(){
 execFileSync(installer,['/S','/NOINTEGRATION','/D='+dest],{windowsHide:true,timeout:120000});
 assert.ok(existsSync(exe));
 for(const extra of ['resources','plugins','workbench.cbw','electron.exe'])assert.ok(!existsSync(join(dest,extra)));
}
installCore();
const test='QA-'+randomUUID()+'-密码';
const helper=(op,input)=>execFileSync(exe,['--'+op],{encoding:'utf8',input,windowsHide:true});
const sealed=helper('seal',test);
assert.ok(sealed && !sealed.includes(test));
assert.equal(helper('open',sealed),test);
console.log('Windows credential protection OK');
async function verify(step){
const env={...process.env,CONNBASE_TEST_PROFILE:profile};
const port=await new Promise((ok,fail)=>{let s=createServer();s.once('error',fail);s.listen(0,'127.0.0.1',()=>{let p=s.address().port;s.close(()=>ok(p))})});
// Elevated CI runners drop WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS; pass the validated local test port explicitly.
const child=spawn(exe,[],{windowsHide:true,env:{...env,CONNBASE_TEST_DEBUG_PORT:String(port)},stdio:['ignore','ignore','pipe']});
let stderr='';child.stderr.on('data',b=>{stderr+=b});
console.log('PID',child.pid);const timer=setTimeout(()=>{console.log('timeout');child.kill()},90000);timer.unref();
let browser,cdpProxy,p,ready=false,completed=false,targets=[];
try{
const deadline=Date.now()+30000;
while(Date.now()<deadline){
 if(child.exitCode!==null)throw Error('Exited '+child.exitCode+(stderr?': '+stderr.trim():''));
 await delay(200);
 try{
  const r=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(1500)});
  targets=await r.json();
  if(targets.some(a=>a.url.includes('app.connbase.invalid'))){ready=true;break}
 }catch{}
}
assert.ok(ready,'WebView2 did not open the ConnBase page within 30s.'+(stderr?' '+stderr.trim():' Check the Evergreen runtime and window startup.'));
const findAppPage=()=>browser.contexts().flatMap(c=>c.pages()).find(x=>x.url().includes('app.connbase.invalid'));
const needsProxy=process.env.CONNBASE_FORCE_CDP_PROXY==='1'||targets.some(t=>t.url.includes('app.connbase.invalid')&&t.type!=='page');
if(!needsProxy){
 browser=await chromium.connectOverCDP('http://127.0.0.1:'+port,{timeout:10000,isWebView:true});
 for(let i=0;i<15&&!p;i++){p=findAppPage();if(!p)await delay(200)}
}
if(!p){
 if(browser){await browser.close().catch(()=>{});browser=undefined}
 cdpProxy=await startCdpNormalizer(port);
 browser=await chromium.connectOverCDP(cdpProxy.endpoint,{timeout:10000,isWebView:true});
 for(let i=0;i<30&&!p;i++){p=findAppPage();if(!p)await delay(200)}
}
assert.ok(p,'WebView2 debug port opened without a ConnBase window: '+JSON.stringify(targets.map(t=>({type:t.type,url:t.url}))));
p.setDefaultTimeout(15000);
p.on('pageerror',e=>console.log('Page error',e.message.slice(0,155)));
p.on('console',m=>{if(['warn','warning','error'].includes(m.type()))console.log(m.type(),m.text().slice(0,155))});
await p.waitForLoadState('domcontentloaded');
await delay(750);
const body=async()=>console.log((await p.locator('body').innerText()).slice(0,420));
console.log('data',await p.evaluate(()=>connbaseDesktop?.data));
const click=async name=>await p.getByRole('button',{name,exact:true}).first().click();
await click('扩展中心');await delay(450);
await p.screenshot({path:join(profile,'extension.png')});
console.log('official',(await p.evaluate(()=>nexusApi.tools.official())).length);

const interact=(title,mode,value)=>new Promise((ok,fail)=>{
 const proc=spawn('powershell.exe',['-NoProfile','-NonInteractive','-File',resolve('desktop/windows/test-dialog.ps1'),'-Owner',String(child.pid),'-Title',title,'-'+mode,value],{windowsHide:true});
 let e='';proc.stderr.on('data',b=>e+=b);
 proc.on('exit',code=>code?fail(Error('Dialog '+title+' '+e.slice(0,220))):ok());
});
const install=async(file,id)=>{
 const input=resolve('examples/optional/'+file+'.cbp');
 const [preview]=await Promise.all([p.evaluate(()=>nexusApi.tools.preview()),interact('导入本地插件','Path',input)]);
 assert.equal(preview.tool.id,id);
 const installed=await p.evaluate(token=>nexusApi.tools.install(token),preview.token);
 assert.ok(installed.some(i=>i.id===id));
 console.log('Installed',id);
};
const activate=async(bad=false)=>{
 const cbw=bad?join(profile,'damaged.cbw'):pack;
 if(bad)writeFileSync(cbw,'damaged');
 const [result]=await Promise.all([p.evaluate(()=>connbaseDesktop.manage()),(async()=>{
  await interact('安装与当前底座匹配的工作台','Path',cbw);
  if(bad)return interact('ConnBase','Contains','不匹配');
  await interact('ConnBase','Contains','安装数据工作台');
  await interact('ConnBase','Contains','变更已保存');
 })()]);
 assert.equal(result,!bad);
 assert.equal(existsSync(join(profile,'workbench.cbw')),!bad);
 console.log('Workbench',bad?'rejected':'installed');
};
const sqlite=async(active)=>{
 const outcome=await p.evaluate(async({filePath,active})=>{
   const {connections,sql}=window.nexusApi;
   const now=new Date().toISOString();
   const cfg=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name:'验收 SQLite',filePath,deferCatalog:true,
      connectorId:'drivers.sqlite',connectorSource:'local',host:'localhost',port:0,readOnly:false,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
   });
   const state=await connections.connect(cfg.id);
   if(state.status!=='connected')throw Error('SQLite: '+state.error);
   try{
     if(!active)return 'OK';
     return await sql.executeQuery(cfg.id,'select 41+1 as result');
   }finally{await connections.disconnect(cfg.id)}
 },{filePath:join(profile,'sample-'+active+'.db'),active});
 console.log('SQLite',JSON.stringify(outcome).slice(0,235));
 if(active)assert.match(JSON.stringify(outcome),/42/);
};

const jsonPanel=async()=>{
 await p.reload({waitUntil:'domcontentloaded'});await delay(850);await click('扩展中心');await delay(500);
 const openBtn=p.locator('[data-plugin="tools.json"]').getByRole('button',{name:'在独立窗口打开',exact:true});
 await openBtn.waitFor({state:'visible'});
 const findPanel=()=>browser.contexts().flatMap(c=>c.pages()).find(x=>x.url().includes('panel.connbase.invalid'));
 let panel;
 for(let attempt=0;attempt<2&&!panel;attempt++){
  await openBtn.click();
  for(let i=0;i<25&&!panel;i++){
   await delay(160);
   panel=findPanel();
  }
  if(!panel){
   const list=await (await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(1500)}).catch(()=>({json:async()=>[]}))).json();
   if(list.some(a=>String(a.url||'').includes('panel.connbase.invalid'))){
    await browser.close().catch(()=>{});
    browser=await chromium.connectOverCDP(cdpProxy?cdpProxy.endpoint:'http://127.0.0.1:'+port,{timeout:10000,isWebView:true});
    for(let i=0;i<20&&!panel;i++){p=findAppPage()||p;panel=findPanel();if(!panel)await delay(150)}
   }
  }
 }
 if(!panel){await body();throw Error('Panel missing')}
 panel.setDefaultTimeout(10000);
 const frame=panel.frameLocator('iframe');
 try{
 await frame.getByLabel('输入文本',{exact:true}).fill('{"value":42}');
 await frame.getByRole('button',{name:'格式化',exact:true}).click();
 const output=frame.getByLabel('转换结果',{exact:true});
 for(let attempts=0;attempts<50 && !await output.inputValue();attempts++)await delay(120);
 assert.deepEqual(JSON.parse(await output.inputValue()),{value:42});
 await panel.screenshot({path:join(profile,'json-panel.png')});
 console.log('JSON OK');
 }catch(e){console.log(await panel.locator('body').innerText(),(await frame.locator('body').innerText({timeout:1000}).catch(()=>'-')).slice(0,135));throw e}
};
const security=async()=>{
 const pass=crypto.randomUUID()+'!3A';
 await p.evaluate(pass=>nexusApi.security.configure('',pass,15,true),pass);
 const reload=async fn=>{
  await Promise.all([p.waitForEvent('load',{timeout:15000}),fn().catch(e=>{if(!/context was destroyed/i.test(String(e)))throw e})]);
  await p.waitForFunction(()=>window.nexusApi!=null);
 };
 await reload(()=>p.evaluate(()=>nexusApi.security.lock()));
 assert.ok(await p.evaluate(async()=> (await nexusApi.security.status()).locked));
 assert.ok(await p.evaluate(()=>nexusApi.connections.list().then(()=>false,()=>true)));
 await reload(()=>p.evaluate(pass=>nexusApi.security.unlock(pass),pass));
 assert.equal(await p.evaluate(async()=> (await nexusApi.security.status()).locked),false);
 await p.evaluate(pass=>nexusApi.security.configure(pass,'',15,true),pass);
 console.log('Lock OK');
};
if(step===1){
assert.equal(await p.evaluate(()=>connbaseDesktop.data),false);
assert.equal(await p.evaluate(()=>Object.hasOwn(nexusApi,'sql')),false);
assert.equal((await p.evaluate(()=>nexusApi.tools.list())).length,0);
await install('sqlite','drivers.sqlite');await sqlite(false);
await install('json','tools.json');await jsonPanel();
await activate(true);await activate();
}else if(step===2){
assert.equal(await p.evaluate(()=>connbaseDesktop.data),true);
assert.ok((await p.evaluate(()=>nexusApi.tools.list())).some(x=>x.id==='drivers.sqlite'));
await sqlite(true);
await security();
const [ok]=await Promise.all([p.evaluate(()=>connbaseDesktop.manage()),(async()=>{
  await interact('ConnBase','Contains','卸载数据工作台');await interact('ConnBase','Contains','变更已保存');
})()]);
assert.equal(ok,true);
assert.ok(!existsSync(join(profile,'workbench.cbw')));
console.log('Removed workbench');
}else{
assert.equal(await p.evaluate(()=>connbaseDesktop.data),false);
assert.equal(await p.evaluate(()=>Object.hasOwn(nexusApi,'sql')),false);
assert.equal((await p.evaluate(()=>nexusApi.tools.list())).length,2);
const configs=await p.evaluate(()=>nexusApi.connections.list());
assert.ok(JSON.stringify(configs).includes('验收 SQLite'));
console.log('Plugins and connections survived removal');
}
completed=true;
}finally{
 if(p){
  await Promise.race([p.evaluate(()=>{void window.nexusApi?.window.close()}).catch(()=>{}),delay(3000)]);
  await delay(250);
 }
 if(browser)await browser.close().catch(()=>{});
 if(cdpProxy)await cdpProxy.close().catch(()=>{});
 for(let i=0;i<100&&child.exitCode===null;i++)await delay(200);
 if(child.exitCode===null)child.kill();
 clearTimeout(timer);
 // A teardown assertion must never mask the startup or interaction failure.
 if(completed)assert.equal(child.exitCode,0,'App did not close normally'+(stderr?': '+stderr.trim():''));
}
}
await verify(1);
installCore();
await verify(2);
await verify(3);
execFileSync(join(dest,'Uninstall.exe'),['/S','_?='+dest],{windowsHide:true,timeout:60000});
assert.equal(existsSync(exe),false);
assert.ok(existsSync(join(profile,'nexusdb-store.json')));
console.log('Install, overwrite, extension lifecycle, lock and uninstall passed');
