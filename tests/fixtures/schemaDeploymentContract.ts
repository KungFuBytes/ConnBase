import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import type {WebContents} from 'electron';
import {expect} from 'vitest';
import {SchemaDeployments} from '../../plugins/workbenches/data/src/main/ipc/schemaDeployment';
import type {SchemaDeploymentRequest} from '../../src/shared/types/schemaDeployment';
import type {ConnectionRegistry} from '../../src/main/drivers/registry';

export async function checkSchemaDeployment(registry:ConnectionRegistry,connectionId:string,database:string) {
  const config=registry.getSession(connectionId).config;
  const pg=config.type==='postgresql', sqlite=config.type==='sqlite';
  const left=sqlite?'schema-reference':connectionId;
  if (sqlite) expect((await registry.connect({...config,id:left,filePath:':memory:'})).status).toBe('connected');
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false}) as unknown as WebContents;
  const host=new SchemaDeployments(registry,async()=>false);
  const run=(r:SchemaDeploymentRequest)=>host.run(owner,r,1,()=>{});
  const schema=pg?'cb_source':undefined;
  const pairs=['one','two'].map(k=>({
    mode:'alter' as const,
    source:{connectionId:left,database,schema,table:'ref_'+k},
    target:{connectionId,database,schema:pg?'public':undefined,table:'dest_'+k},
  }));
  async function query(id:string,sql:string) {
    const result=await registry.getSqlAdapter(id).executeQuery(sql,database);
    expect(result.hasError,sql).toBe(false);
    return result.results[0]?.rows;
  }
  const preview=async()=>{
    const response=await run({action:'preview',requestId:randomUUID(),pairs});
    if (response.kind!=='preview') throw Error(JSON.stringify(response));
    return response.plan;
  };
  try {
    if (pg) await query(left,'CREATE SCHEMA cb_source');
    for (const {source,target} of pairs) {
      const table=(pg?'cb_source.':'')+source.table;
      await query(left,'CREATE TABLE '+table+' (id INTEGER, note INTEGER, amount INTEGER)');
      await query(left,'CREATE INDEX ix_'+source.table+' ON '+table+' (amount, id)');
      await query(connectionId,'CREATE TABLE '+target.table+' (id INTEGER)');
      await query(connectionId,'INSERT INTO '+target.table+' (id) VALUES (71)');
    }
    const apply=async(p:Awaited<ReturnType<typeof preview>>)=>run({action:'apply',requestId:randomUUID(),
      token:p.token,selected:p.tables.flatMap(t=>t.steps.map(s=>s.id)),confirmTables:p.tables.map(t=>t.targetTable)});
    const prior=await preview();
    expect(prior.tables.map(t=>t.steps.map(s=>s.name))).toEqual([
      ['note','amount','ix_ref_one'],['note','amount','ix_ref_two']]);
    await query(connectionId,'ALTER TABLE dest_two ADD COLUMN note INTEGER');
    expect(await apply(prior)).toMatchObject({kind:'error',message:expect.stringContaining('变化')});
    expect(await query(connectionId,'SELECT * FROM dest_one')).toEqual([{id:71}]);
    const current=await preview();
    const result=await apply(current);
    if (result.kind!=='report') throw Error(JSON.stringify(result));
    expect(result.report.steps.map(s=>s.status)).toEqual(Array(5).fill('applied'));
    expect((await apply(current)).kind).toBe('error');
    for (const {source,target} of pairs) {
      expect(await query(connectionId,'SELECT * FROM '+target.table)).toEqual([{id:71,note:null,amount:null}]);
      const t=await registry.getSqlAdapter(connectionId).getTableStructure(database,target.table,target.schema);
      expect(t.indexes).toContainEqual(expect.objectContaining({name:'ix_'+source.table,columns:['amount','id']}));
    }
    expect((await preview()).tables.flatMap(t=>t.steps)).toEqual([]);
    if (pg || sqlite) {
      // Both engines share index names across a namespace. Force the second table to fail
      // after an ALTER, proving per-table rollback without undoing the preceding table.
      for (const {source} of pairs) {
        const tab=(pg?'cb_source.':'')+source.table;
        await query(left,'ALTER TABLE '+tab+' ADD COLUMN more INTEGER');
        await query(left,'CREATE INDEX extra_'+source.table+' ON '+tab+' (more)');
      }
      await query(connectionId,'CREATE INDEX extra_ref_two ON dest_one (id)');
      const failed=await apply(await preview());
      if (failed.kind!=='report') throw Error(JSON.stringify(failed));
      expect(failed.report.steps.map(s=>s.status)).toEqual(['applied','applied','rolled-back','failed']);
      expect(await query(connectionId,'SELECT * FROM dest_one')).toEqual([{id:71,note:null,amount:null,more:null}]);
      expect(await query(connectionId,'SELECT * FROM dest_two')).toEqual([{id:71,note:null,amount:null}]);
    }
  } finally {
    owner.emit('destroyed');
    if (sqlite) await registry.disconnect(left);
    for (const {source,target} of pairs) {
      await query(connectionId,'DROP TABLE IF EXISTS '+target.table);
      if (!sqlite) await query(left,'DROP TABLE IF EXISTS '+(pg?'cb_source.':'')+source.table);
    }
    if (pg) await query(left,'DROP SCHEMA cb_source');
  }
}
