// Run on a local Docker host after build:electron. Never use an existing project, config or data file.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {chmod,copyFile,mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';

const args=process.argv.slice(2);
if(args.length && (args.length!==2 || args[0]!=='--previous-image' ||
   !/^[a-z0-9][a-zA-Z0-9_./:@-]{0,254}$/.test(args[1])))throw Error('Usage: node scripts/verify-container.mjs [--previous-image local-image]');
const previous=args[1];
const project=fileURLToPath(new URL('../',import.meta.url));
const name='cbverify-'+randomBytes(8).toString('hex');
const image=name+':candidate',service='workspace';
const secret=()=>randomBytes(32).toString('hex');
const sha=data=>createHash('sha256').update(data).digest('hex');
const first=secret(),next=secret(),limited=secret(),hidden=secret();
const env={...process.env};
for(const key of Object.keys(env))if(/^(COMPOSE_|CONNBASE_|NODE_OPTIONS)/i.test(key))delete env[key];
const text=(value)=>String(value??'').slice(-750);
function docker(args,input,timeout=75000){
  const result=spawnSync('docker',args,{env,encoding:'utf8',windowsHide:true,input,timeout,maxBuffer:4*1024*1024});
  if(result.error)throw result.error;
  if(result.status!==0)throw Error('Docker '+args[0]+' failed: '+text(result.stderr||result.stdout));
  return result.stdout.trim();
}
const endpoint=env.DOCKER_HOST||docker(['context','inspect','--format','{{.Endpoints.docker.Host}}']);
if(!/^(?:unix:\/\/\/|npipe:\/\/)/.test(endpoint))throw Error('A local Docker daemon is required.');
assert.equal(docker(['info','--format','{{.OSType}}']),'linux');
const priorId=previous?docker(['image','inspect',previous,'--format','{{.Id}}']):undefined;
async function choosePort(){
  const s=createServer();
  s.listen(0,'127.0.0.1');
  await once(s,'listening');
  const {port}=s.address();
  await new Promise(done=>s.close(done));
  return String(port);
}
const port=await choosePort(),origin='http://127.0.0.1:'+port;
const root=await mkdtemp(join(tmpdir(),name+'-'));
const config=join(root,'config'),context=join(root,'build'),file=join(config,'profile.json');
Object.assign(env,{CONNBASE_CONFIG_DIR:config,CONNBASE_WEB_PORT:port,CONNBASE_IMAGE:image,COMPOSE_DISABLE_ENV_FILE:'1'});
const compose=(args,input,timeout)=>docker(['compose','--project-name',name,'--project-directory',context,
  '-f',join(context,'compose.headless.yaml'),...args],input,timeout);
let baseline,started=false,built=false;
// Docker replaces the listener synchronously. Probe each deployment on a new connection.
const get=path=>fetch(origin+path,{headers:{connection:'close'},signal:AbortSignal.timeout(3500),redirect:'error'});
async function waitFor(fn,label,ms=30000){
  const end=Date.now()+ms;
  while(Date.now()<end){
    if(await fn())return;
    await delay(300);
  }
  throw Error('Timed out waiting for '+label);
}
const alive=async()=>{try{return (await get('/')).status===200;}catch{return false;}};
const post=(path,token,body)=>fetch(origin+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(7000),
  headers:{connection:'close',origin,authorization:'Bearer '+token,'content-type':'application/json'},body:body&&JSON.stringify(body)});
async function login(token){
  const r=await post('/login',token);
  assert.equal(r.status,200);
  const {session}=await r.json();
  assert.ok(session && session!==token);
  return session;
}
const query=(key,method='read_rows')=>post('/read',key,{name:method,args:{connection:'demo',table:'items'}});
const rows=[{id:1,title:'仓库甲'},{id:2,title:'仓库乙'}];
async function checkRows(key){
  const r=await query(key);
  assert.equal(r.status,200);
  const value=await r.json();
  assert.ok(!JSON.stringify(value).includes(hidden));
  assert.deepEqual(value.rows,rows);
}
const grant=(id,key,operations)=>({id,tokenSha256:sha(key),expiresAt:new Date(Date.now()+3600000).toISOString(),
  tables:[{connection:'demo',table:'items',operations}]});
const viewer=grant('reader',first,['rows','schema','summary']);
const update=grant('reader',next,['rows','schema','summary']);
const stats=grant('totals',limited,['summary']);
async function writeProfile(data){
  const target=file+'.new';
  await writeFile(target,typeof data==='string'?data:JSON.stringify(data),{flag:'wx',mode:0o644});
  await chmod(target,0o644);
  await rename(target,file);
}
async function startPrevious(){
  baseline=docker(['run','--rm','-d','--pull','never','--name',name+'-prior','--read-only','--cap-drop=ALL',
    '--security-opt=no-new-privileges','--mount','type=bind,src='+config+',dst=/config,readonly',
    '-p','127.0.0.1:'+port+':'+port,priorId,'web','--port',port]);
  await waitFor(alive,'previous image');
}
function stopPrevious(){
  if(baseline){docker(['stop','--time','8',baseline]);baseline=undefined;}
}
function up(){
  started=true;
  compose(['up','-d','--no-build','--pull','never','--wait','--wait-timeout','45']);
  const id=compose(['ps','-q',service]);
  assert.ok(id);
  const [inspect]=JSON.parse(docker(['inspect',id]));
  assert.equal(inspect.Config.User,'node');
  assert.equal(inspect.State.Health.Status,'healthy');
  assert.ok(inspect.HostConfig.ReadonlyRootfs && !inspect.HostConfig.Privileged);
  assert.ok(inspect.HostConfig.CapDrop.includes('ALL'));
  assert.ok(inspect.HostConfig.SecurityOpt.some(opt=>opt.startsWith('no-new-privileges')));
  assert.deepEqual(inspect.Mounts.map(m=>[m.Type,m.Destination,m.RW]),[['bind','/config',false]]);
  assert.deepEqual(inspect.NetworkSettings.Ports[port+'/tcp'],[{HostIp:'127.0.0.1',HostPort:port}]);
  assert.equal(docker(['exec',id,'node','-p','process.getuid()']),'1000');
  return id;
}
function down(){if(started){compose(['down','--timeout','8']);started=false;}}

try{
  await mkdir(config);
  await chmod(config,0o755);
  await mkdir(join(context,'dist-electron'),{recursive:true});
  for(const path of ['compose.headless.yaml','Dockerfile.headless','Dockerfile.headless.dockerignore','dist-electron/cli.cjs']){
    await copyFile(join(project,path),join(context,path));
  }
  const sqlite=join(config,'sample.sqlite'),driver=join(config,'sqlite.cbp');
  const db=new DatabaseSync(sqlite);
  try{
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY,title TEXT,internal TEXT)');
    const add=db.prepare('INSERT INTO sample VALUES(?,?,?)');
    for(const row of rows)add.run(row.id,row.title,hidden);
  }finally{db.close();}
  await copyFile(resolve(process.env.CONNBASE_TEST_DEV_CBP_DIR||join(project,'examples','optional'),'sqlite.cbp'),driver);
  for(const path of [sqlite,driver])await chmod(path,0o644);
  const before=sha(await readFile(sqlite)),sha256=sha(await readFile(driver));
  const connections=[{id:'demo',driver:'sqlite',file:'sample.sqlite',package:'sqlite.cbp',sha256,
    tables:[{id:'items',name:'sample',columns:['id','title'],operations:['schema','rows','summary']}]}];
  const profile={schemaVersion:2,connections,webGrants:[viewer,stats]};
  await writeProfile(profile);
  compose(['config','--quiet']);
  built=true;
  compose(['build',service],undefined,300000);
  const candidate=docker(['image','inspect',image,'--format','{{.Id}}']);
  assert.notEqual(candidate,priorId);
  console.log('Built candidate',candidate,'on',docker(['version','--format','{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}']));
  const run=(cmd,input)=>docker(['run','--pull','never','--rm','-i','--network','none','--read-only',
    '--cap-drop=ALL','--security-opt=no-new-privileges','--mount','type=bind,src='+config+',dst=/config,readonly',
    candidate,...cmd],input);
  assert.ok(JSON.parse(run(['doctor'])).ok);
  const input={id:7,jsonrpc:'2.0',method:'tools/call',params:{name:'read_rows',arguments:{connection:'demo',table:'items'}}};
  const stdio=JSON.parse(run(['mcp'],JSON.stringify(input)+'\n'));
  assert.deepEqual(JSON.parse(stdio.result.content[0].text).rows,rows);
  assert.deepEqual(JSON.parse(run(['rows','demo','items'])).rows,rows);
  console.log('PASS signed SQLite, offline doctor, CLI and MCP with no network or write access');
  let priorSession;
  if(previous){
    await startPrevious();
    priorSession=await login(first);
    await checkRows(priorSession);
    stopPrevious();
    console.log('PASS previous image',priorId,'read the original mount');
  }
  const container=up();
  await waitFor(alive,'published loopback port');
  if(priorSession)assert.equal((await query(priorSession)).status,401);
  assert.equal((await get('/ready')).status,204);
  const initial=await login(first);
  await checkRows(initial);
  const onlyCounts=await login(limited);
  assert.equal((await query(onlyCounts)).status,400);
  assert.equal((await (await query(onlyCounts,'summarize_table')).json()).total,'2');
  console.log('PASS Compose health, non-root user, dropped capabilities, read-only root and mount, exact loopback port and scoped reads');
  compose(['restart','--timeout','8',service]);
  await waitFor(alive,'restart');
  assert.equal((await query(initial)).status,401);
  const reopened=await login(first);
  await checkRows(reopened);
  const keep=await login(limited);
  await writeProfile({...profile,webGrants:[update,stats]});
  assert.equal((await query(reopened)).status,401);
  assert.equal((await post('/login',first)).status,401);
  assert.equal((await query(keep,'summarize_table')).status,200);
  const fresh=await login(next);
  await checkRows(fresh);
  console.log('PASS restart invalidates sessions, live credential replacement revokes only the selected reader');

  await writeProfile('{');
  assert.equal((await get('/ready')).status,503);
  assert.equal(await readFile(file,'utf8'),'{');
  assert.equal((await post('/login',next)).status,401);
  const health=()=>docker(['inspect','--format','{{.State.Health.Status}}',container]);
  await waitFor(()=>health()==='unhealthy','Docker to detect invalid config',55000);
  await writeProfile({...profile,connections:[{...connections[0],id:'changed'}],webGrants:[]});
  assert.equal((await get('/ready')).status,503);
  const restored={...profile,webGrants:[update,stats]};
  await writeProfile(restored);
  await waitFor(()=>health()==='healthy','recovered health');
  assert.equal((await query(fresh)).status,401);
  await checkRows(await login(next));
  console.log('PASS health changes to unhealthy on invalid config, requires original connection policy, then recovers without reviving sessions');
  if(previous){
    down();
    await startPrevious();
    const fallback=await login(next);
    await checkRows(fallback);
    assert.equal((await post('/login',first)).status,401);
    stopPrevious();
    up();
    assert.equal((await query(fallback)).status,401);
    await checkRows(await login(next));
    console.log('PASS rollback and re-upgrade retain the mount, never resurrecting revoked tokens or sessions');
  }else console.log('SKIP previous-image upgrade and rollback (pass --previous-image with a distinct local build)');
  await writeProfile({...profile,webGrants:[]});
  assert.equal((await get('/ready')).status,204);
  assert.equal((await post('/login',next)).status,401);
  assert.equal(sha(await readFile(sqlite)),before);
  assert.equal(sha(await readFile(driver)),sha256);
  const logs=compose(['logs','--no-color',service]);
  for(const sensitive of [first,next,limited,initial,keep,fresh,hidden])assert.ok(!logs.includes(sensitive));
  console.log('PASS zero grants, unchanged database and driver, no test credentials or hidden columns in service logs');
}finally{
  try{
    stopPrevious();
    down();
    if(built && docker(['image','ls','-q',image]))docker(['image','rm',image]);
  }finally{
    if(!started&&!baseline)await rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:250});
  }
}
