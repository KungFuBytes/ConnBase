import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { publishFile } from '../../src/main/io/importExport';
import { IoJobs } from '../../src/main/io/jobs';
import { TransferBatches } from '../../src/main/io/transferBatch';
import type { IoProgress, TransferTable, TransferItem, TransferBatchRequest } from '../../src/shared/types/transfer';

export async function checkTransferBatch(registry:ConnectionRegistry,source:TransferTable,target:TransferTable,directory:string) {
  const transfer=new TransferBatches(registry);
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
    source:{...source,table:'batch_from_'+name},target:{...target,table:'batch_to_'+name},mapping,
    ...(i?{}:{filter:{whereClause:'id = 1',totalRows:1,sortDirection:'ASC'}}),
  }));
  const reverse=items.map(({source:from,target:to})=>({source:to,target:{...from,table:from.table+'_copy'},mapping}));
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
    expect(JSON.parse(json).checks).toEqual(checks);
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
    const partial=await apply(back.preview.token,reverse.map(pair=>pair.target.table));
    if (partial.kind!=='report') throw Error('Expected partial report');
    expect(partial.report.checks.map(c=>c.status)).toEqual(['committed','not-run','not-run']);
    expect(await rows(reverse[0].target)).toEqual([{id:1,label:'row-private'}]);
    expect(await rows(reverse[1].target)).toEqual([]);
    expect(await rows(reverse[2].target)).toEqual([]);
    owner.emit('did-navigate');
    await expect(retry(partial.report.reportToken)).rejects.toThrow(/失效/);
    expect(owner.listenerCount('destroyed')).toBe(0);
    for (const t of [...items.flatMap(item=>[item.source,item.target]),...reverse.map(item=>item.target)]) {
      await query(t,'DROP TABLE '+t.table);
    }
  } finally { owner.emit('destroyed'); }
}
