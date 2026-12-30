import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { publishFile } from '../../plugins/workbenches/data/src/main/io/importExport';
import { IoJobs } from '../../src/main/io/jobs';
import { TransferBatches } from '../../plugins/workbenches/data/src/main/io/transferBatch';
import { TransferRecoveries } from '../../plugins/workbenches/data/src/main/io/transferRecovery';
import { AppStore } from '../../src/main/storage/appStore';
import type { ConnectionConfig } from '../../src/shared/types/connection';
import { testCrypto } from './testCrypto';
import type { IoProgress, TransferTable, TransferItem, TransferBatchRequest } from '../../src/shared/types/transfer';

export async function checkTransferBatch(registry:ConnectionRegistry,source:TransferTable,target:TransferTable,directory:string,
  configs:ConnectionConfig[]) {
  const profile=join(directory,'batch-profile');
  const open=()=>new AppStore(profile,testCrypto(profile));
  const manager=(store:AppStore)=>new TransferBatches(registry,undefined,undefined,new TransferRecoveries(store,registry));
  const store=open();
  for (const config of configs) store.saveConnection(config);
  let transfer=manager(store);
  const jobs=new IoJobs();
  const mapping=['id','label'].map(name=>({source:name,target:name}));
  let stopAtCommit=false;
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:(_topic:string,event:IoProgress)=>{
    if (stopAtCommit && event.phase==='commit') jobs.cancel(owner,event.requestId);
  }}) as unknown as WebContents;
  const run=(req:TransferBatchRequest)=>jobs.run(owner,req.requestId,job=>transfer.run(owner,req,job,()=>{}));
  const preview=(items:TransferItem[])=>run({requestId:randomUUID(),action:'preview',items});
  const apply=(token:string,confirmTables:string[])=>run({requestId:randomUUID(),action:'apply',token,confirmTables});
  const retry=(reportToken:string)=>run({requestId:randomUUID(),action:'retry',reportToken});
  const query=async (t:TransferTable,sql:string)=>{
    const result=await registry.getSqlAdapter(t.connectionId).executeQuery(sql,t.database);
    expect(result.hasError,result.results[0].error).toBe(false);
    return result.results.at(-1)!.rows;
  };
  const rows=(t:TransferTable)=>query(t,'SELECT * FROM '+t.table+' ORDER BY id');
  const items:TransferItem[]=['a','b','c'].map((name,i)=>({
    mode:'append',
    source:{...source,table:'batch_from_'+name},target:{...target,table:'batch_to_'+name},mapping,
    ...(i?{}:{filter:{whereClause:'id = 1',totalRows:1,sortDirection:'ASC'}}),
  }));
  const reverse:TransferItem[]=items.map(({source:from,target:to})=>({
    mode:'append',source:to,target:{...from,table:from.table+'_copy'},mapping,
  }));
  const create=(t:TransferTable)=>query(t,'CREATE TABLE '+t.table+' (id INT PRIMARY KEY, label VARCHAR(60))');
  const all=items.map(item=>item.target.table);
  try {
    for (const item of items) {
      await create(item.source);
      await create(item.target);
      await query(item.source,'INSERT INTO '+item.source.table+" VALUES (1,'row-private'),(2,'not-filtered')");
    }
    await expect(preview([items[1],items[0]])).rejects.toThrow(/范围/);
    await expect(preview([items[1],items[1]])).rejects.toThrow(/重复/);
    const second=items[1].target;
    const conflict=()=>query(second,'INSERT INTO '+second.table+" VALUES (2,'existing-private')");
    await conflict();
    expect(await preview(items)).toMatchObject({kind:'error',message:expect.stringContaining('相同主键')});
    expect(await rows(items[0].target)).toEqual([]);
    await query(second,'DELETE FROM '+second.table);
    const result=await preview(items);
    if (result.kind!=='preview') throw Error('Expected preview');
    const {token,tables}=result.preview;
    expect(tables.map(t=>t.total)).toEqual([1,2,2]);
    for (const t of tables) {
      expect(t.mode).toBe('append');
      expect(t.counts).toEqual({insert:t.total,update:0,skip:0,unchanged:0});
      expect(t.decisions).toEqual(t.sample.map(()=>({action:'insert',before:null})));
    }
    await expect(apply(token,[...all].reverse())).rejects.toThrow(/确认/);
    expect(()=>transfer.exportJson(owner,token)).toThrow(/失效/);
    await conflict();
    const applied=await apply(token,all);
    if (applied.kind!=='report') throw Error('Expected report');
    const {reportToken,checks}=applied.report;
    expect(checks.map(c=>c.status)).toEqual(['committed','failed','not-run']);
    expect(checks.map(c=>c.verifiedRows)).toEqual([1,null,null]);
    await expect(apply(token,all)).rejects.toThrow(/失效/);
    expect(await rows(items[0].target)).toEqual([{id:1,label:'row-private'}]);
    expect(await rows(second)).toEqual([{id:2,label:'existing-private'}]);
    expect(await rows(items[2].target)).toEqual([]);
    const file=join(directory,'verification.json');
    expect(()=>transfer.exportJson({} as WebContents,reportToken)).toThrow(/失效/);
    await publishFile(file,transfer.exportJson(owner,reportToken));
    const json=await readFile(file,'utf8');
    expect(JSON.parse(json)).toMatchObject({version:2,checks});
    expect(json).not.toMatch(/-private|not-filtered|id = 1|\.sqlite|127\.0\.0\.1|password|digest|token/i);
    const recovered=await retry(reportToken);
    if (recovered.kind!=='preview') throw Error('Expected retry preview');
    expect(recovered.preview.tables.map(t=>t.targetTable)).toEqual([all[2]]);
    await expect(retry(reportToken)).rejects.toThrow(/失效/);
    await expect(apply(recovered.preview.token,all)).rejects.toThrow(/确认/);
    expect(await apply(recovered.preview.token,[all[2]])).toMatchObject({kind:'report',report:{checks:[{status:'committed'}]}});
    expect(await rows(items[2].target)).toHaveLength(2);

    // A stop during commit finishes only this table. The next transaction must never start.
    for (const pair of reverse) await create(pair.target);
    const back=await preview(reverse);
    if (back.kind!=='preview') throw Error('Expected reverse preview');
    stopAtCommit=true;
    const partial=await run({requestId:randomUUID(),action:'apply',token:back.preview.token,
      confirmTables:reverse.map(pair=>pair.target.table),persist:true});
    if (partial.kind!=='report') throw Error('Expected partial report');
    expect(partial.report.checks.map(c=>c.status)).toEqual(['committed','not-run','not-run']);
    expect(await rows(reverse[0].target)).toEqual([{id:1,label:'row-private'}]);
    expect(await rows(reverse[1].target)).toEqual([]);
    expect(await rows(reverse[2].target)).toEqual([]);
    owner.emit('did-navigate');
    await expect(retry(partial.report.reportToken)).rejects.toThrow(/失效/);
    expect(owner.listenerCount('destroyed')).toBe(0);

    // Drop every in-memory preview and receipt. Reopen the encrypted workspace
    // and reconnect the file and server drivers. A :memory: database is session-local.
    stopAtCommit=false;
    const restored=open();
    const [record]=restored.listTransferRecoveries();
    expect(record.entries.map(e=>e.status)).toEqual(['committed','not-run','not-run']);
    expect(JSON.stringify(record)).not.toMatch(/private|not-filtered|password|requestId|whereClause/);
    transfer=manager(restored);
    for (const config of configs) {
      if (config.filePath===':memory:') continue;
      await registry.disconnect(config.id);
      const saved=restored.getConnectionById(config.id)!;
      expect((await registry.connect(restored.resolveConnection(saved))).status).toBe('connected');
    }
    const remaining=reverse.slice(1).map(pair=>pair.target.table);
    const resumed=await run({requestId:randomUUID(),action:'resume',id:record.id,revision:record.revision});
    if (resumed.kind!=='preview') throw Error('Expected a new preview after reconnect');
    expect(resumed.preview.tables.map(t=>t.targetTable)).toEqual(remaining);
    expect(await rows(reverse[1].target)).toEqual([]);
    expect(await rows(reverse[2].target)).toEqual([]);
    expect(await apply(resumed.preview.token,remaining)).toMatchObject({kind:'report',report:{checks:[
      {status:'committed',verifiedRows:1},{status:'committed',verifiedRows:2},
    ]}});
    expect(open().listTransferRecoveries()).toEqual([]);
    for(const pair of reverse) expect(await rows(pair.target)).toEqual(await rows(pair.source));
    for(const pair of reverse.slice(1)) await query(pair.target,'DELETE FROM '+pair.target.table);

    // Reuse the signed reverse endpoints. Each table has its own policy and
    // transaction. Only the unstarted table may be previewed again on retry.
    const mixed:TransferItem[]=[
      {...reverse[0],mode:'skip'}, {...reverse[1],mode:'update'}, {...reverse[2],mode:'upsert'},
    ];
    const [a,b,c]=mixed;
    const names=mixed.map(item=>item.target.table);
    await query(a.source,"INSERT INTO "+a.source.table+" VALUES (3,'new-private')");
    await query(a.target,"UPDATE "+a.target.table+" SET label='kept-private' WHERE id=1");
    await query(b.source,"INSERT INTO "+b.source.table+" VALUES (1,'replacement-private')");
    await query(b.target,"INSERT INTO "+b.target.table+" VALUES (1,'old-private')");
    await query(c.target,"INSERT INTO "+c.target.table+" VALUES (1,'prior-private')");
    const plan=await preview(mixed);
    if (plan.kind!=='preview') throw Error('Expected mixed preview');
    const summaries=[
      {mode:'skip',counts:{insert:1,update:0,skip:1,unchanged:0}},
      {mode:'update',counts:{insert:0,update:1,skip:1,unchanged:0}},
      {mode:'upsert',counts:{insert:1,update:1,skip:0,unchanged:0}},
    ];
    const decisions=[
      [{action:'skip',before:{id:1,label:'kept-private'}},{action:'insert',before:null}],
      [{action:'update',before:{id:1,label:'old-private'}},{action:'skip',before:null}],
      [{action:'update',before:{id:1,label:'prior-private'}},{action:'insert',before:null}],
    ];
    expect(plan.preview.tables).toHaveLength(3);
    for (const [i,t] of plan.preview.tables.entries()) {
      expect(t).toMatchObject({...summaries[i],targetTable:names[i],total:2});
      expect(t.sample).toEqual(await rows(mixed[i].source));
      expect(t.decisions).toEqual(decisions[i]);
    }
    await query(b.target,"UPDATE "+b.target.table+" SET label='concurrent-private' WHERE id=1");
    const failed=await apply(plan.preview.token,names);
    if (failed.kind!=='report') throw Error('Expected mixed report');
    expect(failed.report.checks).toMatchObject([
      {...summaries[0],status:'committed',expectedRows:1,verifiedRows:1},
      {...summaries[1],status:'failed',expectedRows:1,verifiedRows:null},
      {...summaries[2],status:'not-run',expectedRows:2,verifiedRows:null},
    ]);
    const summary=transfer.exportJson(owner,failed.report.reportToken);
    expect(JSON.parse(summary)).toMatchObject({version:2,checks:failed.report.checks});
    expect(summary).not.toMatch(/private|before|decisions|sample|not-filtered/i);
    expect(await rows(a.target)).toEqual([{id:1,label:'kept-private'},{id:3,label:'new-private'}]);
    expect(await rows(b.target)).toEqual([{id:1,label:'concurrent-private'}]);
    expect(await rows(c.target)).toEqual([{id:1,label:'prior-private'}]);
    await query(c.target,"UPDATE "+c.target.table+" SET label='row-private' WHERE id=1");
    const again=await retry(failed.report.reportToken);
    if (again.kind!=='preview') throw Error('Expected refreshed upsert preview');
    const revised={mode:'upsert',counts:{insert:1,update:0,skip:0,unchanged:1}};
    expect(again.preview.tables).toMatchObject([{...revised,targetTable:names[2],total:2,
      decisions:[{action:'unchanged',before:{id:1,label:'row-private'}},{action:'insert',before:null}]}]);
    await expect(retry(failed.report.reportToken)).rejects.toThrow(/失效/);
    const finished=await apply(again.preview.token,[names[2]]);
    expect(finished).toMatchObject({kind:'report',report:{checks:[
      {...revised,status:'committed',expectedRows:1,verifiedRows:1},
    ]}});
    expect(await rows(c.target)).toEqual(await rows(c.source));
    expect(await rows(b.target)).toEqual([{id:1,label:'concurrent-private'}]);
    owner.emit('did-navigate');
    expect(owner.listenerCount('destroyed')).toBe(0);
    for (const t of [...items.flatMap(item=>[item.source,item.target]),...reverse.map(item=>item.target)]) {
      await query(t,'DROP TABLE '+t.table);
    }
  } finally { owner.emit('destroyed'); }
}
