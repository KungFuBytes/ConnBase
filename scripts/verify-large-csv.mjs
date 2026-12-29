// node scripts/verify-large-csv.mjs <signed sqlite.cbp> [--review|--group-review]
// Use only newly created fixtures. Each scenario has a fresh process and SQLite image.
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {createReadStream,createWriteStream,readFileSync} from 'node:fs';
import {mkdtemp,realpath,rm,rmdir,stat,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';
import {compileFunction} from 'node:vm';
import {buildSync} from 'esbuild';

const script=fileURLToPath(import.meta.url), root=resolve(dirname(script),'..');
const cases=['success','duplicate','cancel'];
const count=8500, batch=128, mib=1024**2;
let stage='参数检查';

function loadHost() {
  const contents=[
    "export {ConnectionRegistry} from './src/main/drivers/registry';",
    "export {CsvImports} from './src/main/io/csvImports';",
    "export {IoJobs} from './src/main/io/jobs';",
    "export {parsePublishManifest} from './src/main/tools/localTools';",
    "export {parseCbpBytes} from './src/main/tools/localToolPackage';",
  ].join('\n');
  const code=buildSync({absWorkingDir:root,stdin:{contents,resolveDir:root,loader:'ts'},
    format:'cjs',platform:'node',target:'node22',packages:'external',bundle:true,write:false,logLevel:'silent',
  }).outputFiles[0].text;
  const pkg={exports:{}};
  compileFunction(code,['module','exports','require','__dirname','__filename'])(
    pkg,pkg.exports,createRequire(import.meta.url),root,script);
  return pkg.exports;
}

const tenant=n=>1+Math.floor((n-1)/1000);
const sku=n=>1+(n-1)%1000;
function body(n) {
  const first='记录'+String(n).padStart(5,'0')+',"本地"\r\n';
  return first+'x'.repeat(4096-Buffer.byteLength(first));
}
function* csv() {
  yield '\uFEFFsource_id,body_text,scope_id,omit_me\r\n';
  for (let n=1;n<=count;n++) {
    yield sku(n)+',"'+body(n).replaceAll('"','""')+'",'+tenant(n)+',skip_'+n+'\r\n';
  }
}
async function digest(file) {
  const hash=createHash('sha256');
  for await(const block of createReadStream(file)) hash.update(block);
  return hash.digest('hex');
}

function seed(DatabaseSync,file,scenario) {
  const db=new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE imported (tenant INTEGER NOT NULL, sku INTEGER NOT NULL, memo TEXT NOT NULL, " +
      "marker TEXT DEFAULT 'db-default', PRIMARY KEY(tenant,sku))");
    const insert=db.prepare("INSERT INTO imported VALUES(?,?,'original','untouched')");
    insert.run(0,0);
    // Every source key is unique. Only the final row collides with the existing target.
    if(scenario==='duplicate') insert.run(tenant(count),sku(count));
  } finally {db.close();}
}

function verifyFile(DatabaseSync,file,scenario) {
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA quick_check(1)').get().quick_check,'ok');
    let checked=0;
    for(const row of db.prepare('SELECT tenant,sku,memo,marker FROM imported ORDER BY tenant,sku').iterate()) {
      if(!checked || scenario==='duplicate') {
        assert.equal(row.tenant,checked?tenant(count):0);
        assert.equal(row.sku,checked?sku(count):0);
        assert.equal(row.memo,'original');
        assert.equal(row.marker,'untouched');
      } else {
        assert.equal(row.tenant,tenant(checked));
        assert.equal(row.sku,sku(checked));
        assert.equal(row.memo,body(checked));
        assert.equal(row.marker,'db-default');
      }
      checked++;
    }
    assert.equal(checked,scenario==='success'?count+1:scenario==='duplicate'?2:1);
    return checked;
  } finally {db.close();}
}

function memory() {
  const {rss,heapUsed,external,arrayBuffers}=process.memoryUsage();
  return {rss,heapUsed,external,arrayBuffers};
}
async function sample(run) {
  const start=memory(), peak={...start};
  const tick=()=>{
    const current=memory();
    for(const key of Object.keys(current)) peak[key]=Math.max(peak[key],current[key]);
  };
  const interval=setInterval(tick,25);
  const clock=performance.now();
  try {
    const result=await run(tick);
    const ms=Math.round(performance.now()-clock);
    tick();
    return {result,metrics:{ms,startBytes:start,sampledPeakBytes:peak,endBytes:memory(),
      processMaxRssKiB:process.resourceUsage().maxRSS}};
  } finally {clearInterval(interval);}
}

async function scenarioTest(scenario,plugin) {
  stage='加载主进程和签名 SQLite 连接器';
  const {DatabaseSync}=await import('node:sqlite');
  const {ConnectionRegistry,CsvImports,IoJobs,parsePublishManifest,parseCbpBytes}=loadHost();
  const pack=parseCbpBytes(readFileSync(plugin));
  const item=parsePublishManifest(pack.manifest,pack.code,pack.panel,pack.archiveHash);
  assert.equal(item.id,'drivers.sqlite');
  assert.equal(item.connector.driver,'sqlite');
  assert.ok(item.connector.profile.capabilities.includes('sql.verified-append'));
  const registry=new ConnectionRegistry(), jobs=new IoJobs();
  registry.plugins.attach({list:()=>[item],driverSource:t=>{assert.equal(t.id,item.id);return pack.code;}});
  const connectionId=randomUUID();
  const dir=await mkdtemp(join(tmpdir(),'connbase-csv-test-'));
  const file=join(dir,'fixture.csv'), targetFile=join(dir,'target.sqlite');
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false});
  const target={connectionId,database:'main',tableOrCollection:'imported',dbType:'sqlite',format:'csv'};
  const progress={};
  let approvals=0, stopped=false;
  try {
    stage='准备临时 CSV 与复合主键表';
    await pipeline(csv(),createWriteStream(file,{flags:'wx'}));
    const csvBytes=(await stat(file)).size;
    assert.ok(csvBytes>32*mib);
    const sourceHash=await digest(file);
    seed(DatabaseSync,targetFile,scenario);
    const initial=await digest(targetFile);
    const state=await registry.connect({
      id:connectionId,type:'sqlite',connectorSource:'local',connectorId:item.id,env:'local',name:'isolated',filePath:targetFile,
      host:'localhost',port:0,createdAt:'',updatedAt:'',readOnly:false,deferCatalog:true,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true},
    });
    assert.equal(state.status,'connected');
    const imports=new CsvImports(registry,async()=>[file],async (table,total)=>{
      assert.equal(table.connectionId,connectionId);
      assert.equal(table.database,'main');
      assert.equal(table.table,'imported');
      assert.equal(total,count);
      approvals++;
    });
    const run=action=>sample(tick=>{
      const requestId=randomUUID();
      owner.send=(channel,event)=>{
        assert.equal(channel,'io:progress');
        assert.equal(event.requestId,requestId);
        const {phase,rows}=event;
        const label=phase==='preview' && action.action==='apply'?'preflight':phase;
        const p=progress[label]??={events:0,first:rows,last:rows};
        p.events++;
        p.last=rows;
        tick();
        if(scenario==='cancel' && !stopped && phase==='write' && rows>=batch) {
          stopped=true;
          jobs.cancel(owner,requestId);
        }
      };
      return jobs.run(owner,requestId,job=>imports.run(owner,{...target,...action,requestId},job,1,()=>{}));
    });
    stage='流式预览';
    const preview=await run({action:'preview'});
    assert.equal(preview.result.success,true);
    assert.equal(preview.result.filePath,basename(file));
    const plan=preview.result.preview;
    assert.equal(plan.total,count);
    assert.equal(plan.sample.length,5);
    assert.equal(plan.sample[0].values.body_text,body(1));
    assert.equal(progress.preview.last,count);
    assert.equal(approvals,0);
    assert.equal(await digest(targetFile),initial);
    const mapping=[
      {source:'source_id',target:'sku',conversion:'integer'},
      {source:'body_text',target:'memo',conversion:'text'},
      {source:'scope_id',target:'tenant',conversion:'integer'},
      {source:'omit_me',target:null,conversion:'preserve'},
    ];
    stage='流式追加';
    const apply=await run({action:'apply',token:plan.token,mapping});
    const result=apply.result;
    assert.equal(approvals,1);
    assert.ok(progress.write?.last>=batch);
    if(scenario==='success') {
      assert.equal(result.success,true);
      assert.equal(result.importedCount,count);
      assert.equal(progress.write.last,count);
      assert.ok(progress.commit);
    } else {
      assert.equal(result.success,false);
      assert.equal(progress.commit,undefined);
      if(scenario==='cancel') {
        assert.equal(stopped,true);
        assert.equal(result.canceled,true);
        assert.equal(progress.write.last,batch);
      } else {
        assert.ok(result.error && !result.canceled);
        // Progress is rate-limited. The failed range identifies the last batch even if
        // the penultimate notification was coalesced. Each quoted record spans two lines.
        assert.ok(result.error.includes(String(count*2)));
      }
    }
    stage='独立只读回查';
    await registry.disconnect(connectionId);
    const checked=verifyFile(DatabaseSync,targetFile,scenario);
    if(scenario!=='success') assert.equal(await digest(targetFile),initial);
    assert.equal(await digest(file),sourceHash);
    return {scenario,pluginVersion:item.version,pluginSha256:pack.archiveHash,csvBytes,sourceRows:count,
      databaseBytes:(await stat(targetFile)).size,checkedRows:checked,progress,
      preview:preview.metrics,apply:apply.metrics};
  } finally {
    owner.emit('destroyed');
    try {await registry.disconnectAll();}
    finally {
      await rm(file,{force:true});
      for(const suffix of ['','-journal','-wal','-shm']) await rm(targetFile+suffix,{force:true});
      await rmdir(dir);
    }
  }
}

async function reviewCapacity(plugin,group) {
  const {DatabaseSync}=await import('node:sqlite');
  const {products}=await import('./verify-business-key.mjs');
  const {ConnectionRegistry,CsvImports,IoJobs,parsePublishManifest,parseCbpBytes}=loadHost();
  const pack=parseCbpBytes(readFileSync(plugin));
  const item=parsePublishManifest(pack.manifest,pack.code,pack.panel,pack.archiveHash);
  assert.equal(item.id,'drivers.sqlite');
  assert.equal(item.connector.driver,'sqlite');
  assert.ok(item.connector.profile.capabilities.includes('sql.verified-merge'));
  const registry=new ConnectionRegistry(), jobs=new IoJobs();
  registry.plugins.attach({list:()=>[item],driverSource:t=>{assert.equal(t.id,item.id);return pack.code;}});
  const connectionId=randomUUID();
  const temp=await realpath(tmpdir()),dir=await mkdtemp(join(temp,'connbase-csv-boundary-'));
  assert.equal(dirname(dir),temp);
  assert.equal(await realpath(dir),dir);
  const file=join(dir,'price.csv');
  const second=join(dir,'other.csv');
  const files=[file];
  const progress=[];
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:(_channel,p)=>{
    if(p.phase!=='preview') progress.push([p.phase,p.rows]);
  }});
  let approvals=0;
  const service=new CsvImports(registry,async()=>files,async(table,n,mode)=>{
    assert.equal(table.table,'products');
    assert.equal(mode,'update');
    assert.equal(n,500);
    approvals++;
  });
  const command=cmd=>{
    const requestId=randomUUID();
    return jobs.run(owner,requestId,job=>service.run(owner,{
      connectionId,database:'main',dbType:'sqlite',format:'csv',tableOrCollection:'products',...cmd,requestId,
    },job,1,()=>{}));
  };
  async function compare() {
    const start=performance.now();
    const pre=await command({action:'review-preview'});
    assert.ok(pre.success,pre.error);
    const {mapping,token,total}=pre.preview;
    mapping[1].conversion='integer';
    const view=await command({action:'compare',mapping,match:{kind:'unique',index:'ux_products_sku'},token});
    assert.ok(view.success,view.error);
    console.log({total,previewAndCompareMs:Math.round(performance.now()-start),counts:view.csvReview.counts});
    return view.csvReview;
  }
  try {
    const {database}=await products(dir);
    const cfg={id:connectionId,type:'sqlite',connectorSource:'local',connectorId:item.id,env:'local',
      name:'isolated',filePath:database,host:'localhost',port:0,createdAt:'',updatedAt:'',readOnly:true,deferCatalog:true,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true}};
    const n=100000;
    const price=i=>String(i).padStart(6,'0')+'-A,'+(i+200);
    const header='sku,price\n';
    await writeFile(file,header+price(1),{flag:'wx'});
    assert.equal((await registry.connect(cfg)).status,'connected');
    const ro=await compare();
    assert.match(ro.writeRestriction,/只读/);
    const denied=await command({action:'update',token:ro.token,selection:[{position:2,fields:['price']}]});
    assert.equal(denied.success,false);
    assert.equal(approvals,0);
    await registry.disconnect(connectionId);
    assert.equal((await registry.connect({...cfg,readOnly:false})).status,'connected');
    const first=group?n/2:n;
    const csv=header+Array.from({length:first},(_,i)=>price(i+1)).join('\n');
    if(group) {
      // The duplicate spans a physical file boundary, with a different header
      // order and an invalid price on one side of the duplicate.
      files.push(second);
      await writeFile(file,csv);
    }
    const tail=group?'price,sku\ninvalid,050000-A\n'+Array.from({length:first-1},(_,i)=>
      price(first+2+i).split(',').reverse().join(',')).join('\n'):csv;
    await writeFile(files.at(-1),tail+'\n'+(group?'99,100001-A':price(n+1)));
    const overflow=await command({action:'review-preview'});
    assert.equal(overflow.success,false);
    assert.match(overflow.error,/100,000/);
    await writeFile(files.at(-1),tail);
    const view=await compare();
    assert.equal(view.counts.changed,group?n-2:n);
    if(group) {
      const duplicates=await command({action:'page',token:view.token,page:1,filter:'duplicate'});
      assert.deepEqual(duplicates.csvReview.rows.map(row=>row.csvSource),[
        {file:basename(file),row:50001},{file:basename(second),row:2},
      ]);
    }
    const selection=[];
    for(const page of [1,2,3,4,5,1996,1997,1998,1999,2000]){
      const report=await command({action:'page',token:view.token,page,filter:group?'all':'changed'});
      for(const row of report.csvReview.rows) selection.push({position:row.position,fields:['price']});
    }
    const saved=await command({action:'update',token:view.token,selection});
    assert.ok(saved.success,saved.error);
    assert.equal(approvals,1);
    assert.equal(saved.importedCount,500);
    assert.deepEqual(progress,[['write',128],['write',256],['write',384],['write',500],['commit',500]]);
    await registry.disconnect(connectionId);
    const db=new DatabaseSync(database,{readOnly:true});
    try {
      let total=0;
      for(const {id,sku,price,note} of db.prepare('SELECT * FROM products ORDER BY id').iterate()) {
        const k=200001-++total;
        assert.equal(id,total);
        assert.equal(sku,String(k).padStart(6,'0')+'-A');
        assert.equal(note,'原备注');
        assert.equal(price,k<=250 || (k<=n && k>n-250)?k+200:10);
      }
      assert.equal(total,200000);
    } finally {db.close();}
    console.log('PASS read-only denied, 100001 refused, 100000 reviewed, 500 updated on ten pages, 200000 verified.',
      'Max RSS KiB',process.resourceUsage().maxRSS);
  } finally {
    service.clear();
    await registry.disconnectAll();
    assert.equal(await realpath(dir),dir);
    assert.equal(dirname(dir),temp);
    assert.match(basename(dir),/^connbase-csv-boundary-[a-zA-Z0-9]+$/);
    await rm(dir,{recursive:true,maxRetries:5,retryDelay:250});
  }
}

try {
  if(process.argv.length===4 && ['--review','--group-review'].includes(process.argv[3])) {
    stage='十万行核对及跨页勾选';
    await reviewCapacity(resolve(process.argv[2]),process.argv[3]==='--group-review');
  } else if(process.send && process.argv.length===4 && cases.includes(process.argv[3])) {
    console.log(JSON.stringify(await scenarioTest(process.argv[3],process.argv[2])));
  } else {
    assert.equal(process.argv.length,3);
    console.log('Node',process.version,'。每个场景独立运行。预览与追加分别采样，单位为字节。');
    console.log('每 25 ms 和每次进度通知采样，可能遗漏同步峰值。maxRSS 为进程累计峰值（KiB）。');
    console.log('RSS 含 sql.js 数据库镜像、写入副本及导出内存。arrayBuffers 包含在 external 内，不能直接相加。');
    for(const scenario of cases) {
      stage=scenario;
      const child=fork(script,[resolve(process.argv[2]),scenario],{execArgv:[]});
      const [code]=await once(child,'exit');
      assert.equal(code,0);
    }
  }
} catch {
  console.error('大文件 CSV 验收未通过（'+stage+'）。');
  process.exitCode=1;
}
