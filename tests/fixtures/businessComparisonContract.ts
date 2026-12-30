import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect } from 'vitest';
import type { WebContents } from 'electron';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { ComparisonError } from '../../src/shared/utils/comparisonRows';
import { LargeComparisons } from '../../plugins/workbenches/data/src/main/io/comparisonReports';
import { IoJobs } from '../../src/main/io/jobs';
import type { LargeComparisonRequest, ComparisonMatch } from '../../src/shared/types/rowComparison';

export async function checkBusinessComparison(registry: ConnectionRegistry, connectionId: string, database: string) {
  const db = registry.getSqlAdapter(connectionId);
  const { type } = registry.getSession(connectionId).config;
  const left = { connectionId, database, table: 'inventory_a', ...(type === 'postgresql' ? {schema:'public'} : {}) };
  const right = { ...left, table: 'inventory_b' };
  const query = async (sql: string) => {
    const reply = await db.executeQuery(sql, database);
    expect(reply.hasError, reply.results[0]?.error).toBe(false);
    return reply.results[0].rows;
  };
  const owner = Object.assign(new EventEmitter(), {isDestroyed:()=>false,send(){}}) as unknown as WebContents;
  const jobs = new IoJobs();
  const service = new LargeComparisons(registry,async()=>undefined);
  const run = (req:LargeComparisonRequest) => jobs.run(owner,req.requestId,job=>service.run(owner,req,job,()=>{}));
  const mapping = {kind:'names'} as const;
  const review = async (match:ComparisonMatch, ignored:string[] = []) => {
    const report = await run({action:'compare',left,right,requestId:randomUUID(),mapping,match,ignored});
    if(report.kind!=='report') throw Error('Missing business comparison');
    expect(report.match).toEqual(match);
    expect(report.mapping).toEqual(mapping);
    expect(report.keys).toEqual(['tenant','sku']);
    expect(report.ignored).toEqual(ignored);
    expect(report.fields).toEqual(ignored.length ? ['price'] : ['price','note']);
    expect(report.excluded).toEqual([]);
    expect(report.counts).toEqual({same:1,changed:1,left:1,right:1});
    expect(report.sync.disabled).toBeUndefined();
    const {token}=report;
    const page = await run({action:'page',token,requestId:randomUUID(),query:'',filter:'differences',page:1});
    if(page.kind!=='page') throw Error('Missing business page');
    expect(page.rows.map(r=>r.status)).toEqual(['left','right','changed']);
    expect(page.rowIds.slice(0,2)).toEqual([null,null]);
    expect(JSON.stringify(page)).not.toMatch(/local_id|remote_id/);
    expect(page.rows[2].different).toEqual(report.fields);
    if (ignored.length) expect(JSON.stringify(page.rows)).not.toContain('"note"');
    const selected = [page.rowIds[2]!];
    const preview = (fields:string[])=>run({action:'syncPreview',requestId:randomUUID(),token,selected,fields});
    await expect(preview(['remote_id'])).rejects.toThrow(ComparisonError);
    await expect(preview(['tenant'])).rejects.toThrow(ComparisonError);
    if (ignored.length) await expect(preview(['note'])).rejects.toThrow(ComparisonError);
    const result=await preview(['price']);
    if(result.kind!=='syncPreview') throw Error('Missing business sync preview');
    expect(result).toMatchObject({insert:0,update:1,fields:['price']});
    expect(result.rows).toStrictEqual([{id:selected[0],action:'update',fields:['price']}]);
    expect(JSON.stringify(result)).not.toMatch(/local_id|remote_id/);
    return ()=>run({action:'syncApply',requestId:randomUUID(),token,approval:result.approval,confirmTable:right.table});
  };
  try {
    const columns=',tenant INT NOT NULL,sku '+(type==='sqlite'?'TEXT COLLATE NOCASE':'VARCHAR(36)')+
      ',price INT,note VARCHAR(32))';
    await query('CREATE TABLE inventory_a (local_id INT PRIMARY KEY'+columns);
    await query('CREATE TABLE inventory_b (remote_id INT PRIMARY KEY'+columns);
    await query('CREATE UNIQUE INDEX inventory_by_sku ON inventory_a(tenant,sku)');
    await query('CREATE UNIQUE INDEX shop_by_sku ON inventory_b(tenant,sku)');
    await query("INSERT INTO inventory_a VALUES (1,1,'001',10,'same'),(2,2,'001',80,'left'),(3,2,'missing',20,'only left')");
    await query("INSERT INTO inventory_b VALUES (11,1,'001',10,'same'),(12,2,'001',60,'right'),(3,2,'extra',20,'only right')");
    const compare={action:'compare' as const,requestId:randomUUID(),left,right,mapping,ignored:[]};
    await expect(run(compare as never)).rejects.toThrow(ComparisonError);
    const keys=await run({action:'keys',left,right,mapping,requestId:randomUUID()});
    if(keys.kind!=='keys') throw Error('Missing unique indexes');
    expect(keys.options).toEqual([{leftIndex:'inventory_by_sku',rightIndex:'shop_by_sku',fields:['tenant','sku']}]);
    const match={kind:'unique' as const,...keys.options[0],stamp:keys.stamp};
    for (const field of ['tenant','sku','local_id','remote_id']) {
      await expect(run({...compare,match,ignored:[field]})).rejects.toThrow(ComparisonError);
    }
    await expect(run({...compare,match:{...match,fields:['sku']}})).rejects.toThrow(ComparisonError);
    await expect(run({...compare,match:{...match,stamp:'wrong'}})).rejects.toThrow(ComparisonError);
    const read=()=>query('SELECT * FROM inventory_b ORDER BY remote_id');
    for(const [table,column,id] of [['inventory_a','local_id',2],['inventory_b','remote_id',12]] as const){
      const apply=await review(match);
      await query('UPDATE '+table+' SET '+column+'=99 WHERE '+column+'='+id);
      const before=await read();
      await expect(apply()).rejects.toThrow(ComparisonError);
      expect(await read()).toEqual(before);
      await query('UPDATE '+table+' SET '+column+'='+id+' WHERE '+column+'=99');
    }
    await query("UPDATE inventory_a SET note='ignored only' WHERE local_id=1");
    for (const [table, column, id, original] of [
      ['inventory_a','local_id',2,'left'], ['inventory_b','remote_id',12,'right'],
    ] as const) {
      const stale = await review(match, ['note']);
      const setMemo = (value:string) => query("UPDATE "+table+" SET note='"+value+"' WHERE "+column+'='+id);
      await setMemo('edited elsewhere');
      const before = await read();
      await expect(stale()).rejects.toThrow(ComparisonError);
      expect(await read()).toEqual(before);
      await setMemo(original);
    }
    const apply=await review(match,['note']);
    expect(await apply()).toEqual({kind:'synced',insert:0,update:1});
    await expect(apply()).rejects.toThrow(ComparisonError);
    expect(await read()).toEqual([
      {remote_id:3,tenant:2,sku:'extra',price:20,note:'only right'},
      {remote_id:11,tenant:1,sku:'001',price:10,note:'same'},
      {remote_id:12,tenant:2,sku:'001',price:80,note:'right'},
    ]);
    await query('UPDATE inventory_b SET sku=NULL WHERE remote_id=3');
    await expect(run({...compare,match})).rejects.toThrow(/业务键|空值/);
    if(type!=='postgresql'){
      await query("UPDATE inventory_b SET sku='MISSING' WHERE remote_id=3");
      await expect(run({...compare,match})).rejects.toThrow(/排序规则/);
    }
    await query('DROP INDEX shop_by_sku'+(type==='mysql'?' ON inventory_b':''));
    await expect(run({...compare,match})).rejects.toThrow(ComparisonError);
  } finally {
    owner.emit('destroyed');
    await query('DROP TABLE IF EXISTS inventory_a');
    await query('DROP TABLE IF EXISTS inventory_b');
  }
}
