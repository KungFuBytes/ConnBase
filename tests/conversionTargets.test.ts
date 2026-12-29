import {expect,it,vi} from 'vitest';
import {conversionTargets} from '../src/main/io/conversionTargets';
import type {SqlAdapter} from '../sdk/adapter';
import type {ComparisonMapping} from '../src/shared/types/rowComparison';
import type {ColumnMeta} from '../src/shared/types/database';

const table={connectionId:'id',database:'sales',table:'offer'};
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
