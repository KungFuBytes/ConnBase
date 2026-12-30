import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { IoJobs } from '../../src/main/io/jobs';
import { TableTransfers } from '../../plugins/workbenches/data/src/main/io/transfer';
import { TransferBatches } from '../../plugins/workbenches/data/src/main/io/transferBatch';
import type {
  TransferCounts, TransferDecision, TransferItem, TransferRequest, TransferTable,
} from '../../src/shared/types/transfer';

const cases = [
  { mode:'skip', actions:['skip','skip','skip','insert'],
    counts:{insert:1,update:0,skip:3,unchanged:0}, repeat:{insert:0,update:0,skip:4,unchanged:0} },
  { mode:'update', actions:['update','update','unchanged','skip'],
    counts:{insert:0,update:2,skip:1,unchanged:1}, repeat:{insert:0,update:0,skip:1,unchanged:3} },
  { mode:'upsert', actions:['update','update','unchanged','insert'],
    counts:{insert:1,update:2,skip:0,unchanged:1}, repeat:{insert:0,update:0,skip:0,unchanged:4} },
] as const;

// The same contract runs with each signed destination, including a file-independent SQLite instance.
export async function checkTransferMerge(registry:ConnectionRegistry, from:TransferTable, to:TransferTable) {
  const source={...from,table:'cb_merge_source'};
  const target={...to,table:'cb_merge_target'};
  const mapping=[
    {source:'region_id',target:'tenant'}, {source:'id',target:'sku'},
    {source:'label',target:'title'}, {source:'internal_note',target:null},
  ];
  const filter={whereClause:'region_id <= 2',sortDirection:'ASC',totalRows:4} as const;
  const query=async (t:TransferTable,sql:string)=>{
    const result=await registry.getSqlAdapter(t.connectionId).executeQuery(sql,t.database);
    expect(result.hasError,result.results.find(r=>r.error)?.error).toBe(false);
    return result.results.at(-1)!.rows;
  };
  const read=()=>query(target,'SELECT * FROM cb_merge_target ORDER BY tenant,sku');
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:()=>{}}) as unknown as WebContents;
  const jobs=new IoJobs();
  const reports=new TransferBatches(registry);
  const transfers=new TableTransfers(registry,(client,proof)=>reports.recordSingle(client,proof));
  const run=(req:TransferRequest)=>jobs.run(owner,req.requestId,job=>transfers.run(owner,req,job));
  const preview=async (item:TransferItem)=>{
    const plan=(await run({...item,action:'preview',requestId:randomUUID()})).preview!;
    expect(plan.mode).toBe(item.mode);
    expect(plan.decisions).toHaveLength(plan.sample.length);
    return plan;
  };
  const apply=(token:string)=>run({action:'apply',requestId:randomUUID(),token,confirmTable:target.table});
  const checkReport=async (token:string,mode:TransferItem['mode'],counts:TransferCounts)=>{
    const result=await apply(token);
    const writes=counts.insert+counts.update;
    expect(result).toMatchObject({success:true,rowCount:writes});
    const json=reports.exportJson(owner,result.reportToken!);
    expect(JSON.parse(json)).toMatchObject({version:2,checks:[{
      sourceTable:source.table,targetTable:target.table,scope:'matching',mode,counts,
      expectedRows:writes,verifiedRows:writes,status:'committed',
    }]});
    expect(json).not.toMatch(/private|before|sample|decisions|token|region_id|keep_note|O'Neil/i);
  };
  const createTarget=(required=false)=>query(target,'CREATE TABLE cb_merge_target ('+
    'tenant INT NOT NULL, sku INT NOT NULL, title VARCHAR(60), keep_note VARCHAR(60) NOT NULL '+
    (required?'':"DEFAULT 'default-private'")+', PRIMARY KEY(tenant,sku))');
  const changed={tenant:1,sku:7,title:"O'Neil 中文"};
  const cleared={tenant:1,sku:8,title:null};
  const same={tenant:2,sku:7,title:'same-private'};
  const inserted={tenant:2,sku:8,title:'new-private'};
  const previous=[
    {tenant:1,sku:7,title:'old-private'}, {tenant:1,sku:8,title:'clear-private'}, same, null,
  ];
  const untouched=[
    {tenant:3,sku:7,title:'filtered-private',keep_note:'outside'},
    {tenant:9,sku:7,title:'target-private',keep_note:'local'},
  ];
  try {
    await query(source,'CREATE TABLE cb_merge_source (region_id INT NOT NULL,id INT NOT NULL,'+
      'label VARCHAR(60),internal_note VARCHAR(60),PRIMARY KEY(region_id,id))');
    await query(source,"INSERT INTO cb_merge_source VALUES (1,7,'O''Neil 中文','omit-private'),(1,8,NULL,'omit'),"+
      "(2,7,'same-private','omit'),(2,8,'new-private','omit'),(3,7,'wrong','omit'),(3,8,'wrong','omit')");
    for (const {mode,actions,counts,repeat} of cases) {
      await createTarget(mode==='update');
      await query(target,"INSERT INTO cb_merge_target VALUES (1,7,'old-private','one'),(1,8,'clear-private','two'),"+
        "(2,7,'same-private','three'),(3,7,'filtered-private','outside'),(9,7,'target-private','local')");
      const item={source,target,mapping,filter,mode};
      const original=await read();
      if (mode==='update') {
        // The required, unmapped column is legal only when inserts are impossible.
        await expect(preview({...item,mode:'upsert'})).rejects.toThrow(/必填字段/);
        await expect(preview({...item,mode:'skip'})).rejects.toThrow(/必填字段/);
      }
      const keysOnly=mapping.map(pair=>pair.target==='title'?{...pair,target:null}:pair);
      if (mode!=='skip') await expect(preview({...item,mapping:keysOnly})).rejects.toThrow(/非主键字段/);
      const plan=await preview(item);
      expect(plan.total).toBe(4);
      expect(plan.counts).toEqual(counts);
      expect(plan.sample).toEqual([changed,cleared,same,inserted]);
      const decisions:TransferDecision[]=actions.map((action,i)=>({action,before:previous[i]}));
      expect(plan.decisions).toEqual(decisions);
      expect(await read()).toEqual(original);
      await checkReport(plan.token,mode,counts);
      const expected=[
        {...(mode==='skip'?previous[0]:changed),keep_note:'one'},
        {...(mode==='skip'?previous[1]:cleared),keep_note:'two'},
        {...same,keep_note:'three'},
        ...(mode==='update'?[]:[{...inserted,keep_note:'default-private'}]), ...untouched,
      ];
      expect(await read()).toEqual(expected);
      const again=await preview(item);
      expect(again.counts).toEqual(repeat);
      await checkReport(again.token,mode,repeat);
      expect(await read()).toEqual(expected);
      if (mode==='skip') {
        const keyPlan=await preview({...item,mapping:keysOnly,filter:{...filter,whereClause:'region_id = 3',totalRows:2}});
        expect(keyPlan.sample).toEqual([{tenant:3,sku:7},{tenant:3,sku:8}]);
        expect(keyPlan.decisions).toEqual([{action:'skip',before:{tenant:3,sku:7}},{action:'insert',before:null}]);
        await checkReport(keyPlan.token,mode,{insert:1,update:0,skip:1,unchanged:0});
        expect(await read()).toEqual([...expected.slice(0,-1),
          {tenant:3,sku:8,title:null,keep_note:'default-private'},untouched[1]]);
      }
      await query(target,'DROP TABLE cb_merge_target');
    }

    // The last row has the same action before and after the concurrent change.
    // Comparing just the key, action counts or five-row sample would miss it.
    await query(source,'DELETE FROM cb_merge_source');
    await query(source,'INSERT INTO cb_merge_source VALUES '+Array.from({length:259},(_,i)=>
      "(1,"+(i+1)+",'replacement','omit')").join(','));
    await createTarget();
    await query(target,"INSERT INTO cb_merge_target VALUES (1,1,'original','first'),(1,259,'old','last')");
    const item={source,target,mapping,mode:'upsert'} as const;
    const plan=await preview(item);
    expect(plan.counts).toEqual({insert:257,update:2,skip:0,unchanged:0});
    await query(target,"UPDATE cb_merge_target SET title='concurrent' WHERE tenant=1 AND sku=259");
    await expect(apply(plan.token)).rejects.toThrow(/目标数据已变化/);
    await expect(apply(plan.token)).rejects.toThrow(/失效/);
    expect(await read()).toEqual([
      {tenant:1,sku:1,title:'original',keep_note:'first'},
      {tenant:1,sku:259,title:'concurrent',keep_note:'last'},
    ]);
    const next=await preview(item);
    expect((await apply(next.token)).rowCount).toBe(259);
    expect(await read()).toEqual(Array.from({length:259},(_,i)=>({
      tenant:1,sku:i+1,title:'replacement',keep_note:i===0?'first':i===258?'last':'default-private',
    })));
    await query(target,'DROP TABLE cb_merge_target');
    await query(source,'DROP TABLE cb_merge_source');
  } finally {
    owner.emit('destroyed');
    expect(owner.listenerCount('destroyed')).toBe(0);
  }
}
