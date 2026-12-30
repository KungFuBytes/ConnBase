// Disposable MinIO service, self-signed test certificate and two clean workspaces. No cloud account.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {get} from 'node:https';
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
const minio=process.env.CONNBASE_TEST_MINIO,python=process.env.CONNBASE_TEST_BOTO;
assert.ok(minio&&python,'Set CONNBASE_TEST_MINIO and CONNBASE_TEST_BOTO (Python with boto3)');
const work=await mkdtemp(join(tmpdir(),'cb-s3-qa-'));
const evidence=resolve(process.env.CONNBASE_TEST_EVIDENCE||join(project,'release','qa','s3'));
const id=randomUUID().replaceAll('-','').slice(0,20),key=randomUUID(),phrase=randomUUID();
const bucket='cb-test',objectKey='备份 空间/工作台%+!.zip';
const errors=[];
let app,page,server,endpoint;
const safe=text=>[key,id,phrase,work].reduce((s,k)=>s.replaceAll(k,'[redacted]'),String(text));

// Independent S3 client verifies the wire format, creates the test bucket and simulates another writer.
function inspect(action){
  const script=`
import boto3,os,sys,json,io,zipfile
from botocore.config import Config
e=os.environ
s=boto3.client('s3',endpoint_url=e['S3_TEST_ENDPOINT'],region_name='us-east-1',
    aws_access_key_id=e['S3_TEST_ID'],aws_secret_access_key=e['S3_TEST_KEY'],verify=e['S3_TEST_CA'],
    config=Config(signature_version='s3v4',retries={'max_attempts':0},proxies={},s3={'addressing_style':'path'}))
b=e['S3_TEST_BUCKET']
k=e['S3_TEST_OBJECT']
action=sys.argv[1]
if action=='init':
    s.create_bucket(Bucket=b)
elif action=='empty':
    assert s.list_objects_v2(Bucket=b)['KeyCount']==0
elif action=='replace':
    s.put_object(Bucket=b,Key=k,Body=open('first.bin','rb').read())
elif action=='verify':
    result=s.get_object(Bucket=b,Key=k)
    data=result['Body'].read()
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        assert archive.namelist()==['workspace.cbsync']
        raw=archive.read('workspace.cbsync')
    for v in [e['S3_TEST_ID'],e['S3_TEST_KEY'],e['S3_TEST_PASSWORD'],'SELECT 37','SELECT 99','S3 report']:
        assert v.encode() not in raw
    envelope=json.loads(raw)
    assert envelope['format']=='ConnBase Sync' and envelope['version']==5
    if not os.path.exists('first.bin'):
        with open('first.bin','xb') as f: f.write(data)
    print(result['ETag'])
else:
    raise ValueError('unknown fixture operation')
`;
  try{
    return execFileSync(python,['-c',script,action],{
      cwd:work,windowsHide:true,timeout:22000,encoding:'utf8',stdio:'pipe',
      env:{...env,AWS_EC2_METADATA_DISABLED:'true',S3_TEST_ID:id,S3_TEST_KEY:key,S3_TEST_PASSWORD:phrase,
        S3_TEST_CA:env.NODE_EXTRA_CA_CERTS,S3_TEST_ENDPOINT:endpoint,S3_TEST_BUCKET:bucket,S3_TEST_OBJECT:objectKey}
    }).trim();
  }catch(e){throw Error('Independent S3 check failed ('+action+'): '+safe(e.stderr||'').slice(-250));}
}

// Exercise the production HTTP transport directly against a real stale ETag after another PUT.
async function conditionalWrites(staleTag){
  const {build}=await import('esbuild');
  const output=join(work,'check-s3.cjs');
  await build({platform:'node',format:'cjs',bundle:true,outfile:output,
    stdin:{resolveDir:project,contents:`
      import {makeS3Transport} from './src/main/sync/s3Transport';
      async function verify(){
        const client=makeS3Transport(),signal=new AbortController().signal;
        const {destination,stale}=JSON.parse(process.env.CB_TEST_TEMPORARY);
        const file=await client.read(destination,signal);
        if(!file?.etag||file.etag===stale)throw Error();
        for(const tag of [undefined,stale]){
          let refused=false;
          try{await client.write(destination,signal,file.raw,tag);}
          catch(e){refused=e.reason==='remote'&&e.message.includes('对象已变化');}
          if(!refused)throw Error();
        }
      }
      verify().catch(()=>{process.exitCode=1;});
    `}});
  const destination={kind:'s3',endpoint,region:'us-east-1',bucket,objectKey,forcePathStyle:true,
    accessKeyId:id,secret:key,profileId:'',sessionToken:''};
  execFileSync(process.execPath,[output],{cwd:work,windowsHide:true,timeout:30000,stdio:'pipe',
    env:{...env,CB_TEST_TEMPORARY:JSON.stringify({destination,stale:staleTag})}});
  console.log('PASS real service refused duplicate creation and a write signed with an outdated ETag');
}

async function serve(){
  const certs=join(work,'certs');
  await mkdir(certs);
  execFileSync(process.env.CONNBASE_TEST_OPENSSL||'openssl',[
    'req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','private.key','-out','public.crt'
  ],{cwd:certs,windowsHide:true,stdio:'pipe',timeout:15000});
  env.NODE_EXTRA_CA_CERTS=join(certs,'public.crt');
  const ca=await readFile(env.NODE_EXTRA_CA_CERTS);
  const socket=createServer();
  socket.listen(0,'127.0.0.1');
  await once(socket,'listening');
  const address='127.0.0.1:'+socket.address().port;
  await new Promise(done=>socket.close(done));
  endpoint='https://'+address;
  const clean=Object.fromEntries(Object.entries(env).filter(([k])=>!k.startsWith('MINIO_')&&!k.startsWith('AWS_')));
  server=spawn(minio,['server','--quiet','--address',address,'--certs-dir',certs,join(work,'data')],{
    cwd:work,windowsHide:true,stdio:'ignore',env:{...clean,MINIO_BROWSER:'off',MINIO_UPDATE:'off',
      MINIO_ROOT_USER:id,MINIO_ROOT_PASSWORD:key,MINIO_SITE_REGION:'us-east-1'}
  });
  await once(server,'spawn');
  for(let i=0;i<160;i++){
    if(server.exitCode!==null)throw Error('MinIO exited before becoming ready');
    const ok=await new Promise(resolve=>{
      const req=get(endpoint+'/minio/health/ready',{agent:false,ca,signal:AbortSignal.timeout(1500)},res=>{
        res.resume();resolve(res.statusCode===200);
      });
      req.on('error',()=>resolve(false));
    });
    if(ok){inspect('init');return;}
    await new Promise(done=>setTimeout(done,200));
  }
  throw Error('MinIO did not become ready');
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
  await app.evaluate(({BrowserWindow})=>{
    globalThis.fetch=async()=>{throw Error('Offline');};
    BrowserWindow.getAllWindows()[0].setSize(960,600);
  });
  page.setDefaultTimeout(10000);
  page.on('pageerror',e=>errors.push(e.name));
  await page.context().setOffline(true);
  await button('同步工作台').waitFor();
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


async function ready({send=true,saved=false}={}){
  await click('同步工作台');
  if(!send)await field('操作').selectOption('receive');
  await field('位置').selectOption('s3');
  if(saved){
    const list=await page.evaluate(()=>window.nexusApi.workspace.syncS3Profiles());
    assert.equal(list.length,1);
    assert.ok(safe(JSON.stringify(list))===JSON.stringify(list));
    await field('本机 S3 配置').selectOption(list[0].id);
    assert.equal(await field('Access Key ID').count(),0);
    assert.equal(await field('Secret Access Key').count(),0);
    assert.equal(await field('对象键').inputValue(),objectKey);
  }else{
    await field('S3 服务地址').fill(endpoint);
    await field('使用路径式寻址（MinIO 等自建服务）').check();
    await field('存储桶').fill(bucket);
    await field('对象键').fill(objectKey);
    await field('Access Key ID').fill(id);
    await field('Secret Access Key').fill(key);
  }
  await field('同步口令').fill(phrase);
  if(send){
    await field('再次输入同步口令').fill(phrase);
    await field('包含收藏的 SQL').check();
  }
}

async function shot(name){
  const node=dialog();
  const visible=await node.innerText();
  assert.ok(!visible.includes('SELECT 37')&&safe(visible)===visible);
  assert.ok(await node.evaluate(d=>d.scrollWidth<=d.clientWidth+1&&d.getBoundingClientRect().bottom<=innerHeight));
  await node.screenshot({path:join(evidence,name+'.png'),animations:'disabled',scale:'css'});
}
const wait=pat=>dialog().getByText(pat).first().waitFor();
const job=()=>page.evaluate(()=>window.nexusApi.workspace.syncStatus());
const closeDialog=async label=>{await click(label);await dialog().waitFor({state:'hidden'});};

try{
  await mkdir(evidence,{recursive:true});
  await serve();
  for(const name of ['a','b']){
    await mkdir(join(work,name));
    offlineProfile.createOfflineProfile(join(work,name));
  }
  await boot('a');
  await saveQuery('S3 report','SELECT 37');
  await ready();
  await field('签名区域').fill('region-2');
  assert.ok(!await field('Access Key ID').inputValue()&&!await field('Secret Access Key').inputValue());
  await field('签名区域').fill('us-east-1');
  await field('Access Key ID').fill(id);
  await field('Secret Access Key').fill(randomUUID());
  await click('测试并加密保存配置');
  await wait(/S3 拒绝访问/);
  assert.deepEqual(await page.evaluate(()=>window.nexusApi.workspace.syncS3Profiles()),[]);
  await field('Secret Access Key').fill(key);
  await click('测试存储桶');
  await wait(/尚未写入对象/);
  inspect('empty');
  await click('测试并加密保存配置');
  await wait(/密钥已加密保存在本机/);
  await shot('profile');
  await field('定时上传').selectOption('1');
  await click('预览上传');
  await button('上传并开启定时任务').waitFor();
  await wait(/备份 空间/);
  await shot('upload');
  inspect('empty');
  await closeDialog('上传并开启定时任务');
  const first=inspect('verify');
  const initial=await job();
  assert.equal(initial.kind,'s3');
  assert.ok(safe(JSON.stringify(initial))===JSON.stringify(initial));
  console.log('PASS real MinIO TLS, bad key rejected, HEAD test, explicit secret save, Chinese key and encrypted ZIP verified by boto3');
  await app.close();
  await boot('a');
  assert.equal((await job()).id,initial.id);
  await saveQuery('Second query','SELECT 99');
  await click('同步工作台');
  await click('立即检查');
  await wait(/已上传并核对/);
  const second=inspect('verify');
  assert.notEqual(second,first);
  await conditionalWrites(first);
  assert.equal(inspect('verify'),second);
  await closeDialog('取消');
  const transfer=send=>transferServices({app,page,work,send,phrase,logins:1,secrets:[id,key]});
  await transfer(true);
  await app.close();
  await boot('b');
  await transfer(false);
  assert.equal(await job(),null);
  assert.equal(inspect('verify'),second);
  assert.deepEqual((await state()).queries,[]);
  await app.close();
  await boot('b');
  await ready();
  await click('预览上传');
  await wait(/另一台设备/);
  await closeDialog('取消');
  await ready({saved:true,send:false});
  await click('测试存储桶');
  await wait(/尚未写入对象/);
  console.log('PASS S3 login imported without SQL or timer, saved key authenticated against MinIO after restart');
  await click('预览恢复');
  await button('确认恢复').waitFor();
  await shot('restore');
  await closeDialog('确认恢复');
  assert.deepEqual((await state()).queries,['SELECT 37','SELECT 99']);
  await ready({saved:true});
  await click('预览上传');
  await closeDialog('确认上传');
  const third=inspect('verify');
  assert.notEqual(third,second);
  console.log('PASS scheduled update after restart, another workspace blocked before restore, both queries recovered and conditional update verified');
  await ready();
  await click('预览上传');
  await button('确认上传').waitFor();
  inspect('replace');
  await click('确认上传');
  await wait(/远端内容已变化/);
  assert.equal(inspect('verify'),first);
  await closeDialog('取消');
  await app.close();
  await boot('a');
  await page.locator('button[title="切换深色主题"]').click();
  await click('同步工作台');
  await click('立即检查');
  await wait(/定时上传已暂停/);
  assert.equal((await job()).paused,'remote');
  await shot('paused');
  await closeDialog('取消');
  await ready({saved:true});
  await click('移除本机配置');
  await click('确认移除');
  await wait(/本机配置已移除/);
  assert.deepEqual(await page.evaluate(()=>window.nexusApi.workspace.syncS3Profiles()),[]);
  assert.equal(await job(),null);
  assert.equal(inspect('verify'),first);
  assert.deepEqual(errors,[]);
  console.log('PASS changed object blocked after preview, scheduled conflict paused, removing credentials kept the remote intact');
}catch(e){
  console.error(safe(e.stack||e).slice(0,730));
  if(page&&!page.isClosed())console.error(safe((await dialog().getByRole('alert').allTextContents()).join(' ')).slice(0,300));
  process.exitCode=1;
}finally{
  await app?.close().catch(()=>{});
  if(server?.pid && server.exitCode===null && server.signalCode===null){
    const stopped=once(server,'exit');
    server.kill();
    await stopped;
  }
  if(dirname(resolve(work))===resolve(tmpdir())&&basename(work).startsWith('cb-s3-qa-'))
    await rm(work,{recursive:true,force:true,maxRetries:8,retryDelay:300});
}
