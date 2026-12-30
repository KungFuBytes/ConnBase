import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionConfig } from '../../src/shared/types/connection';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { SchemaDeployments } from '../../plugins/workbenches/data/src/main/ipc/schemaDeployment';
import { deploymentSteps,type SchemaDeploymentRequest } from '../../src/shared/types/schemaDeployment';
import { IoJobs } from '../../src/main/io/jobs';
import { TransferBatches } from '../../plugins/workbenches/data/src/main/io/transferBatch';
import type { TransferBatchRequest,TransferItem } from '../../src/shared/types/transfer';

// Called only inside exercise's fresh, disposable driver profile and databases.
export async function checkCycle(registry:ConnectionRegistry,config:ConnectionConfig,emptyStaff:boolean) {
  const sqlite=config.type==='sqlite',pg=config.type==='postgresql',mysql=config.type==='mysql';
  if(config.host!=='127.0.0.1'||config.id!=='isolated'||config.env!=='local'||!config.filePath)throw Error();
  const destination={...config,id:'cycle-target',database:mysql?'fk_target':config.database,filePath:config.filePath+'.cycle.sqlite'};
  const connected=await registry.connect(destination);
  expect(connected.status,connected.error).toBe('connected');
  const from=registry.getSqlAdapter(config.id),to=registry.getSqlAdapter(destination.id);
  expect(to.capabilities?.['sql.schema-cycle']).toBeTypeOf('function');
  const query=async(sql:string,target=false)=>{
    const result=await (target?to:from).executeQuery(sql,(target?destination:config).database??'main');
    expect(result.hasError,result.results[0]?.error).toBe(false);
    return result.results[0].rows;
  };
  const target=(sql:string)=>query(sql,true);
  const ns=pg?'store.':'';
  const names=mysql?['staff_员工','teams_部门']:['staff_copy','teams_copy'];
  const pairs=['staff','teams'].map((table,i)=>({mode:'create' as const,
    source:{connectionId:config.id,database:config.database??'main',table,...(pg?{schema:'public'}:{})},
    target:{connectionId:destination.id,database:destination.database??'main',table:names[i],...(pg?{schema:'store'}:{})},
  }));
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:()=>{}}) as unknown as WebContents;
  const prompts:string[]=[];
  let mutate:(()=>Promise<void>)|undefined,receipt='';
  const host=new SchemaDeployments(registry,async(_id,scope)=>{
    prompts.push(scope.table!);
    if(prompts.length===2)await mutate?.();
    return true;
  },async read=>{receipt=read();return true;});
  const run=(request:SchemaDeploymentRequest)=>host.run(owner,request,1,()=>{});
  const preview=()=>run({action:'preview',requestId:randomUUID(),pairs});
  const plan=async()=>{
    const result=await preview();
    if(result.kind!=='preview')throw Error(JSON.stringify(result));
    const {tables,token}=result.plan;
    expect(tables.map(t=>t.cycle)).toEqual([names,names]);
    const steps=deploymentSteps(tables).map(r=>r.step);
    expect(steps.map(s=>s.kind)).toEqual(sqlite?['table','table']:['table','table','foreign-keys','foreign-keys']);
    expect(steps.slice(0,2).every(s=>s.sql.includes('FOREIGN KEY')===sqlite)).toBe(true);
    expect(steps.slice(2).every(s=>/^ALTER TABLE .*ADD CONSTRAINT .* FOREIGN KEY .* REFERENCES /.test(s.sql))).toBe(true);
    return {action:'apply' as const,requestId:randomUUID(),token,confirmTables:names,selected:steps.map(s=>s.id)};
  };
  const objects=()=>target(pg?"SELECT tablename AS obj FROM pg_tables WHERE schemaname='store' ORDER BY 1":
    sqlite?"SELECT name AS obj FROM sqlite_schema WHERE type='table' ORDER BY 1":
    "SELECT TABLE_NAME AS obj FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY 1");
  try {
    if(pg) await target('CREATE SCHEMA store');
    const lead='CONSTRAINT fk_lead FOREIGN KEY (lead_id) REFERENCES staff (id) ON DELETE SET NULL ON UPDATE RESTRICT';
    await query('CREATE TABLE teams (id INTEGER PRIMARY KEY, lead_id INTEGER'+(sqlite?', '+lead:'')+')');
    await query('CREATE TABLE staff (id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL, '+
      'CONSTRAINT fk_team FOREIGN KEY (team_id) REFERENCES teams (id) ON DELETE RESTRICT ON UPDATE CASCADE)');
    if(!sqlite)await query('ALTER TABLE teams ADD '+lead);
    if(!mysql)await query('CREATE INDEX ix_staff_team ON staff (team_id)');
    await query('INSERT INTO teams VALUES (1,NULL)');
    if(!emptyStaff){
      await query('INSERT INTO staff VALUES (2,1)');
      await query('INSERT INTO teams VALUES (3,2)');
    }
    const before=sqlite?await readFile(config.filePath):undefined;
    const first=await plan();
    expect(await objects()).toEqual([]);
    expect(await run({...first,selected:first.selected.slice(0,sqlite?1:2)})).toMatchObject({kind:'error'});
    expect(prompts).toHaveLength(0);
    if(!sqlite) {
      const p=await plan();
      expect(await run({...p,selected:[p.selected[0],p.selected[2],p.selected[1],p.selected[3]]})).toMatchObject({kind:'error'});
      expect(prompts).toHaveLength(0);
    }
    // Another session claims the second name after review. Do not create even the first table.
    mutate=async()=>{await target('CREATE TABLE '+ns+names[1]+' (retained INTEGER)');};
    expect(await run(await plan())).toMatchObject({kind:'error'});
    expect(await objects()).toEqual([{obj:names[1]}]);
    await target('DROP TABLE '+ns+names[1]);
    mutate=undefined;
    prompts.length=0;
    const done=await run(await plan());
    if(done.kind!=='report')throw Error(JSON.stringify(done));
    const {report}=done;
    expect(prompts).toEqual(names.map(name=>ns+name));
    expect(report.steps.map(s=>[s.targetTable,s.status])).toEqual((sqlite?names:[...names,...names]).map(n=>[n,'applied']));
    expect(report.transferReady).toBe(true);
    expect(await objects()).toEqual(names.map(obj=>({obj})));
    for(const name of names)expect(await target('SELECT * FROM '+ns+name)).toEqual([]);
    expect(await preview()).toMatchObject({kind:'error'});
    await run({action:'export',reportToken:report.reportToken});
    expect(JSON.parse(receipt).steps).toEqual(report.steps);
    expect(receipt).not.toMatch(/statement|CREATE TABLE|ALTER TABLE|expected|identity|token|cycle-target/i);
    // A referenced target with cascading updates accepts insert-only work, never UPDATE or UPSERT.
    const inspect=to.capabilities!['sql.verified-batch']!;
    for(const mode of ['update','upsert'] as const){
      const tables=pairs.map(({target},i)=>({database:target.database,schema:target.schema,table:target.table,
        mode,keys:['id'],fields:['id',i?'lead_id':'team_id']}));
      await expect(inspect(tables,{action:'inspect'},new AbortController().signal)).rejects.toThrow(/级联/);
    }
    const jobs=new IoJobs();
    const batches=new TransferBatches(registry,undefined,(win,key,items)=>host.createdTransfer(win,()=>1,key,items),
      undefined,()=>1,()=>{
        const a=statSync(config.filePath!,{bigint:true}),b=statSync(destination.filePath,{bigint:true});
        return a.dev===b.dev && a.ino===b.ino;
      });
    const transfer=(request:TransferBatchRequest)=>jobs.run(owner,request.requestId,job=>batches.run(owner,request,job,()=>{}));
    const items:TransferItem[]=pairs.map(({source,target},i)=>({mode:'append',source,target,
      mapping:['id',i?'lead_id':'team_id'].map(column=>({source:column,target:column}))}));
    const start={action:'preview-created' as const,reportToken:report.reportToken,items};
    expect(await transfer({...start,items:[items[0]],requestId:randomUUID()})).toMatchObject({kind:'error'});
    expect(await transfer({...start,requestId:randomUUID()})).toMatchObject({kind:'error'});
    const batch=await transfer({...start,atomic:true,requestId:randomUUID()});
    if(batch.kind!=='preview')throw Error(JSON.stringify(batch));
    expect(batch.preview.atomic?.first.map(step=>step.table)).toEqual(emptyStaff?[names[1]]:[names[1],names[0],names[1]]);
    const totals=emptyStaff?[0,1]:[1,2];
    expect(batch.preview.tables.map(t=>t.total)).toEqual(totals);
    expect(await transfer({action:'apply',confirmTables:names,token:batch.preview.token,atomic:true,requestId:randomUUID()}))
      .toMatchObject({kind:'report',report:{atomic:true,checks:totals.map(verifiedRows=>({status:'committed',verifiedRows}))}});
    // Run rejected writes after consuming the receipt. A SQLite write attempt can invalidate the session generation.
    for(const name of names){
      const bad=await to.executeQuery('INSERT INTO '+ns+name+' VALUES (99,98)',destination.database??'main');
      expect(bad.hasError).toBe(true);
    }
    for(const [index,table] of ['staff','teams'].entries())expect(await target('SELECT * FROM '+ns+names[index]+' ORDER BY id'))
      .toEqual(await query('SELECT * FROM '+table+' ORDER BY id'));
    if(sqlite)expect(await readFile(config.filePath)).toEqual(before);
  } finally {owner.emit('destroyed');}
}
