import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { attachTestDriver } from './fixtures/connector';
import { driverPath } from './fixtures/workbenchContract';
import { openProfile } from '../src/cli/profile';
import { dispatchMcp } from '../src/cli/standalone';
import { WebSessions } from '../src/cli/webSessions';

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
      {id:'public_data',name:'allowed',columns:['id','n'],operations:['schema','rows','summary']},
      {id:'metadata',name:'blocked',columns:['id'],operations:['schema']},
      {id:'totals',name:'allowed',columns:['n'],operations:['summary']},
    ]};
    const save=async (entry:unknown,webGrants:unknown[]=[])=>writeFile(file,JSON.stringify({schemaVersion:3,webGrants,connections:[entry]}));
    await save(record);
    const before=await readFile(db);
    const profile=await openProfile(file);
    try {
      expect(await profile.call('read_rows',{connection:'example',table:'public_data',limit:1,page:2})).toMatchObject({
        rows:[{id:2,n:'002'}],page:2});
      const schema=await profile.call('describe_table',{connection:'example',table:'public_data'});
      const args={connection:'example',table:'totals'};
      await expect(profile.call('summarize_table',args)).resolves.toEqual({total:'2',columns:[{name:'n',nonNull:'2',nulls:'0'}]});
      for (const name of ['read_rows','describe_table','execute_sql']) await expect(profile.call(name,args)).rejects.toThrow();
      await expect(profile.call('summarize_table',{...args,where:'1=1'})).rejects.toThrow();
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
      await save({...record,tables:[record.tables[1]]});
      expect(await dispatchMcp(profile,req)).toMatchObject({result:{isError:true}});
    } finally {await profile.close();}
    await expect(profile.call('list_connections',{})).rejects.toThrow(/结束/);
    await save({...record,id:'constructor'});
    const reopened=await openProfile(file);
    try {
      expect((await reopened.doctor()).ok).toBe(true);
      expect(await reopened.call('read_rows',{connection:'constructor',table:'public_data'})).toMatchObject({page:1});
    } finally {await reopened.close();}
    expect(await readFile(db)).toEqual(before);
    const grant={sync:null,id:'reader',tokenSha256:'a'.repeat(64),expiresAt:'2030-01-01T00:00:00.000Z',
      tables:[{connection:'example',table:'metadata',operations:['schema']}]};
    const sync={workspace:'qa-reader',targets:['https://dav.example.test/a.zip'],sources:['example']};
    await save(record,[{...grant,sync}]);
    const enabled=await openProfile(file);
    try {
      const [policy]=await enabled.currentWebGrants();
      const source=enabled.syncSource(policy,'example');
      expect(source).toMatchObject({name:'example',readOnly:true,type:'sqlite'});
      expect(JSON.stringify(source)).not.toMatch(/"password":|read\.sqlite|sqlite\.cbp/);
      expect(()=>enabled.syncSource(policy,'other')).toThrow();
      expect(()=>enabled.syncSource({...policy,sync:null},'example')).toThrow();
    } finally {await enabled.close();}
    await writeFile(file,JSON.stringify({schemaVersion:2,connections:[record],webGrants:[]}));
    await expect(openProfile(file)).rejects.toThrow();
    for (const webGrants of [[grant,grant],
      [{...grant,sync:undefined}],[{...grant,sync:{...sync,workspace:'../other'}}],
      [{...grant,sync:{...sync,sources:['hidden']}}],[{...grant,sync:{...sync,targets:[]}}],
      [{...grant,sync:{...sync,targets:['http://dav.example.test/a.zip']}}],
      [{...grant,sync},{...grant,sync,id:'second',tokenSha256:'c'.repeat(64)}],[{...grant,expiresAt:'never'}],[{...grant,token:'plaintext'}],
      [{...grant,tables:[{...grant.tables[0],operations:['rows']}]}],[{...grant,tables:[{...grant.tables[0],connection:'other'}]}]]) {
      await save(record,webGrants);
      const original=await readFile(file);
      await expect(openProfile(file)).rejects.toThrow();
      expect(await readFile(file)).toEqual(original);
    }
    await writeFile(file,JSON.stringify({schemaVersion:1,connections:[record]}));
    await expect(openProfile(file)).rejects.toThrow();
    for(const invalid of [{password:'forbidden'},{sha256:'0'.repeat(64)},{readOnly:false},{tables:[]},
      {tables:[{...record.tables[0],rows:true}]},{tables:[{...record.tables[0],operations:[]}]},
      {tables:[{...record.tables[0],operations:['write']}]},{file:'missing.sqlite'}]) {
      await save({...record,...invalid});
      await expect(openProfile(file)).rejects.toThrow();
    }
  } finally {await registry.disconnectAll();await rm(dir,{recursive:true,force:true});}
});

it('readiness rechecks policy without opening a database, touching idle time or exposing grant details',async()=>{
  vi.useFakeTimers();
  try{
    const token=randomBytes(32).toString('hex');
    const grant={sync:null,id:'reader',tokenSha256:createHash('sha256').update(token).digest('hex'),
      expiresAt:new Date(Date.now()+3600000).toISOString(),
      tables:[{connection:'one',table:'items',operations:['summary' as const]}]};
    const read=vi.fn(async()=>[grant]);
    const sessions=new WebSessions({currentWebGrants:read});
    const user=(await sessions.login(token))!;
    vi.advanceTimersByTime(540000);
    expect(await sessions.ready()).toBe(true);
    vi.advanceTimersByTime(61000);
    expect(await sessions.check(user.session)).toBeUndefined();
    const next=(await sessions.login(token))!;
    read.mockRejectedValueOnce(Error('sensitive path'));
    expect(await sessions.ready()).toBe(false);
    expect(await sessions.check(next.session)).toBeUndefined();
    read.mockResolvedValueOnce([]);
    expect(await sessions.ready()).toBe(true);
    expect((await sessions.login(token))!.session).not.toBe(user.session);
  }finally{vi.useRealTimers();}
});

it('expires Web grants and idle sessions, invalidates a changed scope, and fails closed on reload errors',async()=>{
  vi.useFakeTimers();
  try {
    const token=randomBytes(32).toString('hex');
    const grant={sync:null,id:'analyst',expiresAt:new Date(Date.now()+1_800_000).toISOString(),
      tokenSha256:createHash('sha256').update(token).digest('hex'),
      tables:[{connection:'a',table:'orders',operations:['summary' as const]}]};
    const read=vi.fn(async()=>[grant]);
    const sessions=new WebSessions({currentWebGrants:read});
    expect(await sessions.login('wrong')).toBeUndefined();
    const a=(await sessions.login(token))!,b=(await sessions.login(token))!;
    expect(a.session).not.toBe(b.session);
    expect(await sessions.check(token)).toBeUndefined();
    const first=sessions.signal(a.session)!;
    expect(a.sync).toBe(false);
    sessions.logout(a.session);
    expect(first.aborted).toBe(true);
    expect(await sessions.check(a.session)).toBeUndefined();
    vi.advanceTimersByTime(599999);
    expect(await sessions.check(b.session)).toEqual(grant);
    vi.advanceTimersByTime(1);
    expect(await sessions.check(b.session)).toBeUndefined();
    const c=(await sessions.login(token))!;
    read.mockResolvedValueOnce([{...grant,tables:[{...grant.tables[0],table:'other'}]}]);
    expect(await sessions.check(c.session)).toBeUndefined();
    expect(await sessions.check(c.session)).toBeUndefined();
    const d=(await sessions.login(token))!;
    read.mockRejectedValueOnce(Error('invalid'));
    expect(await sessions.check(d.session)).toBeUndefined();
    expect(await sessions.check(d.session)).toBeUndefined();
    const e=(await sessions.login(token))!;
    const f=(await sessions.login(token))!;
    const lateResult=await sessions.read(f.session,async()=>{
      read.mockResolvedValueOnce([]);
      return 'sensitive result';
    });
    expect(lateResult).toBeUndefined();
    const never=vi.fn(async()=>true);
    expect(await sessions.read(f.session,never)).toBeUndefined();
    expect(never).not.toHaveBeenCalled();
    expect(await sessions.check(e.session)).toBeUndefined();
    const g=(await sessions.login(token))!;
    vi.advanceTimersByTime(1200000);
    expect(await sessions.check(g.session)).toBeUndefined();
    expect(await sessions.login(token)).toBeUndefined();
  } finally {vi.useRealTimers();}
});
