// Only disposable MySQL, SSH, SOCKS5, CONNECT, HTTP tunnel and desktop profiles on loopback.
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import {startIsolatedMysql} from '../tests/fixtures/isolatedMysql.mjs';
import {startJumpHost} from '../tests/fixtures/jumpHost.mjs';
import {startProxy} from '../tests/fixtures/networkProxy.mjs';
import {startTestTunnel} from './fixtures/httpTunnel.mjs';

const tunnelMode=process.argv.includes('--http-tunnel');

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const exe=process.env.CONNBASE_TEST_EXE;
const packages=process.env.CONNBASE_TEST_DEV_CBP_DIR;
assert.ok(packages,'CONNBASE_TEST_DEV_CBP_DIR must contain signed SSH and MySQL builds');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NEXUS_|DEEPSEEK_)/i.test(key))delete env[key];
}
const profile=await mkdtemp(join(tmpdir(),'cb-route-test-'));
const evidence=resolve(process.env.CONNBASE_TEST_EVIDENCE||join(root,'release','qa','network-route'));
const resources=[],secrets=[],errors=[];
const own=async promise=>{
  const instance=await promise;
  resources.unshift(instance);
  return instance;
};
let desktop,page;
const button=(name,parent=page)=>parent.getByRole('button',{name,exact:true});
const click=(name,parent)=>button(name,parent).click();
const row=name=>page.locator('.cb-saved > .cb-row').filter({hasText:name});
const field=(text,parent=page)=>parent.getByLabel(text,{exact:true});

async function start(home=profile){
  desktop=await _electron.launch({executablePath:exe?resolve(exe):createRequire(import.meta.url)('electron'),
    cwd:root,env,timeout:35000,args:['--user-data-dir='+home,...(exe?[]:[root])]});
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(home));
  await desktop.evaluate(({BrowserWindow})=>{
    globalThis.fetch=async()=>{throw Error('offline');};
    BrowserWindow.getAllWindows()[0].setSize(1024,660);
  });
  page=await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(9000);
  page.on('pageerror',e=>errors.push(e.name));
  await page.context().setOffline(true);
  await page.getByText('连接工作台',{exact:true}).waitFor();
}

async function install(){
  for(const name of ['mysql','ssh']){
    await desktop.evaluate(({dialog},file)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
    },join(packages,name+'.cbp'));
    await page.evaluate(async name=>{
      const tools=window.nexusApi.tools;
      const id='drivers.'+name;
      const current=(await tools.list()).find(t=>t.id===id);
      const preview=await tools.preview();
      const item=current?.version===preview.tool.version &&
        (await tools.verifyPackage(id,current.version)).sha256===preview.packageHash?current:
        (await tools.install(preview.token)).find(t=>t.id===id);
      if(!item?.enabled || !(await tools.verifyPackage(id,item.version)).signed)throw Error('Expected signed package');
    },name);
  }
  await page.reload();
  await page.locator('.cb-engines [data-connector="drivers.mysql"]').waitFor();
}

async function database(name,host,login,port=3306){
  await page.locator('.cb-engines [data-connector="drivers.mysql"]').click();
  const input=text=>page.locator('label').filter({hasText:text}).locator('..').locator('input');
  await input('连接名称').fill(name);
  await input('主机地址').fill(host);
  await input('端口').fill(String(port));
  await field('用户名').fill(login.user);
  await page.locator('input[type="password"]').fill(login.password);
  await input('默认数据库').fill(login.database);
  await page.getByRole('checkbox',{name:/只读/}).check();
  await click('代理与多跳');
}

async function layer(name,kind,login,target,fingerprint){
  await click('新建配置');
  const dialog=page.getByRole('dialog',{name:'新建网络配置',exact:true});
  const entry=label=>field(label,dialog);
  await entry('配置名称').waitFor();
  assert.ok(await entry('配置名称').evaluate(el=>document.activeElement===el));
  await entry('配置名称').fill(name);
  await entry('网络类型').selectOption(kind);
  await entry('服务地址').fill(login.host);
  await entry('服务端口').fill(String(login.port));
  if(kind==='http-tunnel'){
    const secret=entry('隧道令牌');
    assert.equal(await secret.getAttribute('type'),'password');
    await secret.fill('invalid');
    assert.equal(await secret.getAttribute('aria-invalid'),'true');
    await dialog.getByRole('alert').filter({hasText:'请输入 64 位令牌'}).waitFor();
    await secret.fill(login.token);
    await entry('服务地址').fill('different.test');
    assert.equal(await secret.inputValue(),'');
    await entry('服务地址').fill(login.host);
    assert.ok(await button('测试此跳',dialog).isDisabled()&&await button('保存并加入路由',dialog).isDisabled());
    await secret.fill((login.token[0]==='0'?'1':'0')+login.token.slice(1));
    await click('测试此跳',dialog);
    await dialog.getByText(/HTTP 隧道认证失败/).waitFor();
    await secret.fill(login.token);
    await entry('测试目标主机').fill('wrong.invalid');
    await click('测试此跳',dialog);
    await dialog.getByText(/HTTP 隧道未接通指定目标/).waitFor();
  }else{
    if(!fingerprint)await entry('登录方式').selectOption('password');
    await entry('登录用户').fill(login.username);
    await entry('登录密码').fill(login.password);
  }
  if(target){
    await entry('测试目标主机').fill(target.host);
    await entry('测试目标端口').fill(String(target.port));
  }
  await click('测试此跳',dialog);
  if(fingerprint){
    await dialog.getByText(fingerprint,{exact:true}).waitFor();
    assert.ok(await button('保存并加入路由',dialog).isDisabled());
    await click('指纹一致，信任此跳',dialog);
    await click('测试此跳',dialog);
    await dialog.getByText('SSH 身份与登录验证通过。',{exact:true}).waitFor();
  }else if(kind==='http-tunnel'){
    await dialog.getByText('HTTP 隧道已连通获准目标。',{exact:true}).waitFor();
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+2));
    await dialog.screenshot({path:join(evidence,name==='独立入口'?'single.png':'tunnel.png'),animations:'disabled',scale:'css',maskColor:'#8492a6',
      mask:[entry('隧道令牌'),entry('测试目标端口'),entry('服务端口')]});
    console.log('PASS malformed token blocked locally, wrong token and mismatched target refused, HTTPS target confirmed');
  }else await dialog.getByText('代理已连通测试目标。',{exact:true}).waitFor();
  await click('保存并加入路由',dialog);
  await dialog.waitFor({state:'hidden'});
  await page.getByRole('listitem').filter({hasText:name}).first().waitFor();
}

async function query(name,count=4){
  await button('已连接',row(name)).waitFor();
  const result=await page.evaluate(async name=>{
    const {connections,sql}=window.nexusApi;
    const c=(await connections.list()).connections.find(c=>c.name===name);
    const state=(await connections.getStatuses())[c.id];
    const out=await sql.executeQuery(c.id,'SELECT 37 AS marker',c.database);
    return {count:state.networkLayers,ssh:state.sshActive,row:Number(out.results[0]?.rows?.[0]?.marker),
      server:state.serverVersion,readOnly:c.readOnly};
  },name);
  assert.match(result.server,/MySQL 8\./);
  assert.ok(result.row===37 && result.ssh===(count===4) && result.readOnly && result.count===count);
}
async function shot(name){
  const dialog=page.getByRole('dialog');
  assert.ok(await dialog.evaluate(el=>[el,...el.querySelectorAll('li')].every(n=>n.scrollWidth<=n.clientWidth+2)));
  await dialog.screenshot({path:join(evidence,name+'.png'),scale:'css',animations:'disabled'});
}
async function migrate(names,originals,first,last){
  const pass=randomUUID();
  secrets.push(pass);
  const work=join(profile,'copy'),file=join(profile,'network.cbsync');
  const dialog=()=>page.getByRole('dialog');
  const setDialog=async(response)=>{
    await desktop.evaluate(({dialog},{file,response})=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
      dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
      dialog.showMessageBox=async(_,options)=>{
        if(options.title!=='确认工作台同步'||options.defaultId!==0||options.cancelId!==0)throw Error('Unexpected confirmation');
        globalThis.syncApproval={message:options.message,detail:options.detail};
        return {response};
      };
    },{file,response});
  };
  const inspect=async()=>{
    const options=await desktop.evaluate(()=>globalThis.syncApproval);
    assert.ok(options?.message.includes('6 项登录凭据'));
    assert.equal(options.detail.includes('1 项 HTTP 隧道令牌'),tunnelMode);
    assert.ok(secrets.every(s=>!JSON.stringify(options).includes(s)));
  };
  const enter=async(send)=>{
    await click('同步工作台');
    if(!send)await field('操作').selectOption('receive');
    await field('同步口令').fill(pass);
    if(send)await field('再次输入同步口令').fill(pass);
  };
  const selectLogins=async(send)=>{
    await dialog().locator('summary').filter({hasText:'登录凭据'}).click();
    const box=text=>dialog().getByRole('checkbox',{name:new RegExp(text+' · '+(tunnelMode&&text===names[0]?'隧道令牌':'密码'))});
    assert.ok(await box('路由一').isDisabled());
    for(const name of names){
      assert.ok(!await box(name).isChecked());
      await box(name).check();
    }
    await box('路由一').focus();
    await page.keyboard.press('Space');
    await box('路由二').check();
    if(send){
      await box(names[0]).uncheck();
      assert.ok(!await box('路由一').isChecked()&&await box('路由二').isDisabled());
      await box(names[0]).check();
      await box('路由一').check();
      await box('路由二').check();
    }
    await shot(send?'save-selection':'restore-selection');
  };
  await setDialog(0);
  await enter(true);
  await click('选择保存内容');
  await click('补齐所需网络配置');
  await selectLogins(true);
  await click('使用所选内容');
  await click('选择文件并预览');
  await dialog().getByText('将加密保存 6 项登录凭据').waitFor();
  await click('确认保存');
  await dialog().getByText(/已取消敏感内容/).waitFor();
  await inspect();
  await assert.rejects(readFile(file),{code:'ENOENT'});
  await setDialog(1);
  await click('选择文件并预览');
  await dialog().getByText('查看快照中的连接和 SQL 标题').click();
  assert.ok((await dialog().innerText()).includes(names.join(' → ')));
  assert.equal((await dialog().innerText()).includes(' · 隧道令牌'),tunnelMode);
  await shot('save-review');
  await click('确认保存');
  await dialog().waitFor({state:'hidden'});
  const raw=await readFile(file,'utf8');
  assert.equal(JSON.parse(raw).version,5);
  assert.ok([...secrets,...names,'mysql.internal.test'].every(s=>!raw.includes(s)));
  await desktop.close();
  console.log('PASS explicit per-hop and connection opt-in, dependent selection cleared, native denial leaves no archive, encrypted v5 file');
  await mkdir(work);
  offlineProfile.createOfflineProfile(work);
  await start(work);
  await install();
  await setDialog(0);
  await enter(false);
  await click('选择文件并预览');
  await dialog().getByText(/快照含 6 项凭据，已选 0 项/).waitFor();
  await click('确认恢复');
  await dialog().getByText(/已取消敏感内容/).waitFor();
  assert.equal((await page.evaluate(()=>window.nexusApi.connections.networkProfiles())).length,0);
  await setDialog(1);
  await click('选择文件并预览');
  await click('选择恢复内容');
  await selectLogins(false);
  await click('更新预览');
  await dialog().getByText('将恢复 6 项登录凭据').waitFor();
  const review=await dialog().innerText();
  assert.ok([first.fingerprint,last.fingerprint].every(s=>review.includes(s)));
  assert.equal(review.includes(' · 隧道令牌'),tunnelMode);
  assert.ok(secrets.every(s=>!review.includes(s)));
  await dialog().getByText('请通过可信渠道核对 SSH 主机指纹').scrollIntoViewIfNeeded();
  await shot('restore-review');
  const count=()=>[first.observations.logins,last.observations.logins];
  const before=count();
  await click('确认恢复');
  await dialog().waitFor({state:'hidden'});
  await inspect();
  const read=()=>page.evaluate(async()=>({
    profiles:await window.nexusApi.connections.networkProfiles(),
    rows:(await window.nexusApi.connections.list()).connections
  }));
  const saved=await read();
  assert.equal(saved.profiles.length,4);
  assert.equal(saved.rows.length,2);
  assert.ok(secrets.every(s=>!JSON.stringify(saved).includes(s)));
  assert.ok(saved.profiles.every(p=>p.ready&&p.uses===2&&originals.every(o=>o.id!==p.id&&o.revision!==p.revision)));
  assert.ok(saved.rows.every(c=>c.savedSecrets?.includes('password')&&c.route.length===4));
  assert.deepEqual(count(),before);
  await desktop.close();
  const disk=await readFile(join(work,'nexusdb-store.json'),'utf8');
  assert.ok(secrets.every(s=>!disk.includes(s)));
  await start(work);
  assert.deepEqual(await read(),saved);
  for(const name of ['路由一','路由二']){
    await click('连接',row(name));
    await query(name);
  }
  assert.deepEqual(count(),before.map(v=>v+1));
  console.log('PASS rejected trust left copy empty, both pins reviewed, new local references, no automatic connection, restart and two real MySQL 8 queries over restored shared route');
}

// No previous session, no SSH jump and no proxy. Confirm a wrong certificate fails before credentials are usable.
async function directDatabase(mysql){
  const work=join(profile,'direct');
  await mkdir(work);
  offlineProfile.createOfflineProfile(work);
  const gateway=await own(startTestTunnel(profile,mysql.limited,env));
  const {host,port}=mysql.limited;
  const probe=async draft=>page.evaluate(({draft,target})=>window.nexusApi.connections.probeNetwork(
    crypto.randomUUID(),{draft:{...draft,name:'入口',kind:'http-tunnel',auth:'token',env:'local',username:''},target}),
    {draft,target:{host,port}});
  secrets.push(gateway.draft.token);
  delete env.NODE_EXTRA_CA_CERTS;
  await start(work);
  const untrusted=await probe(gateway.draft);
  assert.ok(!untrusted.success&&untrusted.message.includes('证书'));
  await desktop.close();
  env.NODE_EXTRA_CA_CERTS=gateway.ca;
  await start(work);
  await install();
  const label='隧道直达';
  await database(label,host,mysql.limited,port);
  await layer('独立入口','http-tunnel',gateway.draft,{host,port});
  await click('测试连接');
  await page.getByText(/连接测试通过/).waitFor();
  await click('保存并连接');
  await query(label,1);
  const original={...gateway.draft};
  await gateway.drop();
  await button('连接',row(label)).waitFor();
  await gateway.rotate();
  secrets.push(gateway.draft.token);
  const stale=await probe(original);
  assert.ok(!stale.success&&stale.message.includes('认证失败'));
  assert.ok((await probe(gateway.draft)).success);
  const blocked=await page.evaluate(async label=>{
    const {connections}=window.nexusApi;
    const c=(await connections.list()).connections.find(c=>c.name===label);
    return connections.connect(c.id);
  },label);
  assert.ok(blocked.status==='error'&&blocked.diagnostic?.code==='TUNNEL_AUTH');
  assert.ok(secrets.every(s=>!JSON.stringify([untrusted,stale,blocked]).includes(s)));
  await desktop.close();
  await gateway.close();
  delete env.NODE_EXTRA_CA_CERTS;
  console.log('PASS untrusted TLS refused, single-hop MySQL 8 read-only query, disconnect, old login rejected after rotation, new token accepted');
}

try{
  await mkdir(evidence,{recursive:true});
  const mysql=await own(startIsolatedMysql());
  secrets.push(mysql.limited.password);
  if(tunnelMode)await directDatabase(mysql);
  const last=await own(startJumpHost(mysql.limited.port));
  const inner=await own(startProxy('socks5',last.config.port));
  const first=await own(startJumpHost(inner.draft.port,{destination:inner.draft}));
  const outer=await own(tunnelMode?startTestTunnel(profile,first.config,env):startProxy('http-connect',first.config.port));
  if(tunnelMode)env.NODE_EXTRA_CA_CERTS=outer.ca;
  secrets.push(last.config.password,inner.draft.password,first.config.password,outer.draft.token??outer.draft.password);
  offlineProfile.createOfflineProfile(profile);
  await start();
  await install();
  const names=[tunnelMode?'HTTPS 入口':'办公网络','入口跳板机','内网代理','数据中心跳板机'];
  await database('路由一','mysql.internal.test',mysql.limited);
  await layer(names[0],tunnelMode?'http-tunnel':'http-connect',outer.draft,first.config);
  await layer(names[1],'ssh',first.config,null,first.fingerprint);
  await layer(names[2],'socks5',inner.draft,last.config);
  await layer(names[3],'ssh',last.config,null,last.fingerprint);
  if(tunnelMode){
    assert.ok(await button('第 2 跳上移').isDisabled()&&await button('第 1 跳下移').isDisabled());
    await button('第 3 跳上移').press('Enter');
    await button('第 2 跳下移').press('Enter');
  }else{
    await button('第 2 跳上移').press('Enter');
    await button('第 1 跳下移').press('Enter');
  }
  await shot('light');
  await click('测试连接');
  await page.getByText(/连接测试通过/).waitFor();
  await click('保存并连接');
  await query('路由一');
  console.log('PASS four layer creation, per-hop tests, host key verification, keyboard reorder, MySQL 8 query');
  const before=[first.observations.logins,last.observations.logins];
  await page.locator('button[title="切换深色主题"]').click();
  await database('路由二','second.internal.test',mysql.limited);
  const profiles=await page.evaluate(()=>window.nexusApi.connections.networkProfiles());
  assert.equal(profiles.length,4);
  for(const name of names){
    await field('网络配置').selectOption(profiles.find(p=>p.name===name).id);
    await click('加入路由');
  }
  await shot('dark');
  await click('保存并连接');
  await query('路由二');
  assert.deepEqual([first.observations.logins,last.observations.logins],before);
  assert.ok(secrets.every(s=>!JSON.stringify(profiles).includes(s)));
  const disk=await readFile(join(profile,'nexusdb-store.json'),'utf8');
  assert.ok(secrets.every(s=>!disk.includes(s)));
  await outer.drop();
  for(const name of ['路由一','路由二'])await button('连接',row(name)).waitFor();
  console.log('PASS two simultaneous SQL sessions, both SSH logins reused, upstream loss clears both sessions');
  await desktop.close();
  if(tunnelMode)await outer.start();
  await start();
  for(const name of ['路由一','路由二']){
    await click('连接',row(name));
    await query(name);
  }
  assert.deepEqual([first.observations.logins,last.observations.logins],before.map(v=>v+1));
  console.log('PASS restart, credential restoration, reconnect with fresh shared logins and both queries');
  if(process.argv.includes('--sync'))await migrate(names,profiles,first,last);
  assert.deepEqual(errors,[]);
}catch(error){
  const safe=secrets.reduce((s,t)=>s.replaceAll(t,'[redacted]'),String(error.stack||error));
  console.error(safe);
  if(page&&!page.isClosed()){
    const errors=await page.getByRole('alert').allTextContents();
    console.error(secrets.reduce((s,t)=>s.replaceAll(t,'[redacted]'),errors.join(' ')).slice(0,240));
  }
  process.exitCode=1;
}finally{
  await desktop?.close().catch(()=>{});
  for(const resource of resources)await resource.close();
  await rm(profile,{recursive:true,force:true,maxRetries:6,retryDelay:300});
}
