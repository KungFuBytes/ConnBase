import {expect,it} from 'vitest';
import {resolveMapping} from '../plugins/workbenches/data/src/main/io/comparisonMapping';
import {ComparisonError} from '../src/shared/utils/comparisonRows';
import type {ComparisonMapping,ComparisonMappingChoices} from '../src/shared/types/rowComparison';

const columns=(names:string[])=>names.map((name,i)=>({name,type:'int',primaryKey:i===0}));
const catalog:ComparisonMappingChoices={kind:'mapping',engine:'sqlite',stamp:'stamp',
  left:columns(['id','sku','internal','price','extra']),
  right:columns(['id','approval','amount','code','internal'])};
const pairs=[{left:'sku',right:'code'},{left:'price',right:'amount'}];
const omitted={left:['internal','extra'],right:['approval','internal']};
const mapping={kind:'partial',key:'unique',stamp:'stamp',pairs,omitted} as const;
const resolve=(input:unknown)=>resolveMapping(input as ComparisonMapping,'unique',catalog);

it('requires explicit per-side omissions in physical order, even when names overlap',()=>{
  expect([...resolve(mapping)!]).toEqual([['sku','code'],['price','amount']]);
  for (const patch of [
    {kind:'pairs'}, {key:'primary'}, {stamp:'stale'}, {unused:true}, {omitted:null},
    {omitted:{left:omitted.left}}, {omitted:{...omitted,extra:true}},
    {omitted:{...omitted,left:['extra','internal']}}, {omitted:{...omitted,right:['approval']}},
    {omitted:{...omitted,left:['internal','internal']}}, {omitted:{...omitted,right:['id','approval','internal']}},
    {pairs:[...pairs].reverse()}, {pairs:[pairs[0],pairs[0]]}, {pairs:[pairs[0],{left:'price',right:'code'}]},
    {pairs:[pairs[0],{left:'price',right:'id'}]}, {pairs:[pairs[0],{left:'id',right:'amount'}]},
    {pairs:[pairs[0],{...pairs[1],type:'int'}]},
  ]) expect(()=>resolve({...mapping,...patch})).toThrow(ComparisonError);
  expect(()=>resolveMapping(mapping,'primary',catalog)).toThrow(ComparisonError);
});

it('allows one-sided extras but never uses partial to replace a full mapping',()=>{
  const left=columns(['id','sku','price']);
  const right=columns(['id','code','amount']);
  const onlyRight={...mapping,omitted:{left:[],right:omitted.right}};
  expect(resolveMapping(onlyRight,'unique',{...catalog,left})?.size).toBe(2);
  const onlyLeft={...mapping,omitted:{left:omitted.left,right:[]}};
  expect(resolveMapping(onlyLeft,'unique',{...catalog,right})?.size).toBe(2);
  const full={...mapping,omitted:{left:[],right:[]}};
  expect(()=>resolveMapping(full,'unique',{...catalog,left,right})).toThrow(ComparisonError);
  expect(()=>resolveMapping(onlyLeft,'unique',{...catalog,right:[right[0],right[1],{...right[2],type:'text'}]}))
    .toThrow(ComparisonError);
});

it('never pairs ambiguous SQL types by display label, while allowing an explicit omission',()=>{
  for (const type of ['USER-DEFINED','ARRAY','user-defined','array']) {
    const ambiguous=(columns:typeof catalog.left,index:number)=>columns.map((c,i)=>i===index?{...c,type}:c);
    const source={...catalog,left:ambiguous(catalog.left,3),right:ambiguous(catalog.right,2)};
    expect(()=>resolveMapping(mapping,'unique',source)).toThrow(ComparisonError);
    const omittedTypes={...catalog,left:ambiguous(catalog.left,2),right:ambiguous(catalog.right,1)};
    expect(resolveMapping(mapping,'unique',omittedTypes)?.size).toBe(2);
  }
  const labels={...catalog,left:catalog.left.map(c=>c.name==='price'?{...c,type:"enum('USD','GBP')"}:c),
    right:catalog.right.map(c=>c.name==='amount'?{...c,type:"enum('usd','GBP')"}:c)};
  expect(()=>resolveMapping(mapping,'unique',labels)).toThrow(ComparisonError);
});
