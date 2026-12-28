import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {ManualSqlSessions} from '../../src/main/ipc/manualSql';
import {expect} from 'vitest';
import {applyGridMutations, getGridData} from '../../src/main/ipc/tableGrid';
import type {ConnectionRegistry} from '../../src/main/drivers/registry';
import {buildExplainStatement} from '../../src/shared/utils/sqlFormatter';
import {renderParameters} from '../../src/shared/utils/sqlParameters';
import {previewDml} from '../../src/main/ipc/dmlPreview';
import type {RowMutation} from '../../src/shared/types/database';

// Signed development artifacts can be exercised without replacing the release cache.
export function driverPath(name: string) {
  const dev = process.env.CONNBASE_TEST_DEV_CBP_DIR;
  return join(dev && ['mysql','postgresql','sqlite','kingbase','opengauss','mssql','oceanbase','ssh'].includes(name) ?
    dev : 'examples/optional', name + '.cbp');
}

export async function checkWorkbench(registry:ConnectionRegistry, connectionId:string, database:string) {
  const {config} = registry.getSession(connectionId);
  const dialect = config.type;
  if (dialect !== 'mysql' && dialect !== 'postgresql' && dialect !== 'sqlite') throw Error('Unexpected test driver');
  const db = registry.getSqlAdapter(connectionId);
  const query = async (sql:string) => {
    const res = await db.executeQuery(sql, database);
    expect(res.hasError, res.results.find(r=>r.error)?.error).toBe(false);
    return res.results.at(-1)!.rows;
  };
  const table = {connectionId,database,table:'drafts',page:1,pageSize:20,sortColumn:'id'};
  const apply = (mutations:RowMutation[]) => applyGridMutations(registry,{...table,mutations});
  await query("CREATE TABLE drafts(id INT PRIMARY KEY, label VARCHAR(60)); INSERT INTO drafts VALUES (1,'A'),(2,NULL)");
  const value = "O'Neil\\; DELETE FROM drafts; -- 中文😀";
  const bound = renderParameters('SELECT :msg AS val, :n AS n, :nil AS missing, :empty AS blank FROM drafts WHERE id=:n',dialect,[
    {name:'msg',type:'text',value},{name:'n',type:'number',value:'1'},{name:'nil',type:'null',value:''},
    {name:'empty',type:'text',value:''},
  ]);
  expect(await query(bound)).toEqual([{val:value,n:1,missing:null,blank:''}]);
  expect((await query(buildExplainStatement(bound,dialect))).length).toBeGreaterThan(0);
  const dmlTarget=dialect==='postgresql'?'public.drafts':'drafts';
  const guard={check:()=>{},approve:async()=>true,audit:()=>{}};
  const preview=await previewDml(registry,{connectionId,database,requestId:'sample',
    sql:'UPDATE '+dmlTarget+' SET label=:label WHERE id>=:id AND label IS NOT NULL',
    params:[{name:'label',type:'text',value},{name:'id',type:'number',value:'1'}],
  },guard);
  expect(preview).toMatchObject({kind:'UPDATE',matched:1,rows:[['1','A']]});
  expect(preview.columns[1].proposed).toEqual(value);
  const remove=await previewDml(registry,{connectionId,database,requestId:'remove',
    sql:'DELETE FROM '+dmlTarget,params:[]},guard);
  expect(remove).toMatchObject({unfiltered:true,matched:2,rows:[['1','A'],['2',null]]});
  expect(await query('SELECT * FROM drafts ORDER BY id')).toEqual([{id:1,label:'A'},{id:2,label:null}]);
  expect(() => buildExplainStatement('SELECT id FROM drafts; DELETE FROM drafts', dialect)).toThrow();
  expect((await query(buildExplainStatement("SELECT id FROM drafts WHERE label=';'", dialect))).length).toBeGreaterThan(0);
  expect(await query('SELECT 1 AS id, 2 AS id')).toEqual([{id:1,'id (2)':2}]);
  expect((await getGridData(registry,table)).mutationReadOnlyReason).toBeUndefined();
  const change = (before:string, after:string):RowMutation => ({
    type:'update',primaryKeys:{id:1},originalValues:{label:before},changes:{label:after},
  });
  expect((await apply([change('A',"B's")])).affectedRows).toBe(1);
  const conflict=await apply([{type:'delete',primaryKeys:{id:2},originalValues:{label:null}},change("b's",'stale')]);
  expect(conflict).toMatchObject({success:false,affectedRows:0,error:expect.stringContaining('第 2')});
  await query('CREATE TABLE nokey(id INT NOT NULL UNIQUE, label VARCHAR(60))');
  expect((await getGridData(registry,{...table,table:'nokey'})).mutationReadOnlyReason).toContain('主键');
  if (dialect==='postgresql') {
    await query('CREATE SCHEMA other; CREATE TABLE other.parent(a INT,b INT, PRIMARY KEY(a,b)); CREATE TABLE child(x INT,y INT, FOREIGN KEY (x,y) REFERENCES other.parent(a,b))');
    const structure=await db.getTableStructure(database,'child');
    expect(structure.foreignKeys).toMatchObject([{column:'x',referencedSchema:'other',referencedColumn:'a'},{column:'y',referencedSchema:'other',referencedColumn:'b'}]);
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),500);
    try {
      const begin=Date.now();
      const cancelled=await db.executeQuery('SELECT pg_sleep(12); DELETE FROM drafts',database,controller.signal);
      expect(cancelled.results).toMatchObject([{cancelled:true}]);
      expect(Date.now()-begin).toBeLessThan(9000);
    } finally {clearTimeout(timeout);}
  }
  if (dialect!=='sqlite') await query('BEGIN; DELETE FROM drafts; SELECT 42');
  expect(await query('SELECT * FROM drafts ORDER BY id')).toEqual([{id:1,label:"B's"},{id:2,label:null}]);
  if (dialect !== 'sqlite') {
    const sessions = new ManualSqlSessions(registry);
    const owner = Object.assign(new EventEmitter(),{id:9,isDestroyed:()=>false}) as unknown as Electron.WebContents;
    const begin = (tab='writer')=>sessions.open(owner,tab,connectionId,database);
    const update = (token:string, label:string,signal?:AbortSignal)=>sessions.execute(owner,token,
      "UPDATE drafts SET label='"+label+"' WHERE id=1",signal);
    const read='SELECT label FROM drafts WHERE id=1';
    const first=await begin();
    expect((await update(first,'pending')).hasError).toBe(false);
    expect((await sessions.execute(owner,first,read)).results[0].rows).toEqual([{label:'pending'}]);
    expect(await query(read)).toEqual([{label:"B's"}]);
    await sessions.finish(owner,first,false);
    expect(await query(read)).toEqual([{label:"B's"}]);
    const second=await begin();
    expect((await update(second,'committed')).hasError).toBe(false);
    await sessions.finish(owner,second,true);
    expect(await query(read)).toEqual([{label:'committed'}]);
    const third=await begin();
    expect((await update(third,'rollback')).hasError).toBe(false);
    expect((await sessions.execute(owner,third,'DROP TABLE drafts')).hasError).toBe(true);
    expect(sessions.active(owner,third)).toBe(false);
    expect(await query(read)).toEqual([{label:'committed'}]);
    const holder=await begin();
    try {
      expect((await update(holder,'locked')).hasError).toBe(false);
      const waiter=await begin('other');
      const controller=new AbortController();
      const cancel=setTimeout(()=>controller.abort(),400);
      try {
        const blocked=await update(waiter,'cancelled',controller.signal);
        expect(blocked.results[0].cancelled).toBe(true);
        expect(sessions.active(owner,waiter)).toBe(false);
      } finally { clearTimeout(cancel); }
    } finally {await sessions.finish(owner,holder,false);}
    expect(await query(read)).toEqual([{label:'committed'}]);
  }
  await query('DROP TABLE drafts; DROP TABLE nokey');
}
