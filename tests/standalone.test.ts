import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { attachTestDriver } from './fixtures/connector';
import { driverPath } from './fixtures/workbenchContract';
import { openProfile } from '../src/cli/profile';
import { dispatchMcp } from '../src/cli/standalone';

it('loads signed packages without Electron, holds to exact column grants and rejects unsupported configuration', async ()=>{
  const dir=await mkdtemp(join(tmpdir(),'cb-headless-'));
  const file=join(dir,'allowlist.json');
  const db=join(dir,'read.sqlite');
  const registry=new ConnectionRegistry();
  const config={id:'test',name:'test',type:'sqlite',env:'local',createdAt:'',updatedAt:'',filePath:db,host:'',port:0,
    ...attachTestDriver(registry,'sqlite'),ssl:{enabled:false,rejectUnauthorized:true},
    ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'}} as const;
  try {
    expect((await registry.connect(config)).status).toBe('connected');
    const database=registry.getSqlAdapter('test');
    expect((await database.executeQuery("CREATE TABLE allowed(id INTEGER PRIMARY KEY,n TEXT,hidden TEXT);"+
      "INSERT INTO allowed VALUES(1,'001','omit'),(2,'002','omit');CREATE TABLE blocked(id INTEGER PRIMARY KEY)")).hasError).toBe(false);
    await registry.disconnectAll();
    const driver=resolve(driverPath('sqlite'));
    const sha256=createHash('sha256').update(await readFile(driver)).digest('hex');
    const record={id:'example',driver:'sqlite',package:driver,sha256,file:'read.sqlite',tables:[
      {id:'public_data',name:'allowed',columns:['id','n'],rows:true},
      {id:'metadata',name:'blocked',columns:['id'],rows:false},
    ]};
    const save=async (entry:unknown)=>writeFile(file,JSON.stringify({schemaVersion:1,connections:[entry]}));
    await save(record);
    const before=await readFile(db);
    const profile=await openProfile(file);
    try {
      expect(await profile.call('read_rows',{connection:'example',table:'public_data',limit:1,page:2})).toMatchObject({
        rows:[{id:2,n:'002'}],page:2});
      const schema=await profile.call('describe_table',{connection:'example',table:'public_data'});
      expect(JSON.stringify(schema)).not.toMatch(/hidden|omit|allowed/);
      expect(await profile.call('describe_table',{connection:'example',table:'metadata'})).toMatchObject({columns:[{name:'id'}]});
      for(const extra of [{table:'blocked'},{table:'metadata'},{table:'allowed'},{sql:'SELECT 1'},{limit:201},{page:0},{connection:'other'}]){
        await expect(profile.call('read_rows',{connection:'example',table:'public_data',...extra})).rejects.toThrow();
      }
      const req={jsonrpc:'2.0',id:9,method:'tools/call',params:{name:'read_rows',arguments:{connection:'example',table:'public_data'}}};
      const result=JSON.stringify(await dispatchMcp(profile,req));
      expect(result).toContain('001');
      expect(result).not.toMatch(/omit|hidden|sqlite\.cbp/);
      expect(await dispatchMcp(profile,{...req,method:'tools/list'})).toMatchObject({result:{tools:expect.any(Array)}});
      expect(await dispatchMcp(profile,{...req,params:{...req.params,name:'execute_sql'}})).toMatchObject({result:{isError:true}});
    } finally {await profile.close();}
    await expect(profile.call('list_connections',{})).rejects.toThrow(/结束/);
    await save({...record,id:'constructor'});
    const reopened=await openProfile(file);
    try {
      expect((await reopened.doctor()).ok).toBe(true);
      expect(await reopened.call('read_rows',{connection:'constructor',table:'public_data'})).toMatchObject({page:1});
    } finally {await reopened.close();}
    expect(await readFile(db)).toEqual(before);
    for(const invalid of [{password:'forbidden'},{sha256:'0'.repeat(64)},{readOnly:false},{tables:[]},
      {tables:[{...record.tables[0],rows:'false'}]},{file:'missing.sqlite'}]) {
      await save({...record,...invalid});
      await expect(openProfile(file)).rejects.toThrow();
    }
  } finally {await registry.disconnectAll();await rm(dir,{recursive:true,force:true});}
});
