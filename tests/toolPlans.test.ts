import {expect,it,vi} from 'vitest';
import {buildToolPackage} from '../src/main/tools/buildPackage';
import {parseCbpBytes} from '../src/main/tools/localToolPackage';
import {parsePublishManifest} from '../src/main/tools/localTools';
import {ToolBindings} from '../src/main/plugins/toolBindings';
import {code,extensionBase} from './fixtures/toolPackage';
import type {LocalTool} from '../src/shared/types/localTools';
import type {ScriptHost} from '../src/main/plugins/scriptHost';
import type {ConnectionRegistry} from '../src/main/drivers/registry';
import type {BindingRequest} from '../src/shared/types/toolBindings';

const targets=['mysql','postgresql','sqlite'];
const role={role:'planner',label:'估算',targets,access:'plan',capabilities:['sql.catalog-search']};
const manifest={...extensionBase,id:'demo.plans',kind:'tool',targets,permissions:['connections:bind','plans:read'],
  extension:{ui:false,ai:false,runtime:{type:'quickjs',entry:'index.mjs',bindings:[role],views:[{id:'plan',slot:'workbench',label:'分析'}]}}};
function installed(patch:object={}) {
  const pkg=parseCbpBytes(buildToolPackage(Buffer.from(JSON.stringify({...manifest,...patch})),code));
  return parsePublishManifest(pkg.manifest,pkg.code,pkg.panel,pkg.archiveHash);
}

it('requires the exact plan permission and supported targets',()=>{
  expect(installed().extension).toEqual(manifest.extension);
  expect(()=>installed({permissions:['connections:bind']})).toThrow();
  expect(()=>installed({permissions:['connections:bind','data:read']})).toThrow();
  expect(()=>installed({extension:{...manifest.extension,runtime:{...manifest.extension.runtime,
    bindings:[{...role,capabilities:[]}]}}})).toThrow();
  expect(()=>installed({targets:['ssh'],extension:{...manifest.extension,runtime:{...manifest.extension.runtime,
    bindings:[{...role,targets:['ssh']}]}}})).toThrow();
});

const sql='SELECT id FROM orders WHERE id = 7';
const proposal={mode:'estimated',sql,timeoutMs:30000};
function fixture(engine='postgresql'){
  const tool=installed(),ref={id:tool.id,version:tool.version,scriptHash:tool.scriptHash!};
  const driver={id:'demo.'+engine,enabled:true,version:'1.0.0',minAppVersion:'2.0.0-beta.4',
    connector:{driver:engine,profile:{kind:'sql',capabilities:['sql.catalog-search','sql.cancel-query']}}} as LocalTool;
  const state={owner:{},private:false,approve:true,proposal:proposal as unknown};
  const config={id:'secret-id',type:engine,host:'secret-host',password:'secret-password',username:'secret-user',
    name:'私有连接',env:'test',readOnly:false,connectorSource:'local',connectorId:driver.id};
  const columns=engine==='sqlite'?['id','parent','notused','detail']:engine==='mysql'?
    ['id','select_type','table','type','possible_keys','key','key_len','ref','rows','Extra']:['QUERY PLAN'];
  const respond=(sql:string,records:Record<string,unknown>[])=>({hasError:false,results:[{sql,columns:columns.map(name=>({name})),
    rows:records,rowCount:records.length,message:'secret-message',durationMs:15}]});
  const executeQuery=vi.fn(async(statement:string,_database:string,_signal:AbortSignal)=>
    respond(statement,[Object.fromEntries(columns.map(name=>[name,name==='id'?1:'scan']))]));
  let session={state:{status:'connected'},config,driver:{...driver.connector,id:driver.id,version:driver.version},
    adapter:{kind:'sql',executeQuery,capabilities:{'sql.cancel-query':true,
      'sql.catalog-search':async()=>({kind:'names',names:['shop']})}}};
  const registry={getSession:()=>session} as unknown as ConnectionRegistry;
  const confirm=vi.fn(async(_detail:string,_plan?:boolean)=>state.approve);
  const runBound=vi.fn(async({text}:{text:string})=>JSON.parse(text).kind==='planRequest'?
    {result:{type:'json',value:state.proposal}}:{result:{type:'text',text:'done'}});
  const host=new ToolBindings(registry,{runBound,cancel:vi.fn()} as unknown as ScriptHost,()=>[tool,driver],
    async()=>{},()=>state.owner,confirm,()=>state.private);
  const request:BindingRequest={tool:ref,connectionId:config.id,role:role.role,planDatabase:'shop'};
  const run=(token:string)=>host.run({tool:ref,text:'user input',tokens:[token],requestId:'run-1'});
  return {host,request,run,executeQuery,state,runBound,confirm,respond,reconnect:()=>{session={...session};}};
}

it('preserves a declared workbench across proposal and execution and rejects unknown views before querying',async()=>{
  const f=fixture();
  const {token}=await f.host.grant(f.request);
  const request={tool:f.request.tool,text:'test',tokens:[token],requestId:'plan-view'};
  await expect(f.host.run({...request,workbenchId:'unknown'})).rejects.toThrow();
  expect(f.runBound).not.toHaveBeenCalled();
  expect(f.executeQuery).not.toHaveBeenCalled();
  await f.host.run({...request,workbenchId:'plan'});
  expect(f.runBound).toHaveBeenCalledTimes(2);
  for(const [call] of f.runBound.mock.calls)expect(call).toMatchObject({workbenchId:'plan'});
});

it.each([['sqlite','EXPLAIN QUERY PLAN '],['mysql','EXPLAIN '],['postgresql','EXPLAIN VERBOSE ']])(
  'host owns the %s statement, verifies each run and delivers plan fields only',async(engine,prefix)=>{
    const f=fixture(engine);
    const {token}=await f.host.grant(f.request);
    expect(f.host.forConnection(f.request.connectionId)[0].planDatabase).toBe('shop');
    expect(f.executeQuery).not.toHaveBeenCalled();
    expect(await f.run(token)).toEqual({type:'text',text:'done'});
    expect(f.confirm.mock.calls[1]).toEqual([expect.stringContaining(prefix+sql),true]);
    expect(f.executeQuery.mock.calls[0].slice(0,2)).toEqual([prefix+sql,'shop']);
    const bodies=f.runBound.mock.calls.map(([req])=>JSON.parse(req.text));
    expect(bodies[0]).toMatchObject({kind:'planRequest',role:'planner',driver:engine,text:'user input',
      limits:{maxTimeoutMs:15000,maxPlanBytes:16384}});
    expect(bodies[1]).toMatchObject({kind:'connections',connections:[{plan:{mode:'estimated',
      format:engine==='postgresql'?'text':'table',truncated:false,warnings:[]}}]});
    expect(JSON.stringify(bodies)).toContain('scan');
    expect(JSON.stringify(bodies)).not.toMatch(/secret|shop|私有连接|SELECT|EXPLAIN|demo\.|password/);
    f.state.approve=false;
    await expect(f.run(token)).rejects.toThrow(/取消/);
    expect(f.executeQuery).toHaveBeenCalledTimes(1);
    expect(f.runBound).toHaveBeenCalledTimes(3);
  });

it('rejects hidden options, unsupported modes, multiple statements, direct plans and non-read sources before dispatch',async()=>{
  const f=fixture();
  for(const planDatabase of [undefined,'','shop\nprod','shop;','wrong']) {
    await expect(f.host.grant({...f.request,planDatabase})).rejects.toThrow();
  }
  await expect(f.host.grant({...f.request,selection:{database:'a',table:'t',columns:['c']}})).rejects.toThrow();
  const {token}=await f.host.grant(f.request);
  for(const invalid of [null,{sql},{...proposal,mode:'actual'},{...proposal,extra:true},{...proposal,timeoutMs:0},
    ...['EXPLAIN SELECT 1','EXPLAIN ANALYZE SELECT 1','SELECT 1; SELECT 2','DELETE FROM orders','SELECT private_fn()',
      'WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a','SELECT id INTO copy FROM t','SELECT 1 /* comment */',
      'SELECT 1\u202e','SELECT '+ '1'.repeat(8192)].map(sql=>({...proposal,sql}))]){
    f.state.proposal=invalid;
    await expect(f.run(token)).rejects.toThrow();
  }
  expect(f.executeQuery).not.toHaveBeenCalled();
  expect(f.confirm).toHaveBeenCalledTimes(1);
  f.state.private=true;
  expect(f.host.forConnection(f.request.connectionId)).toEqual([]);
  await expect(f.host.grant(f.request)).rejects.toThrow();
});

it.each(['mysql','postgresql','sqlite'])('refuses routine calls and fake plans on %s even when the connection is writable',async engine=>{
  const f=fixture(engine);
  const {token}=await f.host.grant(f.request);
  for(const sql of ['SELECT 1; UPDATE t SET n=1','SELECT f_change(2)','SELECT schema_name.fn(2)',
    'SELECT * FROM orders JOIN (SELECT alter_balance(1)) x ON true','SELECT @@version',
    'SELECT 1 /*! INTO OUTFILE */','WITH x AS (DELETE FROM orders) SELECT * FROM x','EXPLAIN SELECT 1']){
    f.state.proposal={mode:'estimated',sql};
    await expect(f.run(token)).rejects.toThrow();
  }
  expect(f.executeQuery).not.toHaveBeenCalled();
  expect(f.confirm).toHaveBeenCalledTimes(1);
});

it('validates the session again after native approval, before issuing EXPLAIN',async()=>{
  const f=fixture();
  const {token}=await f.host.grant(f.request);
  f.confirm.mockImplementationOnce(async()=>{f.reconnect();return true;});
  await expect(f.run(token)).rejects.toThrow(/失效/);
  expect(f.executeQuery).not.toHaveBeenCalled();
  expect(f.host.forConnection(f.request.connectionId)).toEqual([]);
});

it('discards late plans, protects driver errors and rejects result sets masquerading as plans',async()=>{
  const f=fixture();
  const {token}=await f.host.grant(f.request);
  f.executeQuery.mockRejectedValueOnce(Error('secret-host'));
  await expect(f.run(token)).rejects.toThrow(/无法获取预计执行计划/);
  f.executeQuery.mockImplementationOnce(async s=>f.respond(s,[{other:'private'}]));
  await expect(f.run(token)).rejects.toThrow();
  f.executeQuery.mockImplementationOnce(async s=>f.respond('SELECT 1',[{'QUERY PLAN':'scan'}]));
  await expect(f.run(token)).rejects.toThrow();
  f.executeQuery.mockImplementationOnce(async s=>f.respond(s,Array.from({length:200},()=>({'QUERY PLAN':'x'.repeat(180)}))));
  await f.run(token);
  const result=JSON.parse(f.runBound.mock.calls.at(-1)![0].text).connections[0].plan;
  expect(result.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(result.rawPlan))).toBeLessThanOrEqual(16384);
  f.executeQuery.mockImplementationOnce(async s=>{f.reconnect();return f.respond(s,[{'QUERY PLAN':'late'}]);});
  await expect(f.run(token)).rejects.toThrow();
  expect(f.runBound).toHaveBeenCalledTimes(6);
});

it('caps tabular plans at 128 complete records and accounts for escaped UTF-8 bytes',async()=>{
  const f=fixture('sqlite');
  const {token}=await f.host.grant(f.request);
  const deliver=async(count:number,detail:string)=>{
    f.executeQuery.mockImplementationOnce(async s=>f.respond(s,Array.from({length:count},
      (_,id)=>({id,parent:0,notused:0,detail}))));
    await f.run(token);
    return JSON.parse(f.runBound.mock.calls.at(-1)![0].text).connections[0].plan;
  };
  const exact=await deliver(128,'scan');
  expect(exact.truncated).toBe(false);
  const capped=await deliver(129,'scan');
  expect(capped.warnings).toEqual(['plan_rows_truncated']);
  expect(capped.rawPlan.rows).toEqual(exact.rawPlan.rows);
  const detail='索引"\n'.repeat(600);
  const wide=await deliver(5,detail);
  expect(wide.warnings).toEqual(['plan_truncated']);
  expect(wide.rawPlan.rows).toEqual([[0,0,0,detail],[1,0,0,detail]]);
  expect(Buffer.byteLength(JSON.stringify(wide.rawPlan))).toBeLessThanOrEqual(16384);
  await expect(deliver(1,'列'.repeat(6000))).rejects.toThrow(/无法获取预计执行计划/);
});

it('aborts in-flight requests on withdrawal and enforces the approved timeout even if a driver ignores it',async()=>{
  for(const action of ['revoke','timeout']){
    const f=fixture();
    const {token}=await f.host.grant(f.request);
    f.state.proposal={...proposal,timeoutMs:100};
    let started!:(signal:AbortSignal)=>void;
    const signal=new Promise<AbortSignal>(resolve=>{started=resolve;});
    f.executeQuery.mockImplementationOnce((_sql,_db,abort)=>{started(abort);return new Promise(()=>{});});
    const pending=f.run(token);
    const current=await signal;
    if(action==='revoke')f.host.revoke(token);
    await expect(pending).rejects.toThrow();
    expect(current.aborted).toBe(true);
    expect(f.runBound).toHaveBeenCalledTimes(1);
  }
});
