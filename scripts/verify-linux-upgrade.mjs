// Run before and after replacing a Linux package, using the same new QA directory each time.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {lstat,mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {withDesktop} from './fixtures/packagedSession.mjs';

const [step,dir]=process.argv.slice(2);
assert.ok(process.platform==='linux'&&['before','after'].includes(step)&&dir&&process.env.CONNBASE_TEST_EXE);
const root=resolve(dir),home=join(root,'workspace'),record=join(root,'witness.json');
const before=step==='before',file=join(home,'样例.sqlite');
const old=before?undefined:JSON.parse(await readFile(record,'utf8'));
if(before){
  await mkdir(root,{mode:0o700});
  await mkdir(home,{mode:0o700});
}else{
  assert.ok(old?.qa==='connbase-linux-upgrade'&&(await lstat(home)).isDirectory());
}
const sha=async f=>createHash('sha256').update(await readFile(f)).digest('hex');
const pin=async()=>({db:await sha(file),plugins:await sha(join(home,'plugins','plugins.json'))});
if(!before)assert.deepEqual(await pin(),old.pin);

await withDesktop(home,async({page,version})=>{
  if(before){
    const secret=randomBytes(32).toString('hex');
    await page.evaluate(async({file,secret})=>{
      const {tools,connections}=window.nexusApi;
      const installed=await tools.list();
      if(installed.length!==16||installed.some(t=>!t.enabled))throw Error('Unexpected initial plugin set');
      await tools.uninstall('tools.json');
      await tools.setEnabled('drivers.ssh',false);
      const now=new Date().toISOString(),base={env:'local',connectorSource:'local',host:'127.0.0.1',
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now};
      await connections.save({...base,id:crypto.randomUUID(),name:'本地校验',type:'sqlite',filePath:file,
        connectorId:'drivers.sqlite',port:0,readOnly:false});
      await connections.save({...base,id:crypto.randomUUID(),name:'凭据校验',type:'mysql',connectorId:'drivers.mysql',
        port:3306,readOnly:true,username:'qa',password:secret,database:'offline'});
    },{file,secret});
    const data=await readFile(join(home,'nexusdb-store.json'),'utf8');
    assert.ok(data.includes('enc:safe:')&&!data.includes(secret)&&!data.includes('凭据校验'));
  }else{
    assert.notEqual(version,old.version);
    assert.deepEqual(await pin(),old.pin);
  }
  const metadata=await page.evaluate(async({before,file})=>{
    const {tools,connections,sql}=window.nexusApi;
    const plugins=await tools.list();
    if(plugins.length!==15||plugins.some(t=>t.id==='tools.json')||plugins.find(t=>t.id==='drivers.ssh')?.enabled!==false)
      throw Error('Plugin choices changed');
    const rows=(await connections.list()).connections;
    const one=rows.find(c=>c.type==='sqlite'),other=rows.find(c=>c.type==='mysql');
    if(rows.length!==2||one?.filePath!==file||!other?.savedSecrets?.includes('password')||other.password)
      throw Error('Saved login missing or exposed');
    if((await connections.connect(one.id)).status!=='connected')throw Error('SQLite unavailable');
    const query=async statement=>{
      const r=await sql.executeQuery(one.id,statement);
      if(r.hasError)throw Error('SQLite failed');
      return r.results[0]?.rows;
    };
    if(before){
      await query('CREATE TABLE sample (value INTEGER NOT NULL)');
      await query('INSERT INTO sample VALUES (17042)');
    }
    if((await query('SELECT value FROM sample'))?.[0]?.value!==17042)throw Error('SQLite row changed');
    const busy=await tools.setEnabled('drivers.sqlite',false).then(()=>false,()=>true);
    if(!busy)throw Error('In-use connector disabled');
    await connections.disconnect(one.id);
    return {ids:rows.map(c=>c.id).sort(),versions:plugins.map(p=>p.id+'@'+p.version).sort()};
  },{before,file});
  if(before){
    await writeFile(record,JSON.stringify({qa:'connbase-linux-upgrade',version,metadata,pin:await pin()}),
      {flag:'wx',mode:0o600});
    console.log('PASS saved protected synthetic login, SQLite row, disabled SSH and removed JSON');
  }else{
    assert.deepEqual(metadata,old.metadata);
    assert.deepEqual(await pin(),old.pin);
    console.log('PASS upgraded package retained IDs, keyring, SQLite, plugin files and user decisions');
    await page.evaluate(async()=>{
      const {tools,connections}=window.nexusApi;
      await tools.setEnabled('drivers.sqlite',false);
      const one=(await connections.list()).connections.find(c=>c.type==='sqlite');
      if((await connections.connect(one.id)).status==='connected')throw Error('Disabled connector opened');
    });
  }
});
if(!before)await withDesktop(home,async({page})=>{
  const active=await page.evaluate(async()=>{
    const {tools,connections}=window.nexusApi;
    const list=await tools.list();
    const one=(await connections.list()).connections.find(c=>c.type==='sqlite');
    const blocked=list.find(t=>t.id==='drivers.sqlite')?.enabled===false&&
      (await connections.connect(one.id)).status!=='connected';
    await tools.setEnabled('drivers.sqlite',true);
    const opened=await connections.connect(one.id);
    await connections.disconnect(one.id);
    return blocked&&opened.status==='connected';
  });
  assert.ok(active);
  assert.equal(await sha(file),old.pin.db);
  console.log('PASS live disable refused, idle disable persisted across restart, explicit re-enable worked');
});
