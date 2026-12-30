import { expect,it } from 'vitest';
import { AtomicRows } from '../plugins/workbenches/data/src/main/io/atomicOrder';

const tables=['staff','teams'].map(table=>({database:'sample',connectionId:'target',table}));
const insert={action:'insert',before:null} as const;

it('两表交错的长链无递归深度限制，预览只公开前八段',()=>{
  const planner=new AtomicRows(tables,false);
  const n=5000,links=[planner.link(),planner.link()];
  // Every row in each table needs a different row in the other table.
  // Input arrives table by table in the opposite order to the first write.
  for (const table of [0,1]) for (let j=0;j<n;j++) {
    const id=2*j+1-table;
    planner.begin(table,{id},insert);
    links[table].offer(String(id));
    if (id) links[1-table].need(String(id-1));
  }
  const {order,segments,preview}=planner.schedule();
  expect(segments).toHaveLength(n*2);
  expect(preview).toEqual({segments:n*2,first:Array.from({length:8},(_,i)=>({table:i%2?'staff':'teams',rows:1}))});
  expect(order[0]).toEqual(Array.from({length:n},(_,i)=>i));
  expect(order[1]).toEqual(order[0]);
  expect(planner.input).toEqual(tables.map(()=>({rows:[],before:[]})));
});
it('相同摘要在不同外键之间不能互相抵消，重复提供父键时停止',()=>{
  const plan=new AtomicRows(tables,false);
  const a=plan.link(),b=plan.link();
  plan.begin(0,{id:1},insert);
  a.need('same');
  plan.begin(1,{id:2},insert);
  b.offer('same');
  expect(plan.schedule().segments.map(s=>s.table)).toEqual([0,1]);
  plan.begin(1,{id:3},insert);
  expect(()=>b.offer('same')).toThrow(/同一个父键/);
});
it('限制按整批累加，不能把超限的数据拆到另一张表',()=>{
  const plan=new AtomicRows(tables,false);
  const row={text:'汉'.repeat(2048)};
  for (let i=0;i<3000;i++) plan.begin(0,row,insert);
  expect(()=>{for (let i=0;i<3000;i++) plan.begin(1,row,insert);}).toThrow(/32 MiB/);
});
