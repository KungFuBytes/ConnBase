// Exercise the built, dependency-free CLI with a throwaway profile and signed SQLite package.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';

const root=await mkdtemp(join(tmpdir(),'connbase-web-'));
const token=randomBytes(32).toString('hex');
const analyst=randomBytes(32).toString('hex');
const expired=randomBytes(32).toString('hex');
const profile=join(root,'profile.json');
const command=[join(root,'cli.cjs'),'--profile',profile];
const env={...process.env};
delete env.CONNBASE_WEB_TOKEN;
delete env.CONNBASE_CONTAINER_LOOPBACK;
delete env.NODE_PATH;
const options={cwd:root,env,windowsHide:true};
let server,browser;
try {
  const sqlite=join(root,'sample.sqlite');
  const db=new DatabaseSync(sqlite);
  db.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY,label TEXT,private_column TEXT)');
  const insert=db.prepare('INSERT INTO sample VALUES(?,?,?)');
  const hidden=randomBytes(24).toString('hex');
  for (let n=1;n<=64;n++) insert.run(n,n===60?null:n===2?'<strong>plain</strong>':'序号 '+n,hidden);
  db.close();
  const before=await readFile(sqlite);
  const mirror=join(root,'mirror.sqlite');
  const second=new DatabaseSync(mirror);
  const privateLabel=randomBytes(24).toString('hex');
  try {
    second.exec('CREATE TABLE alternate(id INTEGER PRIMARY KEY,caption TEXT,label TEXT); CREATE TABLE unkeyed(note TEXT)');
    second.prepare('INSERT INTO alternate VALUES(?,?,?)').run(1,'第二个连接',privateLabel);
  } finally { second.close(); }
  const mirrorBefore=await readFile(mirror);
  if (process.argv.includes('--source')) {
    const {build}=await import('esbuild');
    await build({bundle:true,platform:'node',format:'cjs',target:'node20',loader:{'.css':'text'},
      entryPoints:['src/cli/index.ts'],outfile:command[0]});
  } else await copyFile('dist-electron/cli.cjs',command[0]);
  await copyFile(join(process.env.CONNBASE_TEST_DEV_CBP_DIR||'examples/optional','sqlite.cbp'),join(root,'sqlite.cbp'));
  const sha256=createHash('sha256').update(await readFile(join(root,'sqlite.cbp'))).digest('hex');
  // The second connection also exercises an alias inherited by ordinary JS objects.
  const access=(id,key,tables,ttl=3600000)=>({id,sync:null,tokenSha256:createHash('sha256').update(key).digest('hex'),
    expiresAt:new Date(Date.now()+ttl).toISOString(),tables});
  const summaryGrant={connection:'demo',table:'items',operations:['summary']};
  const full=access('viewer',token,['demo','constructor'].flatMap(connection=>[
    {connection,table:'items',operations:connection==='demo'?['schema','rows','summary']:['schema','rows']},
    {connection,table:'structure',operations:['schema']},
  ]));
  const limited=access('analyst',analyst,[summaryGrant]);
  const grants=[full,limited,access('expired',expired,[summaryGrant],-60000)];
  const configure=(allowUnkeyed,webGrants=grants)=>writeFile(profile,JSON.stringify({schemaVersion:3,webGrants,connections:[
    {id:'demo',driver:'sqlite',file:'sample.sqlite',package:'sqlite.cbp',sha256,tables:[
      {id:'items',name:'sample',columns:['id','label'],operations:['schema','rows','summary']},
      {id:'structure',name:'sample',columns:['id'],operations:['schema']},
    ]},
    {id:'constructor',driver:'sqlite',file:'mirror.sqlite',package:'sqlite.cbp',sha256,tables:[
      {id:'items',name:'alternate',columns:['id','caption'],operations:['schema','rows']},
      {id:'structure',name:'unkeyed',columns:['note'],operations:allowUnkeyed?['schema','rows']:['schema']},
    ]}]}));
  const mirrorArgs={connection:'constructor',table:'items'};
  const mirrorRow={id:1,caption:'第二个连接'};
  function invoke(args,input='') {
    const {status,stdout,stderr}=spawnSync(process.execPath,[...command,...args],{...options,encoding:'utf8',timeout:20000,input});
    if ([hidden,privateLabel,token,analyst,expired].some(value=>(stdout+stderr).includes(value))) throw Error('Private data appeared in CLI output');
    return {status,stdout,stderr};
  }
  await configure(true);
  const failedDoctor=invoke(['doctor']);
  assert.equal(failedDoctor.status,1,failedDoctor.stderr);
  const failedReport=JSON.parse(failedDoctor.stdout);
  assert.equal(failedReport.ok,false);
  assert.deepEqual(failedReport.connections.map(c=>[c.id,c.ok]),[['demo',true],['constructor',false]]);
  // Metadata-only access to that same table must remain possible.
  await configure(false);
  const doctor=invoke(['doctor']);
  assert.equal(doctor.status,0,doctor.stderr);
  assert.equal(JSON.parse(doctor.stdout).ok,true);
  assert.deepEqual(JSON.parse(doctor.stdout).connections.map(c=>[c.id,c.ok]),[['demo',true],['constructor',true]]);
  assert.deepEqual(JSON.parse(invoke(['rows','constructor','items']).stdout).rows,[mirrorRow]);
  assert.equal(invoke(['rows','constructor','structure']).status,1);
  assert.equal(invoke(['rows','demo','structure']).status,1);
  assert.equal(invoke(['rows','demo','items','--write']).status,1);
  const summary={total:'64',columns:[{name:'id',nonNull:'64',nulls:'0'},{name:'label',nonNull:'63',nulls:'1'}]};
  assert.deepEqual(JSON.parse(invoke(['summary','demo','items']).stdout),summary);
  assert.equal(invoke(['summary','constructor','items']).status,1);
  assert.equal(invoke(['summary','demo','items','--sql','SELECT 1']).status,1);
  const data=invoke(['rows','demo','items','--page','2','--limit','50']);
  assert.equal(JSON.parse(data.stdout).rows[0].id,51);
  const rpc=[{id:1,method:'initialize'},{method:'notifications/initialized'},{id:2,method:'tools/list'},
    {id:3,method:'tools/call',params:{name:'read_rows',arguments:{connection:'demo',table:'items',limit:2}}},
    {id:4,method:'tools/call',params:{name:'read_rows',arguments:{connection:'demo',table:'sample'}}},
    {id:5,method:'tools/call',params:{name:'read_rows',arguments:mirrorArgs}},
    {id:6,method:'tools/call',params:{name:'read_rows',arguments:{...mirrorArgs,columns:['label']}}},
    {id:7,method:'tools/call',params:{name:'summarize_table',arguments:{connection:'demo',table:'items'}}}];
  const stdio=invoke(['mcp'],rpc.map(r=>JSON.stringify({jsonrpc:'2.0',...r})).join('\n')+'\n');
  assert.equal(stdio.status,0,stdio.stderr);
  const messages=stdio.stdout.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(messages.map(m=>m.id),[1,2,3,4,5,6,7]);
  assert.equal(messages[1].result.tools.length,4);
  assert.equal(JSON.parse(messages[2].result.content[0].text).rows.length,2);
  assert.equal(messages[3].result.isError,true);
  assert.deepEqual(JSON.parse(messages[4].result.content[0].text).rows,[mirrorRow]);
  assert.equal(messages[5].result.isError,true);
  assert.deepEqual(JSON.parse(messages[6].result.content[0].text),summary);
  const obsolete=spawnSync(process.execPath,[...command,'web','--port','0'],{
    ...options,env:{...env,CONNBASE_WEB_TOKEN:token},encoding:'utf8',timeout:10000,
  });
  assert.equal(obsolete.status,1);
  assert.match(obsolete.stderr,/已停用 CONNBASE_WEB_TOKEN/);
  assert.ok(!obsolete.stderr.includes(token));
  server=spawn(process.execPath,[...command,'web','--port','0'],{...options,stdio:['ignore','pipe','pipe']});
  const [chunk]=await Promise.race([once(server.stdout,'data',{signal:AbortSignal.timeout(20000)}),
    once(server,'exit').then(()=>{throw Error('Web server exited before listening');})]);
  const origin=chunk.toString().trim();
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const ready=async status=>{
    const result=await fetch(origin+'/ready');
    assert.equal(result.status,status);
    assert.equal(result.headers.get('cache-control'),'no-store');
    assert.equal(await result.text(),'');
  };
  await ready(204);
  assert.equal((await fetch(origin+'/ready',{headers:{origin:'https://example.invalid'}})).status,403);
  const authFor=key=>({authorization:'Bearer '+key});
  const post=(path,headers,body)=>fetch(origin+path,{method:'POST',headers:{origin,'content-type':'application/json',...headers},
    body:body&&JSON.stringify(body)});
  const api=(headers,args,name='read_rows')=>post('/read',headers,{name,args});
  assert.equal((await api({},{})).status,401);
  assert.equal((await api(authFor(token),mirrorArgs)).status,401);
  assert.equal((await post('/login',authFor(expired))).status,401);
  const login=async key=>authFor((await (await post('/login',authFor(key))).json()).session);
  const auth=await login(token);
  const restricted=await login(analyst);
  assert.deepEqual(await (await api(restricted,{},'list_connections')).json(),[
    {id:'demo',driver:'sqlite',tables:[{id:'items',operations:['summary']}]}]);
  const target={connection:'demo',table:'items'};
  assert.deepEqual(await (await api(restricted,target,'summarize_table')).json(),summary);
  for(const name of ['read_rows','describe_table','execute_sql']) assert.equal((await api(restricted,target,name)).status,400);
  assert.equal((await api(restricted,mirrorArgs,'summarize_table')).status,400);
  await configure(false,[full]);
  assert.equal((await api(restricted,target,'summarize_table')).status,401);
  await configure(false);
  assert.equal((await post('/check',restricted)).status,401);
  const temporary=await login(analyst);
  assert.equal((await post('/logout',temporary)).status,204);
  assert.equal((await post('/check',temporary)).status,401);
  assert.equal((await api({...auth,origin:'https://other.invalid'},{})).status,403);
  assert.equal((await api(auth,{connection:'demo',table:'structure'})).status,400);
  assert.equal((await api(auth,{connection:'demo',table:'items',sql:'SELECT 1'})).status,400);
  assert.equal((await api(auth,{...mirrorArgs,columns:['label']})).status,400);
  const simultaneous=await Promise.all([api(auth,{connection:'demo',table:'items',limit:1}),api(auth,mirrorArgs)]);
  assert.deepEqual(simultaneous.map(r=>r.status),[200,200]);
  const [firstPage,otherPage]=await Promise.all(simultaneous.map(r=>r.json()));
  assert.deepEqual(firstPage.rows,[{id:1,label:'序号 1'}]);
  assert.deepEqual(otherPage.columns,['id','caption']);
  assert.deepEqual(otherPage.rows,[mirrorRow]);
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:375,height:650},colorScheme:'dark'});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(8000);
  await page.goto(origin);
  const click=label=>page.getByRole('button',{name:label,exact:true}).click();
  await page.getByLabel('访问令牌').fill('invalid');
  await click('查看已授权的表');
  await page.getByText(/登录失败/).waitFor();
  await page.getByLabel('访问令牌').fill(token);
  await page.keyboard.press('Enter');
  await page.getByText('2 个字段').waitFor();
  await click('数据');
  await page.getByText('第 1 页 · 50 行').waitFor();
  assert.equal(await page.locator('td strong').count(),0);
  assert.equal(await page.getByText('<strong>plain</strong>',{exact:true}).count(),1);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(await page.evaluate(()=>document.documentElement.dataset.cbTheme),'dark');
  await page.emulateMedia({colorScheme:'light'});
  await click('下一页');
  await page.getByText('第 2 页 · 14 行').waitFor();
  assert.equal(await page.getByText('序号 51',{exact:true}).count(),1);
  assert.equal((await page.content()).includes(hidden),false);
  // Trigger overlapping requests without awaiting any intermediate page or schema.
  await page.evaluate(()=>{
    document.querySelector('#reload').click();
    const selector=document.querySelector('#db');
    for (const id of ['constructor','demo','constructor']) {
      selector.value=id;
      selector.dispatchEvent(new Event('change',{bubbles:true}));
    }
  });
  await page.getByRole('cell',{name:'caption',exact:true}).waitFor();
  assert.equal(await page.inputValue('#db'),'constructor');
  assert.equal(await page.inputValue('#table'),'items');
  assert.equal(await page.getByRole('cell',{name:'label',exact:true}).count(),0);
  await click('数据');
  await page.getByText('第 1 页 · 1 行').waitFor();
  assert.deepEqual(await page.locator('#grid th').allTextContents(),['id','caption']);
  assert.deepEqual(await page.locator('#grid td').allTextContents(),['1',mirrorRow.caption]);
  assert.equal((await page.content()).includes(privateLabel),false);
  await page.locator('#table').selectOption('structure');
  await page.getByText(/仅获准查看结构/).waitFor();
  assert.equal(await page.getByRole('button',{name:'数据',exact:true}).isDisabled(),true);
  await page.locator('#db').selectOption('demo');
  await page.getByRole('cell',{name:'label',exact:true}).waitFor();
  await click('数据');
  await page.getByText('第 1 页 · 50 行').waitFor();
  assert.equal(await page.getByText('序号 1',{exact:true}).count(),1);
  assert.equal(await page.getByText(mirrorRow.caption,{exact:true}).count(),0);
  await page.locator('#table').selectOption('structure');
  await page.getByText(/仅获准查看结构/).waitFor();
  assert.equal(await page.getByRole('button',{name:'数据',exact:true}).isDisabled(),true);
  await click('退出');
  await page.getByLabel('访问令牌').fill(analyst);
  await click('查看已授权的表');
  await page.getByText('共 64 行 · 2 个字段',{exact:true}).waitFor();
  assert.equal(await page.locator('#db option').count(),1);
  assert.equal(await page.locator('#table option').count(),1);
  assert.deepEqual(await page.locator('#grid td').allTextContents(),['id','64','0','label','63','1']);
  assert.ok(await page.getByRole('button',{name:'数据',exact:true}).isDisabled());
  assert.ok(await page.getByRole('button',{name:'结构',exact:true}).isDisabled());
  await configure(false,[full]);
  await click('刷新');
  await page.getByText(/会话已失效/).waitFor();
  await writeFile(profile,'{');
  await ready(503);
  assert.equal((await post('/check',auth)).status,401);
  assert.equal(await readFile(profile,'utf8'),'{');
  await configure(false);
  await ready(204);
  assert.equal((await post('/check',auth)).status,401);
  assert.equal(await page.locator('td').count(),0);
  assert.equal(await page.locator('#db option,#table option').count(),0);
  assert.equal(await page.getByLabel('访问令牌').inputValue(),'');
  assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
  assert.deepEqual(errors,[]);
  assert.deepEqual(await readFile(sqlite),before);
  assert.deepEqual(await readFile(mirror),mirrorBefore);
  console.log('PASS standalone CLI, MCP stdio, Web, scoped summaries, expiry, logout, revocation, invalid policy, pagination, narrow viewport and database integrity');
} finally {
  await browser?.close();
  if (server && server.exitCode===null && !server.signalCode) {
    const closed=once(server,'exit');
    server.kill();
    await closed;
  }
  await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:200});
}
