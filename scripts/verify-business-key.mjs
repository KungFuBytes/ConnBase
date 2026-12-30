// node scripts/verify-business-key.mjs <signed sqlite.cbp>
// The packaged UI test imports the same independent SQLite and XLSX fixtures.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {compileFunction} from 'node:vm';
import {buildSync} from 'esbuild';
import {strFromU8,strToU8,unzipSync,zipSync} from 'fflate';
import {readSheet} from 'read-excel-file/universal-single-thread';

const size=200_000;
const sku=n=>String(n).padStart(6,'0')+'-A';
const header=['商品编码','调价','备注'];
// File order, lookup order and internal primary keys must not coincide.
const entries=Array.from({length:50},(_,i)=>{
  const n=i+1;
  const code=n===1?1:n===2?size:n<=40?n-1:n<=45?size+n:46+n%2;
  return [n===50?null:sku(code),n===40?null:n<=30?100+n:10,n===2?'=2+3':n<=30?'调整备注':'原备注'];
});

function workbook(records) {
  const base='http://schemas.openxmlformats.org', office=base+'/officeDocument/2006/relationships';
  const sheet=base+'/spreadsheetml/2006/main', relationships=base+'/package/2006/relationships';
  const rows=[header,...records].map((row,i)=>{
    const cells=row.map((v,j)=>{
      if(v===null) return '';
      const ref=String.fromCharCode(65+j)+(i+1);
      if(typeof v==='number') return '<c r="'+ref+'"><v>'+v+'</v></c>';
      const escaped=v.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
      return '<c r="'+ref+'" t="inlineStr"><is><t>'+escaped+'</t></is></c>';
    }).join('');
    return '<row r="'+(i+1)+'">'+cells+'</row>';
  }).join('');
  return zipSync({
    '[Content_Types].xml':strToU8(`<Types xmlns="${base}/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
    </Types>`),
    '_rels/.rels':strToU8(`<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml':strToU8(`<workbook xmlns="${sheet}" xmlns:r="${office}"><sheets><sheet name="商品调价" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels':strToU8(`<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    'xl/worksheets/sheet1.xml':strToU8(`<worksheet xmlns="${sheet}"><sheetData>${rows}</sheetData></worksheet>`),
  });
}

export async function products(directory) {
  const database=join(directory,'products.sqlite'), file=join(directory,'商品调价.xlsx');
  await writeFile(file,workbook(entries),{flag:'wx'});
  await writeFile(database,'',{flag:'wx'});
  const db=new DatabaseSync(database);
  try {
    db.exec(`BEGIN;
      CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT NOT NULL, price INTEGER NOT NULL, note TEXT);
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<${size})
      INSERT INTO products SELECT n,printf('%06d-A',${size}+1-n),10,'原备注' FROM seq;
      CREATE UNIQUE INDEX ux_products_sku ON products(sku);
      COMMIT`);
  } finally {db.close();}
  return {database,file,report:join(directory,'核对报告.xlsx')};
}

// Reuse the 200,000-row target for the streaming CSV flow. The first and last
// records have the same SKU and deliberately disagree on conversion validity.
export async function csvPriceFile(directory) {
  const rows=['\ufeffsku,price,note'];
  for(let i=1;i<=10001;i++) {
    const code=i===10001?sku(1):i===10000?'':i===9999?sku(size+1):sku(i);
    const price=i===9998 || i===10001?'无效金额':i<=130?100+i:10;
    rows.push([code,price,i<=130?'待确认备注':'原备注'].join(','));
  }
  const path=join(directory,'批量调价.csv');
  await writeFile(path,rows.join('\r\n'),{flag:'wx'});
  return path;
}

export function verifyProducts(database,stage) {
  assert.ok(['initial','conflict','updated'].includes(stage));
  const expected=new Map();
  if(stage!=='initial') expected.set(sku(1),11);
  if(stage==='updated') for(const [key,price] of entries.slice(1,30)) expected.set(key,price);
  const db=new DatabaseSync(database,{readOnly:true});
  try {
    let count=0;
    for(const {id,sku:code,price,note} of db.prepare('SELECT * FROM products ORDER BY id').iterate()) {
      assert.equal(id,++count);
      assert.equal(code,sku(size+1-id));
      assert.equal(note,'原备注');
      assert.equal(price,expected.get(code)??10);
    }
    assert.equal(count,size);
    assert.equal(db.prepare('PRAGMA quick_check(1)').get().quick_check,'ok');
  } finally {db.close();}
}

export async function verifyReport(path) {
  const bytes=await readFile(path);
  assert.doesNotMatch(strFromU8(unzipSync(bytes)['xl/worksheets/sheet1.xml']),/<f[\s>]/);
  const [, ...rows]=await readSheet(bytes);
  assert.equal(new Set(rows.map(row=>row[0])).size,50);
  const selected=rows.filter(row=>row[6]==='是');
  assert.equal(selected.length,30);
  for(const [position,status,key,field,original,change] of selected) {
    const record=entries[Number(position)-2];
    assert.equal(status,'有差异');
    assert.ok(key.includes('sku') && key.includes(record[0]));
    assert.deepEqual([field,original,change],['price','10',String(record[1])]);
  }
  assert.equal(rows.find(row=>row[5]==='=2+3')?.[6],'否');
}

function host() {
  const script=fileURLToPath(import.meta.url), root=resolve(dirname(script),'..');
  const contents=`
    export {ConnectionRegistry} from './src/main/drivers/registry';
    export {handleImportRequest,exportDatasetToFile} from './src/main/io/importExport';
    export {parsePublishManifest} from './src/main/tools/localTools';
    export {parseCbpBytes} from './src/main/tools/localToolPackage';`;
  const code=buildSync({absWorkingDir:root,stdin:{contents,resolveDir:root,loader:'ts'},
    platform:'node',format:'cjs',target:'node22',packages:'external',bundle:true,write:false,
  }).outputFiles[0].text;
  const module={exports:{}};
  compileFunction(code,['module','exports','require','__dirname','__filename'])(
    module,module.exports,createRequire(import.meta.url),root,script);
  return module.exports;
}

async function check(plugin) {
  const {ConnectionRegistry,handleImportRequest,exportDatasetToFile,parsePublishManifest,parseCbpBytes}=host();
  const pack=parseCbpBytes(await readFile(plugin));
  const item=parsePublishManifest(pack.manifest,pack.code,pack.panel,pack.archiveHash);
  assert.equal(item.id,'drivers.sqlite');
  assert.equal(item.connector.driver,'sqlite');
  for(const capability of ['sql.bound-query','sql.schema-session','sql.verified-merge']) {
    assert.ok(item.connector.profile.capabilities.includes(capability),capability);
  }
  const registry=new ConnectionRegistry(), connectionId=randomUUID();
  registry.plugins.attach({list:()=>[item],driverSource:driver=>{
    assert.equal(driver.id,item.id);
    return pack.code;
  }});
  const root=await realpath(tmpdir());
  const directory=await mkdtemp(join(root,'connbase-price-check-'));
  try {
    const {database,file,report}=await products(directory);
    const state=await registry.connect({
      id:connectionId,type:'sqlite',connectorSource:'local',connectorId:item.id,env:'local',name:'isolated',filePath:database,
      host:'localhost',port:0,createdAt:'',updatedAt:'',readOnly:false,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true},
    });
    assert.equal(state.status,'connected');
    const adapter=registry.getSqlAdapter(connectionId);
    const sql=async text=>{
      const result=await adapter.executeQuery(text,basename(database));
      assert.equal(result.hasError,false);
      return result.results.at(-1).rows;
    };
    const run=(request,source=file,tableOrCollection='products')=>handleImportRequest({
      connectionId,database:basename(database),tableOrCollection,format:'xlsx',dbType:'sqlite',...request,
    },registry,async()=>source);
    const open={action:'preview',mode:'update'};
    const mapping=header.map((source,i)=>({source,target:['sku','price','note'][i],conversion:i===1?'integer':'preserve'}));
    const match={kind:'unique',index:'ux_products_sku'};
    const {preview}=await run(open);
    assert.equal(preview.total,50);
    assert.deepEqual(preview.uniqueKeys,[{index:match.index,fields:['sku']}]);
    assert.deepEqual(preview.mapping.map(m=>m.source),header);
    const compare={action:'compare',token:preview.token,mapping};
    await assert.rejects(run(compare));
    await assert.rejects(run({...compare,match:{kind:'primary'}}));
    await assert.rejects(run({...compare,match:{kind:'unique',index:'forged'}}));
    const {review}=await run({...compare,match});
    assert.equal(review.writeRestriction,undefined);
    assert.equal(review.match.kind,match.kind);
    assert.equal(review.match.index,match.index);
    assert.deepEqual(review.rows.map(row=>row.status),[
      ...Array(30).fill('changed'),...Array(10).fill('unchanged'),...Array(5).fill('unmatched'),
      ...Array(4).fill('duplicate'),'missing',
    ]);
    const selection=review.rows.slice(0,30).map((row,i)=>{
      assert.deepEqual(row.matchValues,{sku:entries[i][0]});
      assert.equal(row.position,i+2);
      assert.deepEqual(row.cells.map(cell=>cell.field).sort(),['note','price']);
      return {position:row.position,fields:['price']};
    });
    const token=review.token;
    const output=await exportDatasetToFile(report,{scope:'review',format:'xlsx',tableOrCollection:'products',
      connectionId,token,selection},registry);
    assert.equal(output.rowCount,50);
    await verifyReport(report);
    for(const [position,field] of [[2,'id'],[2,'sku'],[42,'price'],[47,'price'],[51,'price']]) {
      await assert.rejects(run({action:'update',token,selection:[{position,fields:[field]}]}));
    }
    verifyProducts(database,'initial');
    console.log('PASS signed SQLite',item.version,'200000 products, 50 XLSX rows: 30+10+5+4+1 and price-only report');
    await sql("UPDATE products SET price=11 WHERE sku='000001-A'");
    const {review:rechecked}=await run({action:'recheck',token,selection});
    assert.equal(rechecked.rows[0].status,'conflict');
    assert.equal(rechecked.rows.filter(row=>row.status==='changed').length,29);
    verifyProducts(database,'conflict');
    await assert.rejects(run({action:'update',token,selection}));
    const update={action:'update',token:rechecked.token,selection:selection.slice(1).reverse()};
    const result=await run(update);
    assert.equal(result.importedCount,29);
    await assert.rejects(run(update));
    verifyProducts(database,'updated');
    console.log('PASS rechecked 1 price conflict, confirmed 29 prices, independently verified all rows and notes');

    // NOCASE can return a different key for the same predicate. Never accept that coercion.
    await sql(`CREATE TABLE aliases(id INTEGER PRIMARY KEY,sku TEXT NOT NULL COLLATE NOCASE,price INTEGER,note TEXT);
      CREATE UNIQUE INDEX ux_code ON aliases(sku);
      CREATE UNIQUE INDEX ux_other_order ON aliases(sku COLLATE BINARY);
      INSERT INTO aliases VALUES(1,'Match-A',10,'旧值')`);
    const matchCode={kind:'unique',index:'ux_code'};
    const checkFile=join(directory,'编码.xlsx');
    const aliases=request=>run(request,checkFile,'aliases');
    const inspect=async (...codes)=>{
      await writeFile(checkFile,workbook(codes.map((code,i)=>[code,42+i,'旧值'])));
      const {preview}=await aliases(open);
      assert.deepEqual(preview.uniqueKeys,[{index:'ux_code',fields:['sku']}]);
      return {action:'compare',token:preview.token,match:matchCode,mapping};
    };
    await assert.rejects(aliases(await inspect('match-a')),/精确|排序规则/);
    // One exact key must not conceal a second, case-folded hit on the same row.
    await assert.rejects(aliases(await inspect('Match-A','match-a')),/精确|排序规则/);
    const {review:exact}=await aliases(await inspect('Match-A'));
    assert.equal(exact.rows[0].status,'changed');
    await sql('UPDATE aliases SET id=2 WHERE id=1');
    const changed=await aliases({action:'update',token:exact.token,selection:[{position:2,fields:['price']}]});
    assert.equal(changed.review.rows[0].status,'conflict');
    assert.equal(changed.importedCount,undefined);
    assert.deepEqual(await sql('SELECT * FROM aliases'),[{id:2,sku:'Match-A',price:10,note:'旧值'}]);
    console.log('PASS collation mismatch and changed internal ID refused without updating the replacement');
  } finally {
    await registry.disconnectAll();
    assert.equal(await realpath(directory),directory);
    assert.equal(dirname(directory),root);
    assert.match(basename(directory),/^connbase-price-check-[a-zA-Z0-9]+$/);
    await rm(directory,{recursive:true,maxRetries:5,retryDelay:400});
  }
}

if(import.meta.main) {
  assert.equal(process.argv.length,3,'Pass the signed sqlite.cbp path');
  await check(process.argv[2]);
}
