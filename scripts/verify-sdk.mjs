// Test the distributable as an external author would, outside the repository.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, cpSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(),'connbase-author-'));
const sdk = join(tmp,'sdk');
const cli = (...args) => execFileSync(process.execPath,[join(sdk,'cli.cjs'),...args],{
  encoding:'utf8',cwd:tmp,timeout:12000,windowsHide:true,stdio:'pipe',
});
try {
  cpSync(resolve('dist-sdk'),sdk,{recursive:true});
  for(const doc of ['README.md','MANIFEST.md','PLUGIN_API_1_3.md','独立插件开发.md','MCP客户端.md']){
    const text=readFileSync(join(sdk,doc),'utf8');
    for(const [,link] of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)){
      if(/^https:\/\//.test(link))continue;
      assert.ok(existsSync(join(sdk,link)),doc+' has a broken offline link: '+link);
    }
  }
  console.log('PASS standalone SDK documentation links');
  // Compile and run as an external driver author. No repository aliases, node_modules or sources.
  writeFileSync(join(tmp,'driver.ts'),`
    import type {ConnectorManifest} from './sdk';
    import {assertReadOnlySql, type DriverModule, type SqlAdapter} from './sdk/driver';
    import {BINLOG_READER, type BinlogReader} from './sdk/binlog';
    declare const driver: DriverModule;
    declare const adapter: SqlAdapter;
    const storage: import('./sdk/driver').FilesystemProvider = {
      async list({connectionId,providerId,uri,limit,cursor},signal){
        signal.throwIfAborted();
        return {entries:[{kind:'file',name:'notes',uri:uri+'notes'}]};
      },
      async read({maxBytes},signal){return {dataBase64:'',truncated:false};},
      async write({uri,etag,create,overwrite,dataBase64}){return {success:true};},
      async download({offset,maxBytes,etag},signal):Promise<import('./sdk/driver').FileRange>{
        return {offset,size:0,etag:'version',bytes:new Uint8Array(0)};
      },
      async upload(input:import('./sdk/driver').FileUpload):Promise<import('./sdk/driver').FileUploadReply>{
        if(input.phase==='begin')return {nextOffset:0};
        if(input.phase==='chunk')return {nextOffset:input.offset+input.bytes.byteLength};
        return input.phase==='abort'?{aborted:true}:{success:true};
      },
    };
    const manual:import('./sdk/driver').StandaloneDriver={
      createFilesystem({providerId},lifetime){
        lifetime.throwIfAborted();
        return storage;
      },
    };
    const service: import('./sdk').FilesystemDeclaration = {
      scope:'connection',id:'team.files',rootUri:'demo://team/',label:'Team',capabilities:['read','write','download','upload']
    };
    // @ts-expect-error Overwriting by upload requires a version.
    storage.upload!({providerId:service.id,connectionId:'a',uri:'demo://team/notes',transferId:'t',phase:'begin',size:1,create:false,overwrite:true},new AbortController().signal);
    // @ts-expect-error Mutations must specify an overwrite policy.
    storage.write!({providerId:service.id,connectionId:'a',uri:'demo://team/notes',create:true,dataBase64:''},new AbortController().signal);
    declare const reader: BinlogReader;
    const routines:NonNullable<NonNullable<SqlAdapter['capabilities']>['sql.routines']>=async (req,signal)=>{
      signal.throwIfAborted();
      if(req.action==='resolveRoutine')return {kind:'routines',items:[req.routine],hasMore:false};
      return {kind:'routines',items:[{database:req.database,name:'run',type:'procedure'}],hasMore:false};
    };
    // @ts-expect-error Routine identities cannot be table targets.
    const wrongRoutine:import('./sdk').SqlRoutine={database:'demo',name:'info',type:'table'};
    const connect:SqlAdapter['connect']=async (signal,host)=>{
      if(!host || signal?.aborted)throw Error();
      const answer:string=await host.requestInput({kind:'secret',prompt:'Verification code',timeoutMs:60000});
      await host.requestInput({kind:'choice',prompt:'Account',choices:[{label:'Analyst',value:'analyst'}]});
      await host.requestInput({kind:'confirm',prompt:'Continue?'});
      // @ts-expect-error Selecting an account requires explicit options.
      await host.requestInput({kind:'choice',prompt:'Missing choices'});
      // @ts-expect-error Drivers cannot supply a saved value to the verification dialog.
      await host.requestInput({kind:'secret',prompt:'Code',default:answer});
    };
    const kind: ConnectorManifest['extension']['runtime']['profile']['kind'] = adapter.kind;
    const providers: NonNullable<SqlAdapter['capabilities']> = {[BINLOG_READER]: reader};
    const factory: DriverModule['createAdapter'] = driver.createAdapter;
    const actions: ConnectorManifest['extension']['runtime']['profile']['actions'] = [
      {id:'refresh',label:'Refresh',writes:['tenant'],requiresValidForm:false,timeoutMs:5000},
      // @ts-expect-error A form action must declare allowed output fields.
      {id:'other',label:'Other'},
    ];
    const refresh:NonNullable<DriverModule['runFormAction']>=async ({id,config,host,port,tunneled,mode},signal)=>{
      if(signal.aborted || id!=='refresh')return {success:false};
      return {success:true,fieldValues:{tenant:'sample'}};
    };
    const fields: ConnectorManifest['extension']['runtime']['profile']['fields'] = [
      {key:'tenant',label:'Tenant',type:'text',required:true},
      {key:'token',label:'Token',type:'password'},
      {key:'cert',label:'Certificate',type:'file',accept:['.crt','.pem']},
      // @ts-expect-error Local paths must be chosen by the user.
      {key:'file',label:'Identity',type:'file',default:'/tmp/identity'},
      // @ts-expect-error Credentials never have defaults.
      {key:'other',label:'Secret',type:'password',default:'example'},
    ];
    declare const config: Parameters<typeof factory>[0];
    const token:string|undefined = config.driverSecrets?.token;
    const cert:string|undefined = config.driverSecrets?.cert;
    // @ts-expect-error Stored credential handles belong to the host.
    const flags = config.savedSecrets;
    assertReadOnlySql('SELECT 1');
  `);
  writeFileSync(join(tmp,'tsconfig.json'),JSON.stringify({
    compilerOptions:{module:'Node16',target:'ES2022',strict:true,noEmit:true,types:[]},
    files:['driver.ts'],
  }));
  execFileSync(process.execPath,[resolve('node_modules/typescript/bin/tsc'),'--project',tmp],
    {cwd:tmp,windowsHide:true,stdio:'inherit'});
  execFileSync(process.execPath,['-e',`
    const assert=require('node:assert/strict');
    const {assertReadOnlySql,buildTlsOptions}=require('./sdk/driver');
    assertReadOnlySql('SELECT 1');
    assert.throws(()=>assertReadOnlySql('DELETE FROM tasks'));
    assert.deepEqual(buildTlsOptions({enabled:true,rejectUnauthorized:true}),{rejectUnauthorized:true});
    assert.equal(require('./sdk/binlog').BINLOG_READER,'mysql.binlog.read');
  `],{cwd:tmp,windowsHide:true,stdio:'inherit'});
  assert.ok(existsSync(join(sdk,'独立插件开发.md')));
  assert.equal(readdirSync(sdk,{recursive:true}).some(name=>/node_modules|\.pem$|\.key$|\.cbp$/i.test(name)),false);
  console.log('PASS external driver and Binlog capability declarations + runtime helpers');
  cli('init','manual','--file-library');
  const library=join(tmp,'manual');
  assert.deepEqual(readdirSync(library).sort(),['driver.cjs','manifest.json']);
  execFileSync(process.execPath,['-e',`
    const assert=require('node:assert/strict');
    const driver=require('./driver.cjs');
    assert.equal(driver.createAdapter,undefined);
    (async()=>{
      const life=new AbortController(),request=new AbortController();
      const identity={providerId:'manual'};
      const service=driver.createFilesystem(identity,life.signal);
      const root={...identity,uri:'manual://guide/',limit:100};
      const {entries}=await service.list(root,request.signal);
      const content=await service.read({...identity,uri:entries[0].uri,maxBytes:512},request.signal);
      assert.ok(Buffer.from(content.dataBase64,'base64').toString().includes('入门手册'));
      await assert.rejects(service.list({...root,connectionId:'a'},request.signal));
      life.abort();
      await assert.rejects(service.list(root,request.signal));
    })();
  `],{cwd:library,timeout:10000,windowsHide:true,stdio:'inherit'});
  console.log('PASS standalone file-library template, no saved connection, grant expiry');
  cli('init','filebox','--filesystem');
  const filebox=join(tmp,'filebox');
  assert.deepEqual(readdirSync(filebox).sort(),['demo.cjs','driver.cjs','manifest.json']);
  execFileSync(process.execPath,['-e',`
    const assert=require('node:assert/strict');
    const server=require('./demo.cjs').createDemo();
    server.listen(0,'127.0.0.1',async()=>{
      try{
        const adapter=require('./driver.cjs').createAdapter({},'127.0.0.1',server.address().port,false);
        await adapter.connect(new AbortController().signal);
        const file=adapter.filesystems.work;
        const id={providerId:'work',connectionId:'local'};
        const page=await file.list({...id,uri:'box://work/',limit:10});
        assert.ok(page.nextCursor);
        const target={...id,uri:page.entries[1].uri};
        const content=await file.read({...target,maxBytes:4});
        assert.equal(content.truncated,true);
        const put={...target,create:false,overwrite:true,etag:content.etag,dataBase64:'YQ=='};
        assert.equal((await file.write(put)).success,true);
        assert.equal((await file.write(put)).success,false);
        assert.equal(adapter.filesystems.reference.write,undefined);
        assert.equal(adapter.filesystems.reference.upload,undefined);
        const uri='box://work/test.bin',block=256*1024;
        const upload={...id,uri,transferId:require('node:crypto').randomUUID()};
        const bytes=Buffer.alloc(block,0xab);
        const send=fields=>file.upload({...upload,...fields});
        assert.deepEqual(await send({phase:'begin',size:block+1,create:true,overwrite:false}),{nextOffset:0});
        assert.equal((await send({phase:'chunk',offset:1,bytes})).success,false);
        assert.deepEqual(await send({phase:'chunk',offset:0,bytes}),{nextOffset:block});
        assert.equal((await file.read({...id,uri,maxBytes:1})).success,false);
        assert.deepEqual(await send({phase:'chunk',offset:block,bytes:Uint8Array.of(42)}),{nextOffset:block+1});
        assert.equal((await send({phase:'commit'})).success,true);
        const first=await file.download({...id,uri,offset:0,maxBytes:block});
        assert.equal(first.size,block+1);
        assert.ok(bytes.equals(first.bytes));
        const next={...id,uri,offset:block,maxBytes:block,etag:first.etag};
        await assert.rejects(file.download({...next,etag:'wrong'}));
        assert.deepEqual(Array.from((await file.download(next)).bytes),[42]);
        assert.deepEqual(await send({phase:'abort'}),{aborted:true});
        assert.deepEqual(Array.from((await file.download(next)).bytes),[42]);
        await adapter.disconnect();
      }finally{server.close();}
    });
  `],{cwd:filebox,timeout:15000,windowsHide:true});
  console.log('PASS generated filesystem connector and loopback example, pagination, conflict, staged upload and versioned download');
  {
    const signed=join(tmp,'signed');
    cli('init','signed');
    const authorKey=join(tmp,'author.pem');
    const {keyId}=JSON.parse(cli('publisher-key',authorKey));
    const publisher={keyId,githubUrl:'https://github.com/example/sample',giteeUrl:'https://gitee.com/example/sample'};
    const settings=join(signed,'manifest.json');
    const manifestWithSigner={...JSON.parse(readFileSync(settings,'utf8')),id:'sample.signed',author:'Demo',publisher};
    writeFileSync(settings,JSON.stringify(manifestWithSigner));
    const keyed=(pem,...args)=>execFileSync(process.execPath,[join(sdk,'cli.cjs'),...args],{
      encoding:'utf8',cwd:tmp,timeout:12000,windowsHide:true,stdio:'pipe',
      env:{...process.env,CONNBASE_PUBLISHER_KEY:pem},
    });
    assert.throws(()=>keyed('','pack','signed','missing.cbp'),/CONNBASE_PUBLISHER_KEY/);
    cli('publisher-key','other.pem');
    assert.throws(()=>keyed('other.pem','pack','signed','wrong.cbp'),/不匹配/);
    cli('publisher-key','signed/local.pem');
    assert.throws(()=>keyed('signed/local.pem','pack','signed','inside.cbp'),/目录外/);
    const packed=JSON.parse(keyed(authorKey,'pack','signed','signed.cbp'));
    assert.deepEqual(packed.publisher,publisher);
    assert.deepEqual(JSON.parse(cli('check','signed.cbp')),packed);
    assert.equal(readFileSync(join(tmp,'signed.cbp')).includes('PRIVATE KEY'),false);
    assert.deepEqual(readdirSync(tmp).filter(f=>/^(?:missing|wrong|inside)\.cbp$/.test(f)),[]);
    console.log('PASS standalone publisher-key, fingerprint pinning, signed CBP, no missing or in-source key');
  }
  cli('init','author');
  cli('check','author');
  writeFileSync(join(tmp,'author','index.mjs'),"export function run({text}) { return {type:'text', text:[...text].reverse().join('')} }");
  cli('pack','author','test.cbp');
  assert.equal(JSON.parse(cli('check','test.cbp')).minAppVersion,'2.0.0-beta.4');
  const manifest=join(tmp,'author','manifest.json');
  const base=JSON.parse(readFileSync(manifest,'utf8'));
  for (const patch of [{schemaVersion:'1.2'}, {minAppVersion:undefined}, {minAppVersion:'2.0.0-beta.04'}]) {
    writeFileSync(manifest, JSON.stringify({...base,...patch}));
    assert.throws(()=>cli('check','author'),/1\.3|minAppVersion/);
  }
  writeFileSync(manifest, JSON.stringify({...base,minAppVersion:'999.0.0'}));
  cli('pack','author','future.cbp');
  assert.equal(JSON.parse(cli('check','future.cbp')).minAppVersion,'999.0.0');
  assert.throws(()=>cli('run','future.cbp'),/升级客户端.*999\.0\.0/);
  writeFileSync(join(tmp,'params.json'),JSON.stringify({text:'连接✨'}));
  assert.deepEqual(JSON.parse(cli('run','test.cbp','params.json')),{type:'text',text:'✨接连'});
  cli('init','sampling','--query-data');
  cli('pack','sampling','sampling.cbp');
  const invokeQuery = fields => {
    const text=JSON.stringify({kind:'queryData',columns:['c1'],...fields});
    writeFileSync(join(tmp,'alias.json'),JSON.stringify({text}));
    return JSON.parse(cli('run','sampling.cbp','alias.json'));
  };
  assert.deepEqual(invokeQuery({phase:'plan',maxRows:3}),{type:'json',value:{
    queryData:'SELECT c1 FROM current_table WHERE c1 IS NOT NULL ORDER BY c1 DESC LIMIT 3',
  }});
  assert.deepEqual(invokeQuery({phase:'result',rows:[[47],[11]]}),
    {type:'table',columns:['抽样原值'],rows:[[47],[11]]});
  console.log('PASS queryData template plan, alias and isolated result handling');
  cli('init','connected','--bound-tool');
  cli('pack','connected','connected.cbp');
  const bound=JSON.parse(cli('check','connected.cbp'));
  assert.deepEqual(bound.permissions,['connections:bind','schema:read']);
  assert.deepEqual(bound.bindings[0].targets,bound.targets);
  writeFileSync(join(tmp,'connection.json'),JSON.stringify({text:JSON.stringify({
    kind:'connections',text:'',connections:[{role:'source',driver:'sqlite',readOnly:true,
      capabilities:['sql.schema-session'],columns:[{name:'price',type:'integer',nullable:true,primaryKey:false}]}],
  })}));
  assert.deepEqual(JSON.parse(cli('run','connected.cbp','connection.json')).rows,[['price','integer','否']]);
  console.log('PASS bound tool template, permissions, explicit offline fixture and packaged execution');
  cli('init','routine','--routine-info');
  cli('pack','routine','routine.cbp');
  const routine=JSON.parse(cli('check','routine.cbp'));
  assert.deepEqual(routine.permissions,['connections:bind','schema:read']);
  assert.equal(routine.bindings[0].access,'routine');
  writeFileSync(join(tmp,'routine-input.json'),JSON.stringify({text:JSON.stringify({
    kind:'connections',text:'',connections:[{role:'routine',driver:'postgresql',readOnly:true,
      capabilities:['sql.catalog-search','sql.routines'],
      routine:{database:'app',schema:'app',name:'tax',type:'function',signature:'(integer)'}}],
  })}));
  assert.deepEqual(JSON.parse(cli('run','routine.cbp','routine-input.json')).rows,
    [['app','app','—','函数','tax','(integer)']]);
  console.log('PASS routine metadata example and explicit overloaded function identity');
  cli('init','surface','--workbench');
  cli('pack','surface','surface.cbp');
  const surface=JSON.parse(cli('check','surface.cbp'));
  assert.deepEqual(surface.views,[
    {id:'characters',slot:'workbench',label:'字符统计'},
    {id:'lines',slot:'workbench',label:'文本行数'},
    {id:'columns',slot:'result',label:'列值统计'},
    {id:'size',slot:'result',label:'快照大小'},
    {id:'report',slot:'task',label:'统计报告',source:'example.cell-stats',output:'text'},
  ]);
  assert.deepEqual(surface.permissions,[]);
  writeFileSync(join(tmp,'sample-text.json'),JSON.stringify({text:'Hello世界',view:{id:'characters',slot:'workbench'}}));
  assert.equal(JSON.parse(cli('run','surface.cbp','sample-text.json')).text,'字符数 7');
  writeFileSync(join(tmp,'sample-text.json'),JSON.stringify({text:'a\nb',view:{id:'lines',slot:'workbench'}}));
  assert.equal(JSON.parse(cli('run','surface.cbp','sample-text.json')).text,'文本行数 2');
  const text=JSON.stringify({kind:'rows',columns:['c1','c2'],rows:[['***',null],['***',11]]});
  writeFileSync(join(tmp,'snapshot.json'),JSON.stringify({text,view:{id:'columns',slot:'result'}}));
  assert.deepEqual(JSON.parse(cli('run','surface.cbp','snapshot.json')).rows,[['c1',2,0,2],['c2',2,1,0]]);
  writeFileSync(join(tmp,'snapshot.json'),JSON.stringify({text,view:{id:'size',slot:'result'}}));
  assert.equal(JSON.parse(cli('run','surface.cbp','snapshot.json')).text,'2 行，2 列');
  for(const view of [{id:'size',slot:'workbench'},{id:'missing',slot:'result'},{id:'size',slot:'result',label:'extra'}]){
    writeFileSync(join(tmp,'snapshot.json'),JSON.stringify({text,view}));
    assert.throws(()=>cli('run','surface.cbp','snapshot.json'),/视图/);
  }
  const task={kind:'task',source:'example.cell-stats',result:{type:'text',text:'字符数 7'}};
  const taskView={id:'report',slot:'task'};
  writeFileSync(join(tmp,'task.json'),JSON.stringify({text:JSON.stringify(task),view:taskView}));
  assert.deepEqual(JSON.parse(cli('run','surface.cbp','task.json')).rows,[['字符数',7]]);
  writeFileSync(join(tmp,'task.json'),JSON.stringify({text:JSON.stringify({...task,source:'wrong'}),view:taskView}));
  assert.throws(()=>cli('run','surface.cbp','task.json'),/任务视图输入/);
  console.log('PASS two workbench and two row views, task output and source checks');
  cli('init','estimate','--estimated-plan');
  cli('pack','estimate','estimate.cbp');
  assert.deepEqual(JSON.parse(cli('check','estimate.cbp')).permissions,['connections:bind','plans:read']);
  function plan(input) {
    writeFileSync(join(tmp,'estimate.json'),JSON.stringify({text:JSON.stringify(input)}));
    return JSON.parse(cli('run','estimate.cbp','estimate.json'));
  }
  const sql='SELECT id FROM inventory';
  assert.deepEqual(plan({kind:'planRequest',role:'planner',driver:'sqlite',text:sql,
    limits:{maxTimeoutMs:15000,maxRows:128,maxSqlBytes:8192,maxPlanBytes:16384}}),
    {type:'json',value:{mode:'estimated',sql,timeoutMs:10000}});
  assert.deepEqual(plan({kind:'connections',text:sql,connections:[{role:'planner',plan:{
    mode:'estimated',format:'text',rawPlan:'Seq Scan on inventory',warnings:[],truncated:false}}]}),
    {type:'text',text:'Seq Scan on inventory'});
  console.log('PASS estimated plan template proposal and plan-only input');
  cli('init','reader','--binlog');
  writeFileSync(join(tmp,'rows.json'),JSON.stringify({text:'orders',events:[{
    table:'orders',database:'shop',operation:'INSERT',position:4,serverId:1,endPosition:24,eventType:'Write_rows',
  }]}));
  assert.deepEqual(JSON.parse(cli('run','reader','rows.json')).rows,[['shop.orders',1,0,0]]);
  cli('pack','reader','event.cbp');
  const reader=JSON.parse(cli('check','event.cbp'));
  assert.deepEqual(reader.targets,['mysql']);
  assert.deepEqual(reader.permissions,['binlog:read:mysql']);
  assert.ok(readFileSync(join(tmp,'event.cbp')).length>0);
  assert.ok(existsSync(join(sdk,'PLUGIN_API_1_3.md')));
  assert.ok(existsSync(join(sdk,'MANIFEST.md')));
  assert.equal(JSON.parse(readFileSync(join(sdk,'package.json'),'utf8')).version,'1.3.0');
  assert.equal(readdirSync(sdk,{recursive:true}).some(name=>/\.(exe|cmd|bat|com|dll|so|dylib)$/i.test(name)),false);
  const fixtures = {
    wasm: ['uppercase',['index.wasm','uppercase.wat']],
    panel: ['word-panel',['index.mjs','panel.html']],
    'panel-state':['panel-state',['index.mjs','panel.html']],
    observe:['observe',['index.mjs','panel.html']],
    clipboard:['clipboard',['index.mjs','panel.html']],
    files:['files',['index.mjs','panel.html']],
    network:['network',['index.mjs','panel.html']],
    browser:['browser',['index.mjs','panel.html']],
    workspace:['workspace',['index.mjs','panel.html']],
    'panel-resources':['panel-resources',['index.mjs','panel.html','assets']],
    'connection-draft':['connection-draft',['index.mjs','panel.html']],
    'panel-ai':['panel-ai',['index.mjs','panel.html']],
    actions:['actions',['index.mjs']],
    'bound-actions':['bound-actions',['index.mjs']],
    protocol: ['protocol',['index.mjs']],
    pipeline: ['pipeline',[]],
    stdio: ['stdio',['main.go']],
  };
  for (const [runtime,[folder,files]] of Object.entries(fixtures)) {
    cli('init',folder,'--'+runtime);
    assert.deepEqual(readdirSync(join(tmp,folder)).sort(),['manifest.json',...files].sort());
    if (runtime==='protocol') {
      const file=join(tmp,folder,'manifest.json');
      const spec=JSON.parse(readFileSync(file,'utf8'));
      spec.extension.runtime.deviceModels=['ESP32','ESP32'];
      writeFileSync(file,JSON.stringify(spec));
      assert.throws(()=>cli('check',folder),/deviceModels/);
      spec.extension.runtime.deviceModels=['ESP32','ESP32-S3'];
      writeFileSync(file,JSON.stringify(spec));
    }
    const dir = JSON.parse(cli('check',folder));
    if(runtime==='connection-draft')assert.deepEqual(dir.services,['connections:edit']);
    if(runtime==='panel-ai')assert.deepEqual(dir.services,['workspace:tabs','ai:conversation']);
    if(runtime==='bound-actions'){
      assert.deepEqual(dir.boundActions.map(a=>[a.id,a.roles]),[['summary',['source']],['above',['source']]]);
      assert.equal(dir.toolActions,undefined);
      const input={kind:'connections',connections:[{role:'source',rows:[[4],[null],[6]]}]};
      const run=(action,args)=>{
        writeFileSync(join(tmp,'fixture.json'),JSON.stringify({text:JSON.stringify({...input,action,arguments:args})}));
        return JSON.parse(cli('run',folder,'fixture.json')).value;
      };
      assert.deepEqual(run('summary',{}),{count:2,sum:10});
      assert.deepEqual(run('above',{threshold:4}),{count:1});
      writeFileSync(join(tmp,'fixture.json'),JSON.stringify({action:'summary',arguments:{}}));
      assert.throws(()=>cli('run',folder,'fixture.json'),/桌面授权/);
    }
    if(runtime==='actions'){
      assert.deepEqual(dir.toolActions.map(a=>a.id),['summary','exceed']);
      const run=(action,args,extra={})=>{
        writeFileSync(join(tmp,'call.json'),JSON.stringify({action,arguments:args,...extra}));
        return JSON.parse(cli('run',folder,'call.json'));
      };
      assert.deepEqual(run('summary',{samples:[10,20],unit:'s'}).value,{count:2,average:15,max:20,unit:'s'});
      assert.deepEqual(run('exceed',{samples:[2,3,5],rule:{threshold:3,operator:'gte'}}).value,[3,5]);
      assert.throws(()=>run('exceed',{samples:[2,3],rule:{threshold:3}}),/动作参数/);
      assert.throws(()=>run('summary',{samples:[10,20],unit:'days'}),/动作参数/);
      assert.throws(()=>run('hidden',{}),/action/);
      assert.throws(()=>run('summary',{}, {text:''}),/action/);
    }
    if(runtime==='panel-resources'){
      assert.deepEqual(dir.locales,['zh-CN','en']);
      assert.deepEqual(dir.services,['panel:fullscreen']);
      const path=join(tmp,folder,'manifest.json');
      const original=readFileSync(path,'utf8');
      const spec=JSON.parse(original);
      for(const bad of ['../index.mjs','assets/../index.mjs','assets/Missing.js','assets/chart.svg','assets/chart.css/child.js']){
        spec.assets[0]=bad;
        writeFileSync(path,JSON.stringify(spec));
        assert.throws(()=>cli('check',folder));
      }
      writeFileSync(path,original);
      assert.equal(dir.assets.length,5);
    }
    if(runtime==='workspace'){
      assert.deepEqual(dir.services,['workspace:tabs','workspace:floating','workspace:files']);
      assert.deepEqual(dir.permissions,['ui:panel',...dir.services]);
      const path=join(tmp,folder,'manifest.json');
      const original=readFileSync(path,'utf8');
      const spec=JSON.parse(original);
      for(const bad of ['workspace:*','workspace:windows','workspace:tab']){
        spec.extension.runtime.services[0]=spec.permissions[1]=bad;
        writeFileSync(path,JSON.stringify(spec));
        assert.throws(()=>cli('check',folder));
      }
      writeFileSync(path,original);
    }
    if(runtime==='browser'){
      assert.deepEqual(dir.services,['browser:https://github.com','browser:https://gitee.com']);
      assert.deepEqual(dir.permissions,['ui:panel',...dir.services]);
      const path=join(tmp,folder,'manifest.json');
      const original=readFileSync(path,'utf8');
      const spec=JSON.parse(original);
      for(const bad of ['browser:javascript:1','browser:http://localhost:80','browser:https://*.example.org','browser:https://example.org/']){
        spec.extension.runtime.services=[bad];
        spec.permissions=['ui:panel',bad];
        writeFileSync(path,JSON.stringify(spec));
        assert.throws(()=>cli('check',folder),/面板服务/);
      }
      spec.extension.runtime.services=dir.services;
      spec.permissions=['ui:panel','network:https://github.com','browser:https://gitee.com'];
      writeFileSync(path,JSON.stringify(spec));
      assert.throws(()=>cli('check',folder),/权限清单/);
      writeFileSync(path,original);
    }
    if(runtime==='network'){
      assert.deepEqual(dir.services,['network:https://api.github.com']);
      assert.deepEqual(dir.permissions,['ui:panel',...dir.services]);
      const path=join(tmp,folder,'manifest.json');
      const original=readFileSync(path,'utf8');
      const spec=JSON.parse(original);
      for(const bad of ['network:https://*.example.org','network:https://site.example.org/','network:http://site.example.org']){
        spec.extension.runtime.services=[bad];
        spec.permissions=['ui:panel',bad];
        writeFileSync(path,JSON.stringify(spec));
        assert.throws(()=>cli('check',folder),/面板服务/);
      }
      spec.extension.runtime.services=['network:https://other.example.org'];
      spec.permissions=dir.permissions;
      writeFileSync(path,JSON.stringify(spec));
      assert.throws(()=>cli('check',folder),/权限清单/);
      writeFileSync(path,original);
    }
    if(runtime==='files'){
      assert.deepEqual(dir.services,['files:read','files:write']);
      assert.deepEqual(dir.permissions,['ui:panel',...dir.services]);
    }
    if(runtime==='clipboard'){
      assert.deepEqual(dir.services,['clipboard:read','clipboard:write']);
      assert.deepEqual(dir.permissions,['ui:panel',...dir.services]);
    }
    if(runtime==='observe'){
      assert.deepEqual(dir.services,['events:connections','events:queries','events:transfers','events:ai','events:plugins']);
      assert.deepEqual(dir.permissions,['ui:panel',...dir.services]);
    }
    if(runtime==='panel-state'){
      assert.deepEqual(dir.services,['storage:local']);
      assert.deepEqual(dir.permissions,['ui:panel','storage:local']);
    }
    if (runtime==='protocol') assert.deepEqual(dir.deviceModels,['ESP32','ESP32-S3']);
    const cbp = folder+'.cbp';
    cli('pack',folder,cbp);
    assert.deepEqual(JSON.parse(cli('check',cbp)),dir);
    assert.throws(()=>cli('pack',folder,cbp));
    if (runtime==='pipeline' || runtime==='stdio') {
      assert.throws(()=>cli('run',cbp),/桌面/);
      if (runtime==='stdio') assert.equal(readFileSync(join(tmp,cbp)).includes('main.go'),false);
    }
  }
  writeFileSync(join(tmp,'params.json'),JSON.stringify({text:'abc XYZ 一'}));
  assert.deepEqual(JSON.parse(cli('run','uppercase.cbp','params.json')),{type:'text',text:'ABC XYZ 一'});
  const wasmManifest=join(tmp,'uppercase','manifest.json');
  const wasmSpec=JSON.parse(readFileSync(wasmManifest,'utf8'));
  wasmSpec.extension.runtime.views=[{id:'tab',slot:'workbench',label:'转换'}];
  writeFileSync(wasmManifest,JSON.stringify(wasmSpec));
  cli('pack','uppercase','view-wasm.cbp');
  writeFileSync(join(tmp,'wasm-view.json'),JSON.stringify({text:'hello',view:{id:'tab',slot:'workbench'}}));
  const packed=JSON.parse(cli('run','view-wasm.cbp','wasm-view.json')).text;
  assert.deepEqual(JSON.parse(packed),{TEXT:'HELLO',VIEW:{ID:'TAB',SLOT:'WORKBENCH'}});
  console.log('PASS Wasm view envelope');
  wasmSpec.extension.runtime.actions=[{id:'name',label:'转换名称',description:'大写名称',channels:['ai','cli'],
    inputSchema:{type:'object',additionalProperties:false,properties:{name:{type:'string'}},required:['name']}}];
  writeFileSync(wasmManifest,JSON.stringify(wasmSpec));
  cli('pack','uppercase','action-wasm.cbp');
  writeFileSync(join(tmp,'action.json'),JSON.stringify({action:'name',arguments:{name:'sample'}}));
  const envelope=JSON.parse(cli('run','action-wasm.cbp','action.json')).text;
  assert.deepEqual(JSON.parse(envelope),{TEXT:'',ACTION:'NAME',ARGUMENTS:{NAME:'SAMPLE'}});
  console.log('PASS structured QuickJS and Wasm actions, nested input checks, independent from connector actions');
  assert.deepEqual(JSON.parse(cli('run','word-panel','params.json')).value,{words:3,characters:9,lines:1});
  assert.throws(()=>cli('run','protocol','params.json'),/phase/);
  writeFileSync(join(tmp,'params.json'),JSON.stringify({phase:'encode',text:'hello'}));
  assert.deepEqual(JSON.parse(cli('run','protocol.cbp','params.json')).value,{
    hex:Buffer.from('*2\r\n$4\r\nPING\r\n$5\r\nhello\r\n').toString('hex'),length:11,
  });
  writeFileSync(join(tmp,'params.json'),JSON.stringify({phase:'decode',text:'24350d0a68656c6c6f0d0a'}));
  assert.deepEqual(JSON.parse(cli('run','protocol','params.json')),{type:'text',text:'hello'});
  writeFileSync(join(tmp,'params.json'),JSON.stringify({phase:'encode',text:'hello'}));
  for (const [invalid,message] of [
    [{type:'text',text:'hello'},/JSON 帧/],
    [{type:'json',value:{hex:'zzz',length:1}},/十六进制报文/],
    [{type:'json',value:{hex:'01',length:1,untilHex:'0a'}},/响应字节数或结束符/],
    [{type:'json',value:{hex:'01',length:32769}},/响应字节数或结束符/],
  ]) {
    writeFileSync(join(tmp,'protocol','index.mjs'),'export function run(){return '+JSON.stringify(invalid)+'}');
    assert.throws(()=>cli('run','protocol','params.json'),message);
  }
  writeFileSync(join(tmp,'pipeline','index.mjs'),'export function run(){}');
  assert.throws(()=>cli('check','pipeline'));
  writeFileSync(join(tmp,'uppercase','index.mjs'),'export function run(){}');
  assert.throws(()=>cli('check','uppercase'));
  console.log('PASS isolated SDK 1.3 init, check, pack, QuickJS, Binlog, Wasm, panel, protocol and desktop-only extensions');
} finally {rmSync(tmp,{recursive:true,force:true,maxRetries:5});}
