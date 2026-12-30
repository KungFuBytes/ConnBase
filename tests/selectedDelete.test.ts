import {expect,it,vi} from 'vitest';
import type {SqlVerifiedDelete} from '../sdk/adapter';
import {SelectedDelete} from '../plugins/workbenches/data/src/main/io/selectedDelete';
import type {IoJob} from '../src/main/io/jobs';
import type {ComparisonData} from '../plugins/workbenches/data/src/main/io/largeComparison';
import type {ConnectionRegistry} from '../src/main/drivers/registry';
import type {ComparedRow,ComparisonSummary} from '../src/shared/types/rowComparison';
import {validDeletePreview} from '../plugins/workbenches/data/src/renderer/components/workbench/SelectedDelete';
import {validPage} from '../plugins/workbenches/data/src/renderer/components/workbench/SelectedSync';

const expected='1'.repeat(64),key={id:42},right={...key,label:'delete me'};
const visible:ComparedRow={key,right,status:'right',different:[]};
const full={...visible,right:{...right,ignored:'original'}};
const summary:ComparisonSummary={kind:'report',match:{kind:'primary'},mapping:{kind:'names'},keys:['id'],
  fields:['label'],ignored:['ignored'],excluded:[],deletion:{},leftRows:0,rightRows:1,
  sync:{production:true},counts:{changed:0,left:0,right:1,same:0},token:'report'};

function fixture(){
  const state={allowed:true,appears:false,lost:false};
  const progress=vi.fn(),controller=new AbortController(),job:IoJob={signal:controller.signal,progress};
  const remove=vi.fn<SqlVerifiedDelete>(async(req,ready)=>{
    if(req.action==='apply') {
      await ready();
      if(state.lost)throw Error('private database text');
    }
    return expected;
  });
  const bound=vi.fn(async(sql:string,values:unknown[])=>{
    expect(values).toEqual([42]);
    return {hasError:false,results:[{sql,rowCount:1,rows:[{cb_hit:state.appears?1:0}],columns:[{name:'cb_hit'}]}]};
  });
  const adapter={capabilities:{'sql.bound-query':bound,'sql.verified-delete':remove}};
  const registry={getSession:()=>({config:{type:'sqlite'}}),getSqlAdapter:()=>adapter} as unknown as ConnectionRegistry;
  const data={summary,scope:{sync:summary.sync,recheck:async()=>{}},deleteIdentity:expected,
    left:{database:'main',table:'src',connectionId:'left'},right:{database:'main',table:'dst',connectionId:'right'},
    spool:{async *blocks(){yield [full]}}} as unknown as ComparisonData;
  const exchange=vi.fn(async()=>true),approve=vi.fn(async()=>state.allowed);
  const session=new SelectedDelete(data,registry,approve,exchange);
  const id=session.id(visible)!;
  const preview=async()=>{
    const result=await session.run({action:'deletePreview',requestId:'test',token:'report',selected:[id]},job,()=>{});
    if(result.kind!=='deletePreview')throw Error('missing preview');
    return result;
  };
  const apply=(approval:string)=>session.run({action:'deleteApply',requestId:'test',token:'report',approval,
    confirmTable:'dst',confirmRows:1},job,()=>{});
  return {state,id,preview,apply,remove,approve,exchange,bound,progress,controller,session};
}

it('binds handles to right-only rows and validates every physical original in the review',async()=>{
  const {id,preview,session}=fixture();
  const plan=await preview(),selection=new Map([[id,visible]]);
  expect(session.id({...visible,status:'changed'})).toBeNull();
  const page={kind:'page' as const,matched:1,page:1,rows:[visible],rowIds:[null],deleteIds:[id]};
  expect(validPage(page,summary,selection)).toBe(true);
  expect(validPage({...page,rowIds:[id]},summary,selection)).toBe(false);
  expect(validPage({...page,deleteIds:[null]},summary,selection)).toBe(false);
  expect(validPage(page,{...summary,deletion:{disabled:'denied'}},selection)).toBe(false);
  expect(validDeletePreview(plan,summary,selection)).toBe(true);
  for(const original of [right,{...full.right,label:'changed'},{...full.right,extra:1}]) {
    expect(validDeletePreview({...plan,rows:[{id,original}]},summary,selection)).toBe(false);
  }
  expect(validDeletePreview({...plan,production:false},summary,selection)).toBe(false);
});

it('refuses a denied production write and consumes that confirmation',async()=>{
  const {preview,apply,state,remove,approve,exchange}=fixture();
  const plan=await preview();
  state.allowed=false;
  await expect(apply(plan.approval)).rejects.toThrow('生产环境');
  await expect(apply(plan.approval)).rejects.toThrow('失效');
  expect(approve).toHaveBeenCalledOnce();
  expect(exchange).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
});

it('expires old confirmations, including while the native prompt is open',async()=>{
  const {preview,apply,remove,approve}=fixture();
  const old=await preview();
  await preview();
  await expect(apply(old.approval)).rejects.toThrow('失效');
  const plan=await preview();
  try {
    approve.mockImplementationOnce(async()=>{vi.spyOn(Date,'now').mockReturnValue(plan.expiresAt);return true});
    await expect(apply(plan.approval)).rejects.toThrow('失效');
    expect(remove).toHaveBeenCalledTimes(3);
  } finally {vi.restoreAllMocks()}
});

it('rechecks the source inside the target transaction and vetoes late matches',async()=>{
  const {preview,apply,state,remove,progress}=fixture();
  const plan=await preview();
  remove.mockImplementationOnce(async(_req,ready)=>{state.appears=true;await ready();return expected});
  await expect(apply(plan.approval)).rejects.toThrow('左方');
  expect(progress).not.toHaveBeenCalledWith('commit',1,1);
});

it('withholds commit on cancellation and never describes a missing receipt as a rollback',async()=>{
  const a=fixture();
  const plan=await a.preview();
  a.remove.mockImplementationOnce(async(_req,ready)=>{a.controller.abort();await ready();return expected});
  await expect(a.apply(plan.approval)).rejects.toMatchObject({name:'AbortError'});
  const b=fixture();
  b.state.lost=true;
  await expect(b.apply((await b.preview()).approval)).rejects.toThrow('无法确认删除提交结果');
  expect(b.progress).toHaveBeenCalledWith('commit',1,1);
});
