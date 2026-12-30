import {expect,it,vi} from 'vitest';
import {conversionTargets,precisePostgresColumns} from '../plugins/workbenches/data/src/main/io/conversionTargets';
import type {SqlAdapter} from '../sdk/adapter';
import type {ComparisonMapping} from '../src/shared/types/rowComparison';
import type {ColumnMeta} from '../src/shared/types/database';

const table={connectionId:'id',database:'sales',table:'offer'};
it('PostgreSQL 根据实际声明区分毫秒和微秒，拒绝缺失、错位或不一致的精度信息',async()=>{
  const columns=[{name:'id',type:'integer'},{name:'ts',type:'timestamp without time zone'},
    {name:'time',type:'time with time zone'}] as ColumnMeta[];
  const rows=[{field_name:'id',declared:'integer'},{field_name:'ts',declared:'timestamp(3) without time zone'},
    {field_name:'time',declared:'time(6) with time zone'}];
  const response=(data:typeof rows)=>({hasError:false,results:[{rows:data,rowCount:data.length}]});
  const query=vi.fn(async()=>response(rows));
  const adapter={capabilities:{'sql.bound-query':query}} as unknown as SqlAdapter;
  const read=(input=columns,signal=new AbortController().signal)=>
    precisePostgresColumns(adapter,{...table,schema:'test'},input,signal);
  await read(columns.slice(0,1));
  expect(query).not.toHaveBeenCalled();
  expect((await read()).map(c=>c.type)).toEqual(rows.map(r=>r.declared));
  expect(query).toHaveBeenCalledWith(expect.stringMatching(/pg_catalog\.format_type/),['test','offer'],'sales',expect.anything());
  expect(columns[1].type).toBe('timestamp without time zone');
  for(const data of [rows.slice(1),[...rows,rows[0]],[rows[0],rows[0],rows[2]],
      ...['time(3) without time zone','timestamp(3) with time zone','timestamp(8) without time zone','date','public.custom']
        .map(declared=>[rows[0],{...rows[1],declared},rows[2]])]){
    query.mockResolvedValueOnce(response(data));
    await expect(read()).rejects.toThrow(/时间精度/);
  }
  query.mockRejectedValueOnce(Error('private-catalog-info'));
  await expect(read()).rejects.toThrow(/时间精度/);
  await expect(read(columns,AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
});
const mapping:ComparisonMapping={kind:'pairs',key:'primary',stamp:'now',pairs:[
  {left:'sku',right:'sku'},
  {left:'name',right:'title',conversion:{engine:'mysql',from:'varchar(8)',to:'text',kind:'text'}},
]};
function setup(rows:{field_name:string;encoding:string}[],nullable=true) {
  const query=vi.fn(async()=>({hasError:false,results:[{rows,rowCount:rows.length}]}));
  const adapter={capabilities:{'sql.bound-query':query}} as unknown as SqlAdapter;
  const columns=[{name:'title',type:'text',nullable}] as ColumnMeta[];
  return {query,read:()=>conversionTargets({table,type:'mysql',adapter},columns,mapping,new AbortController().signal)};
}
it('核对实际目标列的字符集、非空约束，缺少或重复元数据时拒绝',async()=>{
  const info={field_name:'title',encoding:'utf8mb3'};
  const f=setup([info],false);
  const check=await f.read();
  expect(f.query).toHaveBeenCalledWith(expect.stringMatching(/information_schema/i),['sales','offer'],'sales',expect.anything());
  expect(()=>check('name','账单')).not.toThrow();
  expect(()=>check('name','账单🧾')).toThrow(/字符集/);
  expect(()=>check('name',null)).toThrow(/空值/);
  const ascii=await setup([{...info,encoding:'ascii'}]).read();
  expect(()=>ascii('name','账单')).toThrow(/字符集/);
  expect(()=>ascii('name',null)).not.toThrow();
  const utf8=await setup([{...info,encoding:'utf8mb4'}]).read();
  expect(()=>utf8('name','账单🧾')).not.toThrow();
  for (const data of [[],[info,info],[{...info,field_name:'other'}]]) await expect(setup(data).read()).rejects.toThrow(/字符集/);
});
