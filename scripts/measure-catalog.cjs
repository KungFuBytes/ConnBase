'use strict';

// node scripts/measure-catalog.cjs <signed sqlite.cbp>
// Measure main-process catalog operations. No user profile, Electron or renderer is involved.
const assert = require('node:assert/strict');
const {createHash,randomUUID} = require('node:crypto');
const {EventEmitter} = require('node:events');
const {mkdtempSync,readFileSync,rmSync,rmdirSync,statSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join,resolve} = require('node:path');
const {compileFunction} = require('node:vm');

const root = resolve(__dirname,'..');
const count = 10_000, limit = 25;
const database = 'catalog.sqlite', column = 'unique%_needle';
const table = i => 'table_' + String(i).padStart(5,'0');
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const elapsed = start => Number((performance.now()-start).toFixed(3));
let stage = '加载项目依赖';

function loadHost() {
  const {buildSync} = require('esbuild');
  const contents = [
    "export {ConnectionRegistry} from './src/main/drivers/registry';",
    "export {CatalogSearch} from './src/main/ipc/catalogSearch';",
    "export {parseCbpBytes} from './src/main/tools/localToolPackage';",
    "export {parsePublishManifest} from './src/main/tools/localTools';",
  ].join('\n');
  const source = buildSync({
    absWorkingDir:root, stdin:{contents,resolveDir:root,loader:'ts'}, logLevel:'silent',
    format:'cjs', platform:'node', target:'node22', bundle:true, write:false, packages:'external',
  }).outputFiles[0].text;
  const pkg = {exports:{}};
  compileFunction(source,['module','exports','require','__dirname','__filename'])(
    pkg,pkg.exports,require,root,join(root,'catalog-probe.cjs'));
  return pkg.exports;
}

function seed(file) {
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA page_size=1024; BEGIN');
    for (let i=1;i<=count;i++) {
      const field = i===count ? '"'+column+'"' : 'value_text';
      db.exec('CREATE TABLE '+table(i)+' (id INTEGER PRIMARY KEY, '+field+' TEXT)');
    }
    db.exec('COMMIT');
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table'").get().n,count);
  } finally {db.close();}
}

async function measure(db,request) {
  const search = (field,query,offset) => request({action:'search',database,type:'table',field,query,offset,limit});
  const expected = i => ({database,name:table(i),type:'table'});
  const page = offset => ({
    run:()=>search('name','TABLE_',offset),
    verify:r=>assert.deepEqual(r,{kind:'objects',items:Array.from({length:limit},(_,i)=>expected(offset+1+i)),hasMore:offset+limit<count}),
  });
  const cases = {
    firstPage:page(0),
    lastPage:page(count-limit),
    uniqueColumn:{
      run:()=>search('column','%_NEEDLE',0),
      verify:r=>assert.deepEqual(r,{kind:'objects',items:[{...expected(count),column}],hasMore:false}),
    },
    exactResolve:{
      run:()=>request({action:'resolve',database,type:'table',name:table(count)}),
      verify:r=>assert.deepEqual(r,{kind:'objects',items:[expected(count)],hasMore:false}),
    },
    fullTree:{
      run:()=>db.getSchemaTree(),
      verify:r=>{
        assert.equal(r.databases.length,1);
        const [d] = r.databases;
        assert.equal(d.name,database);
        assert.equal(d.views.length,0);
        assert.equal(d.tables.length,count);
        d.tables.forEach((t,i)=>assert.equal(t.name,table(i+1)));
      },
    },
  };
  // Rotate the order of the five measured rounds. Validation and serialization are outside the timer.
  const samples = {}, order = Object.keys(cases);
  for (let round=0;round<=5;round++) {
    for (const name of order) {
      stage = name;
      const {run,verify} = cases[name];
      const start = performance.now();
      const response = await run();
      const ms = elapsed(start);
      verify(response);
      const bytes = Buffer.byteLength(JSON.stringify(response),'utf8');
      if (!round) samples[name] = {firstMs:ms,bytes,subsequentMs:[]};
      else {
        assert.equal(bytes,samples[name].bytes);
        samples[name].subsequentMs.push(ms);
      }
    }
    order.push(order.shift());
  }
  for (const sample of Object.values(samples)) sample.medianMs = [...sample.subsequentMs].sort((a,b)=>a-b)[2];
  return samples;
}

async function main() {
  const {ConnectionRegistry,CatalogSearch,parsePublishManifest,parseCbpBytes} = loadHost();
  stage = '核对 SQLite 连接器签名与目录能力';
  const pack = parseCbpBytes(readFileSync(process.argv[2]));
  const item = parsePublishManifest(pack.manifest,pack.code,pack.panel,pack.archiveHash);
  assert.equal(item.id,'drivers.sqlite');
  assert.equal(item.connector.driver,'sqlite');
  assert.ok(item.connector.profile.capabilities.includes('sql.catalog-search'));
  const registry = new ConnectionRegistry();
  registry.plugins.attach({list:()=>[item],driverSource:t=>{assert.equal(t.id,item.id);return pack.code;}});
  const owner = Object.assign(new EventEmitter(),{isDestroyed:()=>false});
  const connectionId = randomUUID();
  stage = '创建临时 SQLite 文件';
  const dir = mkdtempSync(join(tmpdir(),'connbase-catalog-'));
  const file = join(dir,database);
  try {
    const started = performance.now();
    seed(file);
    const seedMs = elapsed(started), initial = digest(file);
    stage = '只读连接';
    const opened = performance.now();
    const status = await registry.connect({
      id:connectionId,type:'sqlite',connectorSource:'local',connectorId:item.id,env:'local',name:'isolated',filePath:file,
      host:'localhost',port:0,createdAt:'',updatedAt:'',readOnly:true,deferCatalog:true,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true},
    });
    assert.equal(status.status,'connected');
    const connectMs = elapsed(opened);
    const db = registry.getSqlAdapter(connectionId);
    const engine = (await db.ping()).version;
    const service = new CatalogSearch(registry);
    const samples = await measure(db,fields=>service.run(owner,{connectionId,requestId:randomUUID(),...fields},1,()=>{}));
    stage = '核对文件完整性';
    assert.equal(digest(file),initial);
    return {
      runtime:{node:process.version,engine}, plugin:{id:item.id,version:item.version,signed:true,sha256:pack.archiveHash},
      fixture:{tables:count,columns:count*2,dataRows:0,pageLimit:limit,fileBytes:statSync(file).size,seedMs,connectMs,unchanged:true},
      samples,
    };
  } finally {
    owner.emit('destroyed');
    try {await registry.disconnectAll();}
    finally {
      for (const suffix of ['','-journal','-wal','-shm']) rmSync(file+suffix,{force:true});
      rmdirSync(dir);
    }
  }
}

if (process.argv.length!==3) {
  console.error('请运行 node scripts/measure-catalog.cjs <签名 sqlite.cbp 路径>');
  process.exitCode = 1;
} else main().then(report=>console.log(JSON.stringify(report,null,2))).catch(()=>{
  console.error('目录测量失败（'+stage+'）。请核对 Node.js、依赖和签名包。');
  process.exitCode = 1;
});
