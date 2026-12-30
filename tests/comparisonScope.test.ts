import {expect,it,vi} from 'vitest';
import type {SqlSchemaSession} from '../sdk/adapter';
import type {ConnectionRegistry} from '../src/main/drivers/registry';
import {captureScope} from '../plugins/workbenches/data/src/main/io/comparisonScope';
import type {TransferTable} from '../src/shared/types/transfer';

const sql='SELECT EXTRACT(EPOCH FROM pg_catalog.pg_postmaster_start_time())::text AS cb_started';
const started='1750000000.123456';
const other='1750000123.654321';
const left={connectionId:'left',database:'shop',schema:'public',table:'products'};
const columns=['id','price'].map(name=>({name,type:'integer',primaryKey:name==='id',nullable:false,defaultValue:null}));

function result(value:unknown) {
  return {hasError:false,totalDurationMs:1,results:[{
    sql,columns:[{name:'cb_started'}],rows:[{cb_started:value}],rowCount:1,durationMs:1,
  }]};
}

function fixture(target:Partial<TransferTable>={},type='postgresql') {
  const right={...left,connectionId:'right',...target};
  const adapter=(identity:string,value:string)=>{
    const inspect:SqlSchemaSession=async ({database,schema,table},work)=>work({
      inspect:async()=>({
        identity:identity.repeat(64),revision:'a'.repeat(64),addableColumns:[],addableIndexes:[],
        structure:{database,schema,table,columns,indexes:[],foreignKeys:[],ddl:''},
      }),
      statement:()=>{throw Error('unexpected statement');},
      execute:async()=>{throw Error('unexpected write');},
    });
    return {
      executeQuery:vi.fn(async (_sql:string,_database:string,_signal:AbortSignal)=>result(value)),
      capabilities:{'sql.schema-session':inspect,'sql.verified-merge':vi.fn(),'sql.committed-stream':true},
    };
  };
  // Different addresses give different relation digests even for one physical PostgreSQL table.
  const a=adapter('a',started),b=adapter('b',other);
  const session={config:{type,env:'local',readOnly:false}};
  const registry={getSession:()=>session,getSqlAdapter:(id:string)=>id===left.connectionId?a:b} as unknown as ConnectionRegistry;
  const controller=new AbortController();
  const capture=(actual=columns)=>captureScope(registry,left,right,[columns,actual],[],controller.signal);
  return {a,b,capture,controller};
}

it('rejects a mismatch between the mapped temporal declaration and the verified table snapshot',async()=>{
  for (const [engine,type] of [['postgresql','timestamp(6) without time zone'],['mysql','datetime(3)']]) {
    const {capture}=fixture({table:'target'},engine);
    const result=await capture([columns[0],{...columns[1],type}]);
    expect(result.sync.disabled).toBeTruthy();
  }
});

it('blocks same-table aliases even when equivalent PostgreSQL start times use different precision',async()=>{
  const {a,b,capture,controller}=fixture();
  a.executeQuery.mockResolvedValue(result('1750000000.123'));
  b.executeQuery.mockResolvedValue(result('1750000000.123000'));
  const scope=await capture();
  expect(scope.sync.disabled).toBeTruthy();
  expect(JSON.stringify(scope.sync)).not.toContain('1750000000');
  for(const db of [a,b]) expect(db.executeQuery).toHaveBeenCalledWith(sql,'shop',controller.signal);
  await expect(scope.recheck(controller.signal)).rejects.toThrow();
});

it('pins both servers, detects a replacement even while their start times remain distinct',async()=>{
  for(const side of ['a','b'] as const) {
    const f=fixture();
    const scope=await f.capture();
    expect(scope.sync).toEqual({production:false});
    const signal=new AbortController().signal;
    await scope.recheck(signal);
    for(const db of [f.a,f.b]) expect(db.executeQuery).toHaveBeenLastCalledWith(sql,'shop',signal);
    f[side].executeQuery.mockResolvedValue(result('1750000001.010101'));
    await expect(scope.recheck(signal)).rejects.toThrow(/重新对比/);
  }
});

it('keeps comparisons read-only on missing, malformed, ambiguous or inaccessible evidence',async()=>{
  const valid=result(other);
  for(const bad of [result(null),result(1750000000),result(''),result('not-a-time'),result('1.2e9'),
    {...valid,hasError:true},{...valid,results:[]},{...valid,results:[...valid.results,...valid.results]}]) {
    const f=fixture();
    f.b.executeQuery.mockResolvedValue(bad);
    expect((await f.capture()).sync.disabled).toBeTruthy();
  }
  const f=fixture();
  const scope=await f.capture();
  f.b.executeQuery.mockRejectedValue(Error('private details '+other));
  await expect(scope.recheck(f.controller.signal)).rejects.toThrow(/重新对比/);
  const blocked=await f.capture();
  expect(blocked.sync.disabled).toBeTruthy();
  expect(JSON.stringify(blocked.sync)).not.toMatch(/private details|1750000123/);
});

it('checks only cross-connection PostgreSQL tables with identical qualified names',async()=>{
  for(const f of [fixture({database:'other'}),fixture({schema:'audit'}),fixture({table:'archived'}),
    fixture({},'mysql'),fixture({},'sqlite')]) {
    const scope=await f.capture();
    expect(scope.sync.disabled).toBeUndefined();
    await scope.recheck(f.controller.signal);
    for(const db of [f.a,f.b]) expect(db.executeQuery).not.toHaveBeenCalled();
  }
});

it('propagates cancellation during the first probe without reading the other server',async()=>{
  const f=fixture();
  f.a.executeQuery.mockImplementation(async()=>{
    f.controller.abort();
    return result(started);
  });
  await expect(f.capture()).rejects.toMatchObject({name:'AbortError'});
  expect(f.b.executeQuery).not.toHaveBeenCalled();
});
