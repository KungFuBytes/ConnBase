import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {ManualSqlSessions} from '../../plugins/workbenches/data/src/main/ipc/manualSql';
import {QueryEdits} from '../../plugins/workbenches/data/src/main/ipc/queryEdits';
import {checkCsvImport} from './csvImportContract';
import {checkBusinessImport} from './businessImportContract';
import {SnapshotSources} from '../../src/main/plugins/snapshotSources';
import {executeToolQuery,planToolQuery} from '../../src/main/plugins/toolQuery';
import {ToolBindings} from '../../src/main/plugins/toolBindings';
import type {LocalTool} from '../../src/shared/types/localTools';
import {expect} from 'vitest';
import {applyGridMutations, getGridData} from '../../plugins/workbenches/data/src/main/ipc/tableGrid';
import type {ConnectionRegistry} from '../../src/main/drivers/registry';
import {buildExplainStatement} from '../../src/shared/utils/sqlFormatter';
import {bindParameters,hideParameterDetails} from '../../src/shared/utils/sqlParameters';
import {previewDml} from '../../plugins/workbenches/data/src/main/ipc/dmlPreview';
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
  await checkCsvImport(registry,connectionId,database);
  await checkBusinessImport(registry,connectionId,database);
  const query = async (sql:string) => {
    const res = await db.executeQuery(sql, database);
    expect(res.hasError, res.results.find(r=>r.error)?.error).toBe(false);
    return res.results.at(-1)!.rows;
  };
  const table = {connectionId,database,table:'drafts',page:1,pageSize:20,sortColumn:'id'};
  const sources=new SnapshotSources(registry,()=>false);
  const edits=new QueryEdits(registry,sources,async()=>false);
  await query('CREATE TABLE edit_rows (a INT,b INT,note VARCHAR(50),PRIMARY KEY(a,b))');
  try {
    await query("INSERT INTO edit_rows VALUES (1,1,'abc'),(1,2,NULL)");
    const target={...table,table:'edit_rows',sortColumn:'b',...(dialect==='postgresql' && {schema:'public'})};
    const grid=sources.grid(target,await getGridData(registry,target));
    const scope=sources.liveTable(grid.snapshotSource!,[1,2]);
    const readTool=async()=>{
      const plan=planToolQuery(scope,{type:'json',value:{
        queryData:'SELECT c2,c1 FROM current_table WHERE c2 IS NOT NULL ORDER BY c1 DESC LIMIT 2',
      }},2);
      const payload=await executeToolQuery(scope,plan,new AbortController().signal,scope.check);
      return JSON.parse(payload);
    };
    const sample={kind:'queryData',phase:'result',columns:['c2','c1']};
    expect(await readTool()).toEqual({...sample,rows:[['abc',1]]});
    const provider=registry.getSession(connectionId).driver!;
    const providerTool:LocalTool={...provider,filter:{},author:'Test',minAppVersion:'2.0.0-beta.4',
      connector:{driver:provider.driver,defaultPort:provider.defaultPort,profile:provider.profile}};
    const ref={id:'test.bound-sdk',version:'1.0.0',scriptHash:'e'.repeat(64)};
    const tool:LocalTool={...ref,name:'工具',description:'Test',author:'Test',minAppVersion:'2.0.0-beta.4',
      enabled:true,filter:{},script:'extension',extension:{runtime:{type:'quickjs',entry:'index.mjs',bindings:[{
        role:'db',label:'数据',access:'rows',targets:[dialect],capabilities:['sql.schema-session','sql.stream-rows'],
      }]},ui:false,ai:false}};
    const host=new ToolBindings(registry,{
      runBound:async(req,check)=>{check();return {result:{type:'json',value:JSON.parse(req.text)}};},cancel:()=>{},
    },()=>[providerTool,tool],()=>{},()=>registry,async()=>true,()=>false);
    const selectedDatabase=dialect==='sqlite'?(await db.getSchemaTree()).databases[0].name:database;
    const planner:LocalTool={...tool,extension:{runtime:{type:'quickjs',entry:'index.mjs',bindings:[{
      role:'db',label:'估算',access:'plan',targets:[dialect],capabilities:['sql.catalog-search'],
    }]},ui:false,ai:false}};
    const statement='SELECT a,b,note FROM '+(dialect==='postgresql'?'public.':'')+'edit_rows WHERE a=1';
    const requests:string[]=[];
    const planning=new ToolBindings(registry,{
      runBound:async(req,check)=>{
        check();
        const input=JSON.parse(req.text);
        const value=input.kind==='planRequest'?{mode:'estimated',sql:statement}:input.connections[0].plan;
        return {result:{type:'json',value}};
      },cancel:()=>{},
    },()=>[providerTool,planner],()=>{},()=>registry,async(detail,plan)=>{
      if(plan)requests.push(detail);
      return true;
    },()=>false);
    const ticket=await planning.grant({tool:ref,role:'db',connectionId,planDatabase:selectedDatabase});
    const estimated=await planning.run({tool:ref,requestId:randomUUID(),text:'',tokens:[ticket.token]});
    expect(estimated).toMatchObject({type:'json',value:{format:dialect==='postgresql'?'text':'table',truncated:false}});
    expect(JSON.stringify(estimated)).toMatch(/edit_rows/i);
    expect(JSON.stringify(estimated)).not.toMatch(/abc|password|private|SELECT /);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain(statement);
    expect(requests[0]).toContain('EXPLAIN');
    expect(requests[0]).not.toContain('ANALYZE');
    planning.revoke(ticket.token);
    if(dialect==='sqlite'){
      expect(config.filePath).toBeUndefined();
      await expect(host.grant({tool:ref,role:'db',connectionId,selection:{
        database:'wrong-catalog',table:'edit_rows',columns:['note'],limit:2,
      }})).rejects.toThrow(/核实表结构/);
    }
    const grant=await host.grant({tool:ref,role:'db',connectionId,selection:{
      database:selectedDatabase,
      ...(dialect==='postgresql'&&{schema:'public'}),table:'edit_rows',columns:['note'],limit:2,
    }});
    const run=()=>host.run({tool:ref,requestId:randomUUID(),text:'',tokens:[grant.token]});
    expect(await run()).toMatchObject({type:'json',value:{connections:[{
      role:'db',driver:dialect,columns:[{name:'note'}],rows:expect.arrayContaining([['abc'],[null]]),
    }]}});
    const text='SELECT a,b,note FROM '+(dialect==='postgresql'?'public.':'')+'edit_rows ORDER BY b DESC';
    const prepare=async(row:number)=>{
      const proof=await edits.capture(connectionId,text,database);
      const response=await db.executeQuery(text,database);
      const result=sources.query(registry.getSession(connectionId),database,response,undefined,proof).results[0];
      const source=result.snapshotSource!;
      const {token,keys}=await edits.prepare(source,row);
      expect(keys).toEqual([{name:'a',value:1},{name:'b',value:2-row}]);
      return {source,token,row,changes:[{name:'note',value:"O'Neil 中文"}]};
    };
    const invalidated=await prepare(1);
    await query("UPDATE edit_rows SET note='ABC' WHERE b=1");
    await expect(edits.apply(invalidated,()=>{})).rejects.toThrow(/冲突/);
    await edits.apply(await prepare(0),()=>{});
    expect(await query(text)).toEqual([{a:1,b:2,note:"O'Neil 中文"},{a:1,b:1,note:'ABC'}]);
    expect(await readTool()).toEqual({...sample,rows:[["O'Neil 中文",2],['ABC',1]]});
    expect(await run()).toMatchObject({type:'json',value:{connections:[{
      rows:expect.arrayContaining([["O'Neil 中文"],['ABC']]),
    }]}});
    host.revoke(grant.token);
    await expect(run()).rejects.toThrow(/失效/);

    const omitted="private-filter-' OR 1=1 --";
    const selectBound=async(id=connectionId)=>{
      const full=id===connectionId;
      const template='SELECT '+(full?'a,b,note':'a,note')+' FROM '+(dialect==='postgresql'?'public.':'')+
        'edit_rows WHERE a=:id AND a>=:id AND note<>:skip ORDER BY '+(full?'b DESC':'note LIMIT 1');
      const bound=bindParameters(template,dialect,[
        {name:'skip',type:'text',value:omitted},{name:'id',type:'number',value:'1'},
      ]);
      expect(bound.values).toEqual([1,1,omitted]);
      const proof=await edits.capture(id,bound.sql,database,undefined,bound.values.length);
      const raw=await registry.getSqlAdapter(id).capabilities!['sql.bound-query']!(bound.sql,bound.values,database);
      expect(raw.hasError).toBe(false);
      expect(raw.results[0].sql).toBe(bound.sql);
      const captured=sources.query(registry.getSession(id),database,raw,undefined,proof);
      const result=hideParameterDetails(captured,template).results[0];
      expect(result.sql).toBe(template);
      expect(result.message).toBeUndefined();
      expect(result.snapshotSource).toBeTruthy();
      expect(JSON.stringify({proof,result})).not.toContain(omitted);
      return result;
    };
    const boundChange=async()=>{
      const result=await selectBound();
      expect(result.rows).toHaveLength(2);
      const row=0;
      const source=result.snapshotSource!;
      const {token,keys,fields}=await edits.prepare(source,row);
      expect(keys).toEqual([{name:'a',value:1},{name:'b',value:2}]);
      expect(fields).toMatchObject([{name:'note',value:result.rows[row].note}]);
      return {source,token,row,changes:[{name:'note',value:'bound edit'}]};
    };
    const outdated=await boundChange();
    await query("UPDATE edit_rows SET note='concurrent' WHERE a=1 AND b=2");
    await expect(edits.apply(outdated,()=>{})).rejects.toThrow(/冲突/);
    expect(await query(text)).toEqual([{a:1,b:2,note:'concurrent'},{a:1,b:1,note:'ABC'}]);
    const accepted=await boundChange();
    await edits.apply(accepted,()=>{});
    await expect(edits.apply(accepted,()=>{})).rejects.toThrow();
    expect(await query(text)).toEqual([{a:1,b:2,note:'bound edit'},{a:1,b:1,note:'ABC'}]);

    const tableName=(dialect==='postgresql'?'public.':'')+'edit_rows';
    const inspectResult=async(sql:string)=>{
      const proof=await edits.capture(connectionId,sql,database);
      const result=await db.executeQuery(sql,database);
      expect(result.hasError,result.results[0]?.error).toBe(false);
      const out=sources.query(registry.getSession(connectionId),database,result,undefined,proof).results[0];
      return out.snapshotSource!;
    };
    const source=await inspectResult('SELECT p.a, p.b, p.note FROM '+tableName+' AS p WHERE p.a=1 ORDER BY p.b;');
    const resolved=await edits.prepare(source,0);
    expect(resolved.target).toMatch(/ \/ edit_rows$/);
    expect(resolved.keys).toEqual([{name:'a',value:1},{name:'b',value:1}]);
    await edits.apply({source,row:0,token:resolved.token,changes:[{name:'note',value:'alias edit'}]},()=>{});
    expect(await query(text)).toEqual([{a:1,b:2,note:'bound edit'},{a:1,b:1,note:'alias edit'}]);
    const misleading=await inspectResult('SELECT p.b AS a,p.a AS b,p.note FROM '+tableName+' p ORDER BY p.b DESC');
    await expect(edits.prepare(misleading,0)).rejects.toThrow();

    if(dialect==='postgresql'){
      if(config.env!=='local' || config.host!=='127.0.0.1' || config.database!==database ||
          registry.getSession(connectionId).tunnel) throw Error('Expected an isolated PostgreSQL database');
      const role='cb_edit_'+randomUUID().replaceAll('-','');
      const password=randomUUID();
      const grants='SELECT (a,note), UPDATE (note) ON TABLE public.edit_rows';
      await query("CREATE ROLE "+role+" LOGIN PASSWORD '"+password+"'");
      try {
        await query('GRANT '+grants+' TO '+role);
        expect((await registry.connect({...config,id:role,username:role,password,readOnly:false})).status).toBe('connected');
        const rights=await registry.getSqlAdapter(role).executeQuery(
          "SELECT has_column_privilege('public.edit_rows','b','SELECT') AS has_b,"+
          " has_column_privilege('public.edit_rows','note','UPDATE') AS can_edit",database);
        expect(rights.results[0].rows).toEqual([{has_b:false,can_edit:true}]);
        // One visible row makes a partial primary key look unique. It still cannot prove row identity.
        const result=await selectBound(role);
        expect(result.rows).toMatchObject([{a:1,note:expect.any(String)}]);
        await expect(edits.prepare(result.snapshotSource!,0)).rejects.toThrow();
      } finally {
        await registry.disconnect(role);
        await query('REVOKE '+grants+' FROM '+role);
        await query('DROP ROLE '+role);
      }
    }
  } finally {
    sources.clear();
    await query('DROP TABLE edit_rows');
  }
  const apply = (mutations:RowMutation[]) => applyGridMutations(registry,{...table,mutations});
  await query("CREATE TABLE drafts(id INT PRIMARY KEY, label VARCHAR(60)); INSERT INTO drafts VALUES (1,'A'),(2,NULL)");
  const value = "O'Neil\\; DELETE FROM drafts; -- 中文😀";
  const bound = bindParameters('SELECT :msg AS val, id AS n, :nil AS missing, :empty AS blank FROM drafts WHERE id=:n',dialect,[
    {name:'msg',type:'text',value},{name:'n',type:'number',value:'1'},{name:'nil',type:'null',value:''},
    {name:'empty',type:'text',value:''},
  ]);
  const execute=db.capabilities!['sql.bound-query']!;
  const readBound=await execute(bound.sql,bound.values,database);
  expect(readBound.results[0].rows).toEqual([{val:value,n:1,missing:null,blank:''}]);
  expect((await execute(buildExplainStatement(bound.sql,dialect),bound.values,database)).results[0].rows.length).toBeGreaterThan(0);
  const dmlTarget=dialect==='postgresql'?'public.drafts':'drafts';
  const guard={check:()=>{},approve:async()=>true,audit:()=>{}};
  // Compare the local projection with a real UPDATE on a disposable table only.
  const stock=dialect==='postgresql'?'public.cb_preview_stock':'cb_preview_stock';
  const money=dialect!=='sqlite';
  await query('CREATE TABLE '+stock+' (id INT NOT NULL PRIMARY KEY, qty INT, adjustment INT, rebate INT'+
    (money?', price DECIMAL(12,2)':'')+')');
  try {
    await query('INSERT INTO '+stock+' VALUES '+(money?'(1,-7,-3,NULL,12.35),(2,20,-1,4,-12.35),(3,NULL,0,0,1.25)':
      '(1,-7,-3,NULL),(2,20,-1,4),(3,NULL,0,0)'));
    const read=()=>query('SELECT * FROM '+stock+' ORDER BY id');
    const before=await read();
    const sql='UPDATE '+stock+' SET qty=qty-2, adjustment=ABS(adjustment), rebate=COALESCE(rebate, 1)'+
      (money?', price=price*1.10':'')+' WHERE id>=1';
    const preview=await previewDml(registry,{connectionId,database,requestId:'local',sql,params:[]},guard);
    if(preview.kind!=='UPDATE')throw Error('expected update preview');
    expect(preview.matched).toBe(3);
    expect(preview.columns.filter(c=>c.computed).map(c=>c.name)).toEqual(money?
      ['qty','adjustment','rebate','price']:['qty','adjustment','rebate']);
    if(money)expect(preview.columns[4].proposed).toEqual(['13.59','-13.59','1.38']);
    expect(await read()).toEqual(before);
    await query(sql);
    const after=await read();
    for(const column of preview.columns.filter(c=>c.computed)) {
      expect(column.proposed).toEqual(after.map(row=>row[column.name]===null?null:String(row[column.name])));
    }
    if(!money) {
      await query("UPDATE "+stock+" SET qty='12kg' WHERE id=1");
      await expect(previewDml(registry,{connectionId,database,requestId:'bad-scalar',sql,params:[]},guard))
        .rejects.toThrow('无法无损');
    }
  } finally {await query('DROP TABLE '+stock)}
  const preview=await previewDml(registry,{connectionId,database,requestId:'sample',
    sql:'UPDATE '+dmlTarget+' SET label=:label WHERE id>=:id AND label IS NOT NULL',
    params:[{name:'label',type:'text',value},{name:'id',type:'number',value:'1'}],
  },guard);
  expect(preview).toMatchObject({kind:'UPDATE',matched:1,rows:[['1','A']]});
  expect(preview.columns[1].proposed).toEqual([value]);
  const remove=await previewDml(registry,{connectionId,database,requestId:'remove',
    sql:'DELETE FROM '+dmlTarget,params:[]},guard);
  expect(remove).toMatchObject({unfiltered:true,matched:2,rows:[['1','A'],['2',null]]});
  const insertTarget=dialect==='postgresql'?'public.drafts':database+'.drafts';
  const insert='INSERT INTO '+insertTarget+' (label,id) VALUES ';
  const records:unknown[]=[];
  const inspect=(sql:string,label?:string)=>previewDml(registry,{
    connectionId,database,requestId:randomUUID(),sql,
    params:label===undefined?[]:[{name:'label',type:'text',value:label}],
  },{...guard,audit:entry=>{records.push(entry);}});
  const proposed=await inspect(insert+"(:label,3),(NULL,4),(:label,5),('001',6),('O''Neil',7),('',8);",value);
  if(proposed.kind!=='INSERT') throw Error('Expected an insert preview');
  expect(proposed.proposedRows).toBe(6);
  expect(proposed.columns).toMatchObject([{name:'label',primaryKey:false},{name:'id',primaryKey:true}]);
  expect(proposed).not.toHaveProperty('matched');
  expect(proposed).not.toHaveProperty('unfiltered');
  expect(proposed.rows).toEqual([value,null,value,'001',"O'Neil",''].map((v,i)=>[
    {type:v===null?'null':'text',value:v,truncated:false},
    {type:'number',value:String(i+3),truncated:false},
  ]));
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({status:'success',statement:expect.stringMatching(/INSERT.*drafts.*拟新增 6 行/i)});
  expect(records[0]).not.toHaveProperty('rowCount');
  expect(JSON.stringify(records)).not.toMatch(/Neil|DELETE FROM|:label|'001'/);
  const tuples=(n:number)=>Array.from({length:n},(_,i)=>'(:label,'+(i+10)+')').join(',');
  const long='😀'.repeat(512);
  const limited=await inspect(insert+tuples(100),long+'末');
  expect(limited).toMatchObject({kind:'INSERT',proposedRows:100});
  expect(limited.rows).toHaveLength(20);
  expect(limited.rows[19]).toEqual([
    {type:'text',value:long,truncated:true},{type:'number',value:'29',truncated:false},
  ]);
  await expect(inspect(insert+tuples(101),value)).rejects.toThrow();
  await expect(inspect(insert+tuples(21)+',(:label)',value)).rejects.toThrow();
  const ambiguous=dialect==='postgresql'?'drafts':dialect==='sqlite'?'temp.drafts':'outside.drafts';
  for(const sql of [
    'INSERT INTO '+ambiguous+" (label,id) VALUES ('a',3)",
    'INSERT INTO '+insertTarget+" VALUES (3,'a')",
    'INSERT INTO '+insertTarget+" (label,label) VALUES ('a','b')",
    'INSERT INTO '+insertTarget+" (missing,id) VALUES ('a',3)",
    'INSERT INTO '+insertTarget+" (label,id) SELECT label,id FROM "+insertTarget,
    insert+"('x',3); DELETE FROM "+insertTarget,
    insert+"('x',3) RETURNING id",insert+'(DEFAULT,3)',insert+'(random(),3)',
    insert+"('x',3),('y')",insert+'(:missing,3)',insert+"('"+'x'.repeat(16384)+"',3)",
  ]) await expect(inspect(sql)).rejects.toThrow();
  if(dialect==='sqlite') {
    // A file-backed sql.js export would drop TEMP objects. Keep both names live in memory.
    const id=randomUUID();
    try {
      expect((await registry.connect({...config,id,filePath:':memory:',database})).status).toBe('connected');
      const session=registry.getSqlAdapter(id);
      const setup=await session.executeQuery('CREATE TABLE drafts (id INT); CREATE TEMP TABLE drafts (id INT)',database);
      expect(setup.hasError).toBe(false);
      await expect(previewDml(registry,{connectionId:id,database,requestId:randomUUID(),
        sql:'INSERT INTO drafts (id) VALUES (1)',params:[]},guard)).rejects.toThrow();
      const totals=await session.executeQuery(
        'SELECT (SELECT COUNT(*) FROM main.drafts) AS main_count,(SELECT COUNT(*) FROM temp.drafts) AS temp_count',database);
      expect(totals.results[0].rows).toEqual([{main_count:0,temp_count:0}]);
    } finally {await registry.disconnect(id);}
  }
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
    const commitCheck=bindParameters('UPDATE drafts SET label=:val WHERE id=:id',dialect,[
      {name:'val',type:'text',value:"q' ; --"},{name:'id',type:'number',value:'1'},
    ]);
    expect((await sessions.execute(owner,first,commitCheck.sql,undefined,false,commitCheck.values)).hasError).toBe(false);
    const verifyCheck=bindParameters('SELECT label FROM drafts WHERE id=:id',dialect,[{name:'id',type:'number',value:'1'}]);
    expect((await sessions.execute(owner,first,verifyCheck.sql,undefined,false,verifyCheck.values)).results[0].rows)
      .toEqual([{label:"q' ; --"}]);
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
