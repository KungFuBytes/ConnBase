import {expect,it,vi} from 'vitest';
import {previewDml} from '../plugins/workbenches/data/src/main/ipc/dmlPreview';
import type {ConnectionRegistry} from '../src/main/drivers/registry';
import type {SqlParameter} from '../src/shared/utils/sqlParameters';
import {calculateColumn} from '../src/main/ipc/dmlCalculation';

function fixture(type='INT',cells:(string|null)[]=['-9','2',null]) {
  const executeQuery=vi.fn(async(sql:string)=>({hasError:false,results:[{
    columns:[{name:'cb_total'},{name:'cb_0'},{name:'cb_1'}],
    rows:cells.map((val,i)=>({cb_total:String(cells.length),cb_0:String(i),cb_1:val})),
  }]}));
  const adapter={executeQuery,getTableStructure:vi.fn(async()=>({database:'db',table:'items',
    columns:[{name:'id',type:'INT',primaryKey:true},{name:'qty',type,primaryKey:false}]}))};
  const config={type:'mysql',env:'dev',readOnly:true,name:'sample',id:'a'};
  const registry={getSqlAdapter:()=>adapter,getSession:()=>({config})} as unknown as ConnectionRegistry;
  const audit=vi.fn(),approve=vi.fn(async()=>true);
  const run=(expression:string,params:SqlParameter[]=[])=>previewDml(registry,{connectionId:'a',database:'db',
    requestId:'x',sql:'UPDATE items SET qty='+expression+' WHERE id>=0',params},{audit,approve,check(){}});
  return {run,audit,approve,executeQuery};
}

it('computes distinct proposed values locally, including NULL and a bound step, without sending assignments',async()=>{
  const f=fixture();
  for (const [expr,values] of [
    ['qty*3',['-27','6',null]],['qty-5',['-14','-3',null]],['qty - -5',['-4','7',null]],
    ['ABS(qty)',['9','2',null]],['COALESCE(qty, 0)',['-9','2','0']],
  ] as const) {
    const p=await f.run(expr);
    expect(p.columns[1]).toMatchObject({computed:true,proposed:values});
    expect(p.rows).toEqual([['0','-9'],['1','2'],['2',null]]);
  }
  const result=await f.run('qty+:secret',[{name:'secret',type:'number',value:'7234'}]);
  expect(result.columns[1].proposed).toEqual(['7225','7236',null]);
  expect(JSON.stringify(f.executeQuery.mock.calls)).not.toMatch(/ABS\(|COALESCE\(|7234|secret|UPDATE/);
  expect(JSON.stringify(f.audit.mock.calls)).not.toMatch(/7234|secret|7225/);
});

it('keeps exact fixed-point and bigint arithmetic, and refuses overflow or unreliable inputs',async()=>{
  const money=fixture('decimal(12,2)',['12.35','-12.35','0.00']);
  expect((await money.run('qty*1.10')).columns[1].proposed).toEqual(['13.59','-13.59','0.00']);
  const big=fixture('BIGINT',['9007199254740993']);
  expect((await big.run('qty+1')).columns[1].proposed).toEqual(['9007199254740994']);
  await expect(fixture('INT',['2147483647']).run('qty+1')).rejects.toThrow('范围');
  await expect(fixture('DECIMAL(3,2)',['9.99']).run('qty+1')).rejects.toThrow('范围');
  await expect(fixture('BIGINT',['-9223372036854775808']).run('ABS(qty)')).rejects.toThrow('范围');
  await expect(fixture('INT UNSIGNED',['0']).run('qty-1')).rejects.toThrow('范围');
  await expect(fixture('text').run('qty+1')).rejects.toThrow('整数');
  await expect(fixture('FLOAT').run('qty+1')).rejects.toThrow('整数');
  await expect(fixture('INT').run('qty*0.8')).rejects.toThrow();
  await expect(fixture('INT',['1e4']).run('qty+1')).rejects.toThrow();
  await expect(fixture('INT').run('qty+:n',[{name:'n',type:'text',value:'99'}])).rejects.toThrow();
  const add=calculateColumn('sqlite','INTEGER',{op:'+',value:'1',bound:false});
  expect(()=>add('1.0')).toThrow();
  expect(()=>calculateColumn('sqlite','NUMERIC(6,2)',{op:'+',value:'1',bound:false})).toThrow();
});
