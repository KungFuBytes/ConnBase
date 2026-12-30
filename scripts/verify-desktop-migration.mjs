// Run "origin" and "relay" on separate installations with a fresh shared directory and a one-time passphrase.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {withDesktop} from './fixtures/packagedSession.mjs';

const [role,directory]=process.argv.slice(2);
const password=process.env.CONNBASE_TEST_SYNC_PASSWORD;
assert.ok(['origin','relay'].includes(role)&&directory&&password?.length>=24&&process.env.CONNBASE_TEST_EXE);
delete process.env.CONNBASE_TEST_SYNC_PASSWORD;
const exchange=resolve(directory),out=join(exchange,'out.cbsync'),back=join(exchange,'back.cbsync');
const work=await mkdtemp(join(tmpdir(),'connbase-roundtrip-'));
const create=async name=>{const home=join(work,name);await mkdir(home);return home;};
const title='订单验收',query='SELECT 913 AS marker',login='跨系统工作台',tag='验收标签';
const denied=[password];
let server,gateway;
const clean=value=>assert.ok(!denied.some(s=>JSON.stringify(value).includes(s)),'Private value exposed');
const launch=(home,job)=>withDesktop(home,job,gateway?.ca);
const scope={models:[],modelSecrets:[],serviceSecrets:[],panels:[],connections:'all',profiles:'all',
  connectionSecrets:[],profileSecrets:[],snippets:'all',pins:true,settings:'all'};
const wait=async name=>{
  const end=Date.now()+240000;
  while(Date.now()<end){
    try{if((await stat(join(exchange,name))).isFile())return;}
    catch(e){if(e.code!=='ENOENT')throw e;}
    try{if((await stat(join(exchange,'failed'))).isFile())throw Error('Other installation failed');}
    catch(e){if(e.code!=='ENOENT')throw e;}
    await delay(350);
  }
  throw Error('Other installation did not finish');
};
const ready=name=>writeFile(join(exchange,name),'ready',{flag:'wx',mode:0o600});

async function dialogs(app,file,permit){
  await app.evaluate(({dialog},{file,permit})=>{
    dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
    globalThis.approved=0;
    dialog.showMessageBox=async(_,options)=>{
      if(options.title!=='确认工作台同步'||options.cancelId!==0||options.defaultId!==0)throw Error('Unexpected confirmation');
      globalThis.approved++;
      return {response:permit?1:0};
    };
  },{file,permit});
}

async function transfer({app,page},direction,file){
  const send=direction==='send';
  const request={direction,password,destination:{kind:'file'},scope:{...scope}};
  const preview=previous=>page.evaluate(({request,previous})=>window.nexusApi.workspace.syncPreview(request,previous),
    {request,previous});
  const apply=id=>page.evaluate(({request,id})=>window.nexusApi.workspace.syncApply(request,id),{request,id});
  for(const permit of [false,true]){
    await dialogs(app,file,permit);
    let catalog,id;
    if(send)catalog=await page.evaluate(()=>window.nexusApi.workspace.syncCatalog());
    else{
      request.scope={...scope};
      const first=await preview();
      clean(first);
      assert.deepEqual(first.logins,[]);
      assert.ok(first.availableLogins>=1);
      id=first.id;
      catalog=first.catalog;
    }
    clean(catalog);
    request.scope.connectionSecrets=catalog.connections.filter(c=>c.login).map(c=>c.id);
    request.scope.profileSecrets=catalog.profiles.filter(p=>p.login).map(p=>p.id);
    const item=await preview(id);
    clean(item);
    assert.equal(item.logins.length,1+catalog.profiles.length);
    if(catalog.profiles.length)assert.ok(item.logins.some(line=>line.endsWith('隧道令牌')));
    if(permit)await apply(item.id);
    else{
      await assert.rejects(apply(item.id),/已取消敏感内容/);
      if(send)await assert.rejects(stat(file),{code:'ENOENT'});
      else assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),0);
    }
    assert.equal(await app.evaluate(()=>globalThis.approved),1);
  }
  const raw=await readFile(file,'utf8');
  assert.equal(JSON.parse(raw).version,5);
  for(const text of [login,tag,query,title,...denied])assert.ok(!raw.includes(text),'Snapshot stored plaintext');
  console.log('PASS',direction,'v5 archive, explicit credential choice, native decline and confirmation');
}

async function rejectInvalid({app,page},home,file){
  const store=join(home,'nexusdb-store.json');
  const before=await readFile(store,'utf8');
  const raw=await readFile(file,'utf8');
  const wrongVersion=join(work,'obsolete.cbsync');
  await writeFile(wrongVersion,JSON.stringify({...JSON.parse(raw),version:4}),{mode:0o600,flag:'wx'});
  for(const [input,key] of [[wrongVersion,password],[file,randomUUID()]]){
    const original=await readFile(input,'utf8');
    await dialogs(app,input,false);
    const request={direction:'receive',password:key,destination:{kind:'file'},scope};
    await assert.rejects(page.evaluate(req=>window.nexusApi.workspace.syncPreview(req),request),/无法读取快照/);
    assert.equal(await app.evaluate(()=>globalThis.approved),0);
    assert.ok(await readFile(input,'utf8')===original,'Rejected archive changed');
    assert.ok(await readFile(store,'utf8')===before,'Workspace changed after rejected preview');
  }
  console.log('PASS v4 and incorrect passphrase rejected, current workspace and source files unchanged');
}

async function seed(page){
  const {host,port,user,password:secret,database}=server.limited;
  const profile=gateway?.draft;
  const result=await page.evaluate(async({host,port,user,secret,database,profile,login,tag,title,query})=>{
    const {connections,workspace}=window.nexusApi;
    let route;
    if(profile){
      const {id,revision}=await connections.saveNetworkProfile({...profile,name:'隧道',kind:'http-tunnel',
        env:'local',auth:'token',username:''});
      route=[{id,revision}];
    }
    const now=new Date().toISOString();
    const conn=await connections.save({id:crypto.randomUUID(),name:login,type:'mysql',env:'local',connectorSource:'local',
      connectorId:'drivers.mysql',host,port,username:user,password:secret,database,route,tags:[tag],readOnly:true,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true},
      createdAt:now,updatedAt:now});
    await workspace.saveSnippet({id:crypto.randomUUID(),title,content:query,connectionId:conn.id,dbType:'mysql',
      createdAt:now,updatedAt:now,tags:[]});
    await workspace.saveSettings({theme:'dark',sidebarWidth:268});
    return conn;
  },{host,port,user,secret,database,profile,login,tag,title,query});
  clean(result);
  return result.id;
}

async function verify(page,returned,cleared=false){
  const state=await page.evaluate(async()=>{
    const {connections,workspace}=window.nexusApi;
    const rows=(await connections.list()).connections;
    const profiles=await connections.networkProfiles();
    const snippets=await workspace.getSnippets();
    const settings=await workspace.getSettings();
    return {rows,profiles,snippets,settings,statuses:await connections.getStatuses()};
  });
  clean(state);
  const {rows,profiles,snippets,settings,statuses}=state;
  assert.deepEqual(statuses,{});
  assert.equal(rows.length,1);
  const [c]=rows;
  assert.ok(c.name===login&&c.tags.includes(tag)&&c.readOnly&&!c.password);
  assert.equal(!!c.savedSecrets?.includes('password'),!cleared);
  assert.equal(profiles.length,Array.isArray(c.route)?1:0);
  if(profiles.length){
    assert.ok(profiles[0].kind==='http-tunnel'&&!profiles[0].token&&profiles[0].ready===!cleared);
    assert.equal(c.route[0].id,profiles[0].id);
    assert.equal(c.route[0].revision===profiles[0].revision,!cleared);
  }
  assert.equal(snippets.length,1);
  assert.ok(snippets[0].title===title&&snippets[0].content===query&&snippets[0].connectionId===c.id);
  assert.equal(settings.theme,returned?'light':'dark');
  assert.equal(settings.sidebarWidth,returned?284:268);
  return c;
}

async function realQuery(page,id){
  const ok=await page.evaluate(async({id,query})=>{
    const {connections,sql}=window.nexusApi;
    const conn=await connections.connect(id);
    if(conn.status!=='connected')throw Error('Cannot open the isolated database '+conn.diagnostic?.code);
    try{
      const data=await sql.executeQuery(id,query);
      return !data.hasError&&Number(data.results[0]?.rows?.[0]?.marker)===913;
    }finally{await connections.disconnect(id);}
  },{id,query});
  assert.ok(ok);
  console.log('PASS isolated MySQL query',gateway?'through the HTTPS tunnel':'on loopback');
}

async function revoke(home){
  await launch(home,async({page})=>{
    const loaded=page.waitForEvent('load');
    await page.evaluate(()=>window.nexusApi.security.clearCredentials(''));
    await loaded;
    await page.getByText('连接工作台',{exact:true}).waitFor();
  });
  await launch(home,async({page})=>{await verify(page,true,true);});
  console.log('PASS after credential removal and restart, no saved secrets, old route unusable, SQL still bound');
}

async function origin(){
  await mkdir(exchange,{mode:0o700});
  const {startIsolatedMysql}=await import('../tests/fixtures/isolatedMysql.mjs');
  server=await startIsolatedMysql();
  denied.push(server.limited.password);
  if(process.env.CONNBASE_TEST_HTTP_TUNNEL){
    const {startTestTunnel}=await import('./fixtures/httpTunnel.mjs');
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(SystemRoot|PATH|TEMP|TMP|HOME|LANG)$/i.test(k)));
    gateway=await startTestTunnel(work,server.limited,env);
    denied.push(gateway.draft.token);
  }
  const sender=await create('sender'),recipient=await create('recipient');
  let initial;
  await launch(sender,async ctx=>{
    initial=await seed(ctx.page);
    await verify(ctx.page,false);
    await realQuery(ctx.page,initial);
    await transfer(ctx,'send',out);
  });
  await ready('sent');
  await wait('returned');
  await launch(recipient,ctx=>transfer(ctx,'receive',back));
  await launch(recipient,async ctx=>{
    await rejectInvalid(ctx,recipient,back);
    const {page}=ctx;
    const c=await verify(page,true);
    assert.notEqual(c.id,initial);
    assert.ok(c.host===server.limited.host&&c.port===server.limited.port&&c.username===server.limited.user&&c.database===server.limited.database);
    assert.equal(!!c.route,!!gateway);
    if(gateway){
      const [p]=await page.evaluate(()=>window.nexusApi.connections.networkProfiles());
      assert.ok(p.host===gateway.draft.host&&p.port===gateway.draft.port);
    }
    await realQuery(page,c.id);
  });
  clean(await readFile(join(recipient,'nexusdb-store.json'),'utf8'));
  await revoke(recipient);
}

async function relay(){
  await wait('sent');
  const home=await create('relay');
  await launch(home,ctx=>transfer(ctx,'receive',out));
  await launch(home,async ctx=>{
    await rejectInvalid(ctx,home,out);
    await verify(ctx.page,false);
    console.log('PASS restored Unicode labels, SQL binding, settings and protected credentials after restart');
    await ctx.page.evaluate(()=>window.nexusApi.workspace.saveSettings({theme:'light',sidebarWidth:284}));
    await transfer(ctx,'send',back);
  });
  await revoke(home);
  await ready('returned');
}

try{
  await (role==='origin'?origin():relay());
  console.log('PASS migration',role,process.platform);
}catch(error){
  if(role==='relay')await ready('failed').catch(()=>{});
  const safe=denied.reduce((s,t)=>s.replaceAll(t,'[redacted]'),String(error.stack||error));
  console.error(safe.slice(0,1200));
  process.exitCode=1;
}finally{
  await gateway?.close();
  await server?.close();
  await rm(work,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
