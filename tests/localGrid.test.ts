import { describe,expect,it } from 'vitest';
import { localGrid,type LocalGridFilter } from '../plugins/workbenches/data/src/renderer/components/workbench/localGrid';

const empty:LocalGridFilter={field:'',value:'',query:'',sort:''};
const column=(values:unknown[],filter:Partial<LocalGridFilter>={})=>
  localGrid(values.map(x=>({x})),['x'],{...empty,field:'x',...filter});

describe('本页筛选和排序',()=>{
  it('按指定列或整页做不分大小写的字面包含，不检查隐藏字段',()=>{
    const rows=[{id:1,a:'[SQL] %_',b:'北京',hidden:'secret'},{id:2,a:' 上海 ',b:'[sql] %_',hidden:'secret'}];
    const read=(query:string,field='')=>localGrid(rows,['id','a','b'],{...empty,field,query});
    expect(read('[sQl] %_')).toEqual({indices:[0,1],values:[]});
    expect(read('[sQl] %_','b').indices).toEqual([1]);
    expect(read(' 上海 ').indices).toEqual([1]);
    expect(read('^.*$').indices).toEqual([]);
    expect(read('secret').indices).toEqual([]);
    expect(read('2').indices).toEqual([1]);
    expect(read('北京','missing')).toEqual({indices:[],values:[]});
  });

  it('精确选项不受关键词和排序影响，并与关键词取交集',()=>{
    const rows=['Shanghai','南京','shanghai','Shanghai'];
    const {values}=column(rows);
    expect(values.map(v=>v.label)).toEqual(['Shanghai','南京','shanghai']);
    const filtered=column(rows,{query:'SH',value:values[0].key,sort:'desc'});
    expect(filtered).toEqual({indices:[0,3],values});
    expect(column(rows,{query:'南',value:values[0].key}).indices).toEqual([]);
    expect(column(rows,{value:'stale'}).indices).toEqual([]);
  });

  it('区分 SQL 空值、空字符串、布尔、文本和数字，不把值拼进 DOM 键',()=>{
    const rows=[null,'NULL','','空字符串',false,'false',3,'3',3n,'"NULL"','  ','private-value'];
    const {values}=column(rows);
    expect(values.slice(0,4).map(v=>v.label)).toEqual(['NULL','"NULL"','空字符串','"空字符串"']);
    expect(values.at(-1)?.label).toBe('private-value');
    expect(values.every(v=>v.key && !v.key.includes('private-value'))).toBe(true);
    expect(new Set(values.map(v=>v.label)).size).toBe(rows.length);
    values.forEach(({key},i)=>expect(column(rows,{value:key}).indices).toEqual([i]));
  });

  it('数值按大小，长数字文本按文本，相同值和空值维持原顺序',()=>{
    const nums=[null,10,-1,2,10,null,9007199254740993n,9007199254740992n];
    expect(column(nums,{sort:'asc'}).indices).toEqual([2,3,1,4,7,6,0,5]);
    expect(column(nums,{sort:'desc'}).indices).toEqual([6,7,1,4,3,2,0,5]);
    expect(column(['2','10','9007199254740993','9007199254740992'],{sort:'asc'}).indices).toEqual([1,0,3,2]);
    expect(column([false,true,null,false],{sort:'desc'}).indices).toEqual([1,0,3,2]);
    expect(column([new Date(1000),null,new Date(0)],{sort:'asc'}).indices).toEqual([2,0,1]);
  });

  it('保留全部值入口，截短后的重名和真实文本中的消歧后缀也不混淆',()=>{
    const values=['全部值','"全部值"','原文（第 4 项）','原文','原文（第 4 项）（第 4 项）'];
    const long='茶'.repeat(200);
    const rows=[...values,long+'甲'+long,long+'乙'+long,long+'丙'+long];
    const list=column(rows).values;
    expect(list[0].label).toBe('"全部值"');
    expect(new Set(['全部值',...list.map(v=>v.label)]).size).toBe(rows.length+1);
    list.forEach(({key},i)=>expect(column(rows,{value:key}).indices).toEqual([i]));
  });

  it('比较结构化字段时区分对象和字符串，并对异常值保持可用',()=>{
    const a={name:'桂花',qty:2},b={qty:2,name:'桂花'};
    const rows=[a,b,JSON.stringify(a),new Date(NaN),{qty:3n},undefined];
    const {values}=column(rows);
    expect(column(rows,{query:'桂花'}).indices).toEqual([0,1,2]);
    expect(column(rows,{value:values[0].key}).indices).toEqual([0,1]);
    expect(new Set(values.map(v=>v.label)).size).toBe(5);
  });

  it('长文本完整匹配，二进制按有效字节比较，选项保持简短',()=>{
    const long='x'.repeat(200_000);
    const a=new Uint8Array(65536),b=a.slice();
    b[40000]=128;
    const rows=[long+'1'+long,long+'2'+long,a,b,new Uint8Array(65538).subarray(1,-1)];
    const {values}=column(rows);
    expect(values).toHaveLength(4);
    expect(values.every(v=>v.key.length<64 && v.label.length<=160)).toBe(true);
    expect(new Set(values.map(v=>v.label)).size).toBe(4);
    expect(column(rows,{query:'x2x'}).indices).toEqual([1]);
    expect(column(rows,{value:values[2].key}).indices).toEqual([2,4]);
    expect(column(rows,{value:values[3].key}).indices).toEqual([3]);
  });

  it('只读取一次待排序的列，不重排原页，无选中列时保留行序',()=>{
    let reads=0;
    const rows=Array.from({length:500},(_,i)=>Object.freeze({get x(){reads++;return i%3;}}));
    Object.freeze(rows);
    const {indices}=localGrid(rows,['x'],{...empty,field:'x',sort:'desc'});
    expect(indices.slice(0,4)).toEqual([2,5,8,11]);
    expect(reads).toBe(500);
    expect(localGrid(rows,['x'],{...empty,sort:'desc'}).indices).toEqual(rows.map((_,i)=>i));
    expect(localGrid([],['x'],empty)).toEqual({indices:[],values:[]});
  });
});
