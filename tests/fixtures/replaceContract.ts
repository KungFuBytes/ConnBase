import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { expect, vi } from 'vitest';
import type { ConnectionConfig } from '../../src/shared/types/connection';
import type { ReplaceRequest,TransferTable } from '../../src/shared/types/transfer';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { IoJobs } from '../../src/main/io/jobs';
import { TableReplacements } from '../../plugins/workbenches/data/src/main/io/tableReplacement';

// Only the disposable servers/files set up by connectorPacks.test.ts.
export async function checkReplacement(registry:ConnectionRegistry,config:ConnectionConfig) {
  const other={...config,id:'replace-destination',filePath:config.filePath+'.copy.sqlite'};
  const connected=await registry.connect(other);
  expect(connected.status,connected.error).toBe('connected');
  const table=(connectionId:string,name:string):TransferTable=>({connectionId,table:name,
    database:config.database??'main',...(config.type==='postgresql'?{schema:'public'}:{})});
  const source=table(config.id,'cb_replace_source'),target=table(other.id,'cb_replace_target');
  const mapping=[{source:'code',target:'id'},{source:'title',target:'label'}];
  const query=async(t:TransferTable,sql:string,signal?:AbortSignal)=>{
    const result=await registry.getSqlAdapter(t.connectionId).executeQuery(sql,t.database,signal);
    expect(result.hasError,result.results[0]?.error).toBe(false);
    return result.results[0].rows;
  };
  const read=()=>query(target,'SELECT * FROM cb_replace_target ORDER BY id');
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:()=>{}}) as unknown as WebContents;
  const jobs=new IoJobs(),manager=new TableReplacements(registry,async()=>{});
  const run=(req:ReplaceRequest)=>jobs.run(owner,req.requestId,job=>manager.run(owner,req,job,()=>{},0));
  const preview=()=>run({action:'preview',requestId:randomUUID(),source,target,mapping});
  const apply=(token:string)=>run({action:'apply',token,confirmTable:target.table,confirmRows:2,requestId:randomUUID()});
  const plan=async()=>{
    const p=await preview();
    if(p.kind!=='preview')throw Error('Expected whole table preview: '+JSON.stringify(p));
    expect(p).toMatchObject({before:2,after:257,fields:['id','label'],keys:['id']});
    return p.token;
  };
  try {
    await query(source,'CREATE TABLE cb_replace_source (code INT PRIMARY KEY, title VARCHAR(60) NOT NULL)');
    await query(target,'CREATE TABLE cb_replace_target (id INT PRIMARY KEY, label VARCHAR(60) NOT NULL UNIQUE)');
    await query(target,"INSERT INTO cb_replace_target VALUES (1,'old'),(900,'only-in-target')");
    const original=await read();
    expect(await preview()).toMatchObject({kind:'error',message:expect.stringContaining('为空')});
    expect(await read()).toEqual(original);
    const rows=Array.from({length:257},(_,i)=>({id:i+1,label:'item-'+(i+1)}));
    const values=rows.map(r=>"("+r.id+",'"+(r.id===257?rows[0].label:r.label)+"')").join(',');
    await query(source,'INSERT INTO cb_replace_source VALUES '+values);
    if (config.type==='postgresql'||config.type==='mysql') {
      const alias=await run({action:'preview',requestId:randomUUID(),source:{...target,connectionId:config.id},
        target,mapping:['id','label'].map(name=>({source:name,target:name}))});
      expect(alias).toMatchObject({kind:'error',message:expect.stringContaining('同一张表')});
    }
    if (config.type==='postgresql') {
      await query(source,'ALTER TABLE cb_replace_source ENABLE ROW LEVEL SECURITY');
      try {
        expect(await preview()).toMatchObject({kind:'error',message:expect.stringContaining('来源')});
      } finally {await query(source,'ALTER TABLE cb_replace_source DISABLE ROW LEVEL SECURITY');}
      expect(await read()).toEqual(original);
    }

    // The first 256 rows can be inserted. The last violates a unique key.
    const conflicting=await plan();
    expect(await read()).toEqual(original);
    const blocked=await apply(conflicting);
    expect(blocked).toMatchObject({kind:'error',message:expect.stringContaining('唯一')});
    expect(JSON.stringify(blocked)).not.toContain('item-1');
    expect(await read()).toEqual(original);
    await query(source,"UPDATE cb_replace_source SET title='item-257' WHERE code=257");
    const changed=await plan();
    await query(target,"UPDATE cb_replace_target SET label='concurrent' WHERE id=900");
    expect(await apply(changed)).toMatchObject({kind:'error',message:expect.stringContaining('已变化')});
    expect(await read()).toEqual([{id:1,label:'old'},{id:900,label:'concurrent'}]);
    const confirmed=await plan();
    expect(await apply(confirmed)).toEqual({kind:'done',deleted:2,inserted:257});
    expect(await read()).toEqual(rows);
    expect(await apply(confirmed)).toMatchObject({kind:'error'});
    if(config.type==='mysql'||config.type==='postgresql') {
      // A new key above the current maximum exercises the final InnoDB gap and PostgreSQL's table lock.
      await query(target,"UPDATE cb_replace_target SET label='before-lock' WHERE id=1");
      const waitSql=config.type==='mysql'?
        "SELECT DISTINCT w.REQUESTING_THREAD_ID AS waiter,w.BLOCKING_THREAD_ID AS blocker "+
        "FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l "+
        "ON l.ENGINE=w.ENGINE AND l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID "+
        "WHERE l.OBJECT_SCHEMA=DATABASE() AND l.OBJECT_NAME='cb_replace_target' AND l.INDEX_NAME='PRIMARY' "+
        "AND l.LOCK_STATUS='WAITING' AND l.LOCK_MODE LIKE '%INSERT_INTENTION%'":
        "SELECT w.pid AS waiter,b.pid AS blocker FROM pg_catalog.pg_locks w JOIN pg_catalog.pg_locks b "+
        "ON b.database=w.database AND b.relation=w.relation AND b.pid=ANY(pg_catalog.pg_blocking_pids(w.pid)) "+
        "JOIN pg_catalog.pg_class c ON c.oid=w.relation WHERE c.relname='cb_replace_target' "+
        "AND NOT w.granted AND w.mode='RowExclusiveLock' AND b.granted AND b.mode='AccessExclusiveLock'";
      const replace=registry.getSqlAdapter(target.connectionId).capabilities!['sql.verified-replace']!;
      const begin=registry.getSqlAdapter(source.connectionId).capabilities!['sql.manual-transaction']!;
      const writer=await begin(target.database);
      const abort=new AbortController(),verified=vi.fn();
      const timer=setTimeout(()=>abort.abort(),15000);
      let pending:ReturnType<typeof writer.execute>|undefined;
      try {
        await replace({database:target.database,schema:target.schema,table:target.table,
          fields:['id','label'],keys:['id'],preview:false},async({rows:before})=>{
          expect(before).toEqual([{id:1,label:'before-lock'},...rows.slice(1)]);
          pending=writer.execute("INSERT INTO cb_replace_target VALUES (901,'after-lock')",abort.signal);
          await vi.waitFor(async()=>{
            const waits=await query(target,waitSql,abort.signal);
            expect(waits).toHaveLength(1);
            expect(Number(waits[0].waiter)).toBeGreaterThan(0);
            expect(Number(waits[0].blocker)).toBeGreaterThan(0);
            expect(waits[0].waiter).not.toEqual(waits[0].blocker);
          },{timeout:6000,interval:100});
          return rows;
        },verified,abort.signal);
        expect(verified).toHaveBeenCalledOnce();
        const inserted=await pending;
        expect(inserted?.hasError,inserted?.results[0]?.error).toBe(false);
        await writer.finish(true);
        expect(await read()).toEqual([...rows,{id:901,label:'after-lock'}]);
        await query(target,'DELETE FROM cb_replace_target WHERE id=901');
      } finally {
        clearTimeout(timer);
        abort.abort();
        await pending;
        if(writer.active())await writer.finish(false);
      }
    }
    await query(target,'CREATE TABLE cb_replace_child (id INT PRIMARY KEY, parent_id INT, '+
      'FOREIGN KEY (parent_id) REFERENCES cb_replace_target(id) ON DELETE CASCADE)');
    await query(target,'INSERT INTO cb_replace_child VALUES (10,1)');
    expect(await preview()).toMatchObject({kind:'error'});
    expect(await read()).toEqual(rows);
    expect(await query(target,'SELECT * FROM cb_replace_child')).toEqual([{id:10,parent_id:1}]);
    expect(await query(source,'SELECT code AS id,title AS label FROM cb_replace_source ORDER BY code')).toEqual(rows);
  } finally { owner.emit('destroyed'); }
}
