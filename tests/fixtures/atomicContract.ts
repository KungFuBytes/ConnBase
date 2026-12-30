import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionConfig } from '../../src/shared/types/connection';
import type { IoProgress, TransferBatchRequest, TransferItem, TransferMode } from '../../src/shared/types/transfer';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { IoJobs } from '../../src/main/io/jobs';
import { TransferBatches } from '../../plugins/workbenches/data/src/main/io/transferBatch';

// Both connections live inside exercise's private database or disposable SQLite directory.
export async function checkAtomicBatch(registry:ConnectionRegistry,config:ConnectionConfig) {
  const sqlite=config.type==='sqlite';
  if (sqlite && !config.filePath) throw Error('Expected a disposable SQLite path');
  const other={...config,id:'atomic-target',filePath:config.filePath+'.atomic.sqlite'};
  const connect=async()=>{
    const state=await registry.connect(other);
    expect(state.status,state.error).toBe('connected');
    expect(registry.getSqlAdapter(other.id).capabilities?.['sql.verified-batch']).toBeTypeOf('function');
  };
  await connect();
  const database=config.database??'main';
  const table=(connectionId:string,table:string)=>({connectionId,database,table,
    ...(config.type==='postgresql'?{schema:'public'}:{})});
  const query=async(id:string,sql:string)=>{
    const result=await registry.getSqlAdapter(id).executeQuery(sql,database);
    expect(result.hasError,result.results[0]?.error).toBe(false);
    return result.results[0].rows;
  };
  const source=(sql:string)=>query(config.id,sql);
  const target=(sql:string)=>query(other.id,sql);
  const inspect=async()=>({
    departments:await target('SELECT id,leader_id,label FROM cb_atomic_dept ORDER BY id'),
    staff:await target('SELECT id,dept_id,label FROM cb_atomic_staff ORDER BY id'),
  });
  const input=(staff:TransferMode='append',departments:TransferMode='append'):TransferItem[]=>[
    {mode:staff,source:table(config.id,'cb_source_staff'),target:table(other.id,'cb_atomic_staff'),
      mapping:[{source:'id',target:'id'},{source:'dept_id',target:'dept_id'},{source:'title',target:'label'}]},
    {mode:departments,source:table(config.id,'cb_source_dept'),target:table(other.id,'cb_atomic_dept'),
      mapping:[{source:'id',target:'id'},{source:'leader_id',target:'leader_id'},{source:'title',target:'label'}]},
  ];
  const confirmTables=input().map(item=>item.target.table);
  const jobs=new IoJobs(),progress:IoProgress[]=[];
  let cancel=false,drift=false;
  let afterApproval:(()=>Promise<void>)|undefined;
  const approved:string[]=[];
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:(_channel:string,event:IoProgress)=>{
    progress.push(event);
    if (cancel && event.phase==='write' && event.rows>0) jobs.cancel(owner,event.requestId);
  }}) as unknown as WebContents;
  const paths=new Map([[config.id,config.filePath],[other.id,other.filePath]]);
  const sameFile=(left:string,right:string)=>{
    const info=(id:string)=>statSync(paths.get(id)!,{bigint:true});
    const a=info(left),b=info(right);
    return a.dev===b.dev && a.ino===b.ino;
  };
  const batches=new TransferBatches(registry,async selected=>{
    approved.push(selected.table);
    // During the second approval change a row matched by the first table's update.
    // The network cases commit from an independent connection.
    if (drift && approved.length===2) {
      await query(sqlite?other.id:config.id,"UPDATE cb_atomic_staff SET label='concurrent' WHERE id=2");
    }
    if (afterApproval && approved.length===2) await afterApproval();
  },undefined,undefined,undefined,sqlite?sameFile:undefined);
  const run=(req:TransferBatchRequest)=>jobs.run(owner,req.requestId,job=>batches.run(owner,req,job,()=>{}));
  const preview=(items=input())=>run({action:'preview',requestId:randomUUID(),items,atomic:true});
  const plan=async(items=input())=>{
    const result=await preview(items);
    if (result.kind!=='preview') throw Error('Expected atomic preview: '+JSON.stringify(result));
    expect(result.preview.tables.map(t=>t.targetTable)).toEqual(items.map(item=>item.target.table));
    expect(result.preview.atomic).toBeDefined();
    return result.preview;
  };
  const apply=(token:string,tables=confirmTables)=>{
    progress.length=0;
    approved.length=0;
    return run({action:'apply',requestId:randomUUID(),token,confirmTables:tables,atomic:true});
  };
  const execute=async(token:string,status:'failed'|'committed'|'stopped')=>{
    const result=await apply(token);
    if (result.kind!=='report') throw Error('Expected atomic report: '+JSON.stringify(result));
    expect(result.report.atomic).toBe(true);
    if (status==='failed') {
      expect(result.report.failure).toMatchObject({index:1,message:expect.stringContaining('唯一')});
      expect(JSON.stringify(result.report.failure)).not.toContain('private-');
    } else expect(result.report.failure).toBeUndefined();
    expect(result.report.checks.map(c=>c.targetTable)).toEqual(confirmTables);
    expect(result.report.checks.map(c=>c.status)).toEqual([status,status]);
    expect(approved).toEqual(confirmTables);
    expect(progress.filter(e=>e.phase==='commit')).toHaveLength(status==='committed'?1:0);
    expect(batches.exportJson(owner,result.report.reportToken)).not.toContain('private-');
    return result.report.checks;
  };
  const writes=()=>progress.filter(e=>e.phase==='write' && e.rows>0).map(e=>[e.tableIndex,e.rows]);
  try {
    await source('CREATE TABLE cb_source_dept (id INT PRIMARY KEY, leader_id INT, title VARCHAR(60) NOT NULL)');
    await source('CREATE TABLE cb_source_staff (id INT PRIMARY KEY, dept_id INT NOT NULL, title VARCHAR(60) NOT NULL)');
    const leader='CONSTRAINT cb_to_leader FOREIGN KEY (leader_id) REFERENCES cb_atomic_staff(id)';
    await target('CREATE TABLE cb_atomic_dept (id INT PRIMARY KEY, leader_id INT, label VARCHAR(60) NOT NULL UNIQUE'+
      (sqlite?', '+leader:'')+')');
    await target('CREATE TABLE cb_atomic_staff (id INT PRIMARY KEY, dept_id INT NOT NULL, label VARCHAR(60) NOT NULL,'+
      'CONSTRAINT cb_to_dept FOREIGN KEY (dept_id) REFERENCES cb_atomic_dept(id))');
    if (!sqlite) await target('ALTER TABLE cb_atomic_dept ADD '+leader);
    await target("INSERT INTO cb_atomic_dept VALUES (90,NULL,'private-kept')");
    await source("INSERT INTO cb_source_staff VALUES (2,1,'private-employee')");
    await source("INSERT INTO cb_source_dept VALUES (1,2,'private-one'),(3,2,'private-kept')");
    const retained={id:90,leader_id:null,label:'private-kept'};
    const original={departments:[retained],staff:[]};
    const originalBytes=sqlite?await readFile(other.filePath):undefined;
    // Neither new row in a real cycle has a valid first write.
    expect(await preview()).toMatchObject({kind:'error',message:expect.stringContaining('循环')});
    expect(approved).toHaveLength(0);
    expect(await inspect()).toEqual(original);

    // The schema graph is still cyclic. Only dept 1 → employee 2 → dept 3 is viable.
    await source('UPDATE cb_source_dept SET leader_id=NULL WHERE id=1');
    if (config.type==='postgresql') {
      // Even this fixture's superuser can see the rows. The catalog policy still disqualifies the source.
      await source('ALTER TABLE cb_source_dept ENABLE ROW LEVEL SECURITY');
      try {
        expect(await preview()).toMatchObject({kind:'error',message:expect.stringContaining('来源')});
        expect(approved).toEqual([]);
        expect(await inspect()).toEqual(original);
      } finally {await source('ALTER TABLE cb_source_dept DISABLE ROW LEVEL SECURITY');}
    }
    const conflict=await plan();
    expect(conflict.atomic).toEqual({segments:3,first:[
      {table:'cb_atomic_dept',rows:1},{table:'cb_atomic_staff',rows:1},{table:'cb_atomic_dept',rows:1},
    ]});
    expect(await inspect()).toEqual(original);
    // The last INSERT conflicts with the retained unique label. Earlier writes were verified, never committed.
    await execute(conflict.token,'failed');
    expect(writes()).toEqual([[1,1],[0,1]]);
    expect(await inspect()).toEqual(original);
    if (sqlite) expect(await readFile(other.filePath)).toEqual(originalBytes);

    await source("UPDATE cb_source_dept SET title='private-three' WHERE id=3");
    cancel=true;
    await execute((await plan()).token,'stopped');
    cancel=false;
    expect(writes()).toEqual([[1,1]]);
    expect(await inspect()).toEqual(original);
    if (sqlite) expect(await readFile(other.filePath)).toEqual(originalBytes);

    const committed=await execute((await plan()).token,'committed');
    expect(committed.map(c=>c.verifiedRows)).toEqual([1,2]);
    expect(writes()).toEqual([[1,1],[0,1],[1,2]]);
    const one={id:1,leader_id:null,label:'private-one'},three={id:3,leader_id:2,label:'private-three'};
    const staff={id:2,dept_id:1,label:'private-employee'};
    expect(await inspect()).toEqual({departments:[one,three,retained],staff:[staff]});

    await source("UPDATE cb_source_staff SET title='private-staff-new' WHERE id=2");
    await source("UPDATE cb_source_dept SET title='private-three-new' WHERE id=3");
    await source("INSERT INTO cb_source_dept VALUES (4,2,'private-four')");
    const mixed=input('update','upsert');
    const changing=await plan(mixed);
    drift=true;
    expect(await apply(changing.token)).toMatchObject({kind:'error',beforeWrite:true});
    drift=false;
    expect(approved).toEqual(confirmTables);
    expect(writes()).toEqual([]);
    expect(await inspect()).toEqual({departments:[one,three,retained],staff:[{...staff,label:'concurrent'}]});

    const merged=await execute((await plan(mixed)).token,'committed');
    expect(merged).toMatchObject([
      {counts:{update:1},verifiedRows:1},{counts:{insert:1,update:1,unchanged:1},verifiedRows:2},
    ]);
    const result={departments:[one,{...three,label:'private-three-new'},
      {id:4,leader_id:2,label:'private-four'},retained],staff:[{...staff,label:'private-staff-new'}]};
    expect(await inspect()).toEqual(result);
    // Existing dept 4 → new employee 5 → new dept 6.
    // A changed label on an already present primary key must be skipped.
    await source("UPDATE cb_source_staff SET title='private-do-not-overwrite' WHERE id=2");
    await source("INSERT INTO cb_source_staff VALUES (5,4,'private-five')");
    await source("INSERT INTO cb_source_dept VALUES (6,5,'private-six')");
    const skipped=await execute((await plan(input('skip','skip'))).token,'committed');
    expect(skipped).toMatchObject([
      {counts:{skip:1,insert:1},verifiedRows:1},{counts:{skip:3,insert:1},verifiedRows:1},
    ]);
    const persisted={departments:[...result.departments.slice(0,3),{id:6,leader_id:5,label:'private-six'},retained],
      staff:[...result.staff,{id:5,dept_id:4,label:'private-five'}]};
    expect(await inspect()).toEqual(persisted);
    // Reconnect to read the persisted state rather than a cached SQLite connection.
    await registry.disconnect(other.id);
    await connect();
    expect(await inspect()).toEqual(persisted);

    // A replacement object can have exactly the same name, columns, keys and empty contents.
    // Recreate the second target only. No row may reach the first target under the old approval.
    const names=['cb_fresh_staff','cb_fresh_dept'];
    const fresh=input().map((item,index)=>({...item,target:table(other.id,names[index])}));
    const deptDDL='CREATE TABLE cb_fresh_dept (id INT PRIMARY KEY, leader_id INT, label VARCHAR(60) NOT NULL)';
    await target('CREATE TABLE cb_fresh_staff (id INT PRIMARY KEY, dept_id INT NOT NULL, label VARCHAR(60) NOT NULL)');
    await target(deptDDL);
    const old=await plan(fresh);
    await target('DROP TABLE cb_fresh_dept');
    await target(deptDDL);
    const recreatedBytes=sqlite?await readFile(other.filePath):undefined;
    expect(await apply(old.token,names)).toMatchObject({kind:'error',beforeWrite:true});
    expect(approved).toEqual([]);
    expect(writes()).toEqual([]);
    expect(progress.some(e=>e.phase==='commit')).toBe(false);
    for(const name of names) expect(await target('SELECT * FROM '+name)).toEqual([]);
    if(sqlite)expect(await readFile(other.filePath)).toEqual(recreatedBytes);
    // The table can also be replaced *after* the read-only identity check.
    // This must be rejected inside the same transaction that would do the writes.
    const between=await plan(fresh);
    let swapped=false;
    afterApproval=async()=>{
      const session=sqlite?other.id:config.id;
      await query(session,'DROP TABLE cb_fresh_dept');
      await query(session,deptDDL);
      swapped=true;
    };
    try {
      expect(await apply(between.token,names)).toMatchObject({kind:'error',beforeWrite:true,
        message:expect.stringContaining('目标表身份')});
    } finally {afterApproval=undefined;}
    expect(swapped).toBe(true);
    expect(approved).toEqual(names);
    expect(writes()).toEqual([]);
    for (const name of names) expect(await target('SELECT * FROM '+name)).toEqual([]);
    const renewed=await plan(fresh);
    expect(renewed.token).not.toBe(old.token);
    expect(await apply(renewed.token,names)).toMatchObject({kind:'report',report:{atomic:true,checks:[
      {targetTable:names[0],status:'committed',verifiedRows:2},
      {targetTable:names[1],status:'committed',verifiedRows:4},
    ]}});
    expect(await target('SELECT * FROM cb_fresh_staff ORDER BY id'))
      .toEqual(await source('SELECT id,dept_id,title AS label FROM cb_source_staff ORDER BY id'));
    expect(await target('SELECT * FROM cb_fresh_dept ORDER BY id'))
      .toEqual(await source('SELECT id,leader_id,title AS label FROM cb_source_dept ORDER BY id'));
    expect(await inspect()).toEqual(persisted);

    // Cross two real aliases. The same primary key exists in each source and
    // neither item by itself has matching source and target names.
    const pair=['cb_overlap_a','cb_overlap_b'];
    for(const name of pair) {
      await source('CREATE TABLE '+name+' (id INT PRIMARY KEY, label VARCHAR(60) NOT NULL)');
      await source("INSERT INTO "+name+" VALUES (1,'"+name+"')");
    }
    const alias=sqlite?'atomic-file-alias':other.id;
    if (sqlite) {
      paths.set(alias,config.filePath);
      const state=await registry.connect({...config,id:alias});
      expect(state.status,state.error).toBe('connected');
      expect(sameFile(config.id,alias)).toBe(true);
    }
    const overlap:TransferItem[]=pair.map((name,index)=>({
      mode:'update',source:table(config.id,name),target:table(alias,pair[1-index]),
      mapping:['id','label'].map(field=>({source:field,target:field})),
    }));
    const bytes=sqlite?await readFile(config.filePath!):undefined;
    approved.length=0;
    progress.length=0;
    expect(await preview(overlap)).toMatchObject({kind:'error',message:expect.stringContaining('来源与目标')});
    expect(approved).toEqual([]);
    expect(writes()).toEqual([]);
    for(const name of pair) for(const id of [config.id,alias])
      expect(await query(id,'SELECT * FROM '+name)).toEqual([{id:1,label:name}]);
    if(sqlite)expect(await readFile(config.filePath!)).toEqual(bytes);
  } finally {owner.emit('destroyed');}
}
