import {describe, expect, it} from 'vitest';
import { explainRows, resultSlice, resultOrder } from '../plugins/workbenches/data/src/renderer/components/workbench/queryResultModel';

describe('Result set presentation', () => {
  it('filters nulls and literals, keeps stable numeric sorting, and never mutates source data', () => {
    const rows = [{n:10},{n:null},{n:2},{n:2}];
    expect(resultOrder(rows,'',{name:'n',direction:1})).toEqual([2,3,0,1]);
    expect(resultOrder(rows,'NULL')).toEqual([1]);
    expect(resultOrder(rows,'2')).toEqual([2,3]);
    expect(rows.map(row=>row.n)).toEqual([10,null,2,2]);
  });
  it('retains full logical height while rendering the last visible rows', () => {
    const page=resultSlice(200000,200000*28-560,560);
    expect(page.end).toBe(200000);
    expect(page.start).toBeGreaterThan(199950);
    expect(resultSlice(0,0,0)).toEqual({start:0,end:0});
  });
  it('marks actual plan operations and retains the provided estimates and tree structure', () => {
    expect(explainRows('mysql',[{table:'log',type:'ALL',key:null,rows:'1823',Extra:'Using where'}])[0])
      .toMatchObject({operation:'ALL',target:'log',estimate:'1823',scan:true});
    expect(explainRows('sqlite',[{id:2,parent:0,detail:'SCAN log'},{id:3,parent:2,detail:'SEARCH t USING INDEX k'}]).map(n=>n.depth)).toEqual([0,1]);
    expect(explainRows('postgresql',[{'QUERY PLAN':'Seq Scan on t  (cost=0.00..14.00 rows=21 width=4)'}])[0])
      .toMatchObject({estimate:'21',scan:true});
    expect(explainRows('mysql',[{unrecognized:123}])).toEqual([]);
  });
});
