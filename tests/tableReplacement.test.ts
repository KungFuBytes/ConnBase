import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { describe,it,expect,vi } from 'vitest';
import type { SqlBatch,SqlVerifiedReplace } from '../sdk/adapter';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import type { ReplaceRequest } from '../src/shared/types/transfer';
import { IoJobs } from '../src/main/io/jobs';
import { TableReplacements } from '../plugins/workbenches/data/src/main/io/tableReplacement';
import { ProductionDeclined } from '../src/main/ipc/production';

const source={connectionId:'origin',database:'shop',table:'items'};
const target={connectionId:'archive',database:'history',table:'items_copy'};
const mapping=[{source:'id',target:'id'},{source:'name',target:'label'}];
const window=()=>Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:()=>{}}) as unknown as WebContents;
function setup(convert=false) {
  const owner=window(),jobs=new IoJobs();
  const state={epoch:0,identity:'t1',sourceRevision:'r1',lost:false,swap:false,readonly:false,broken:false,
    input:[{id:3,name:'row-private'}] as SqlBatch,previous:Array.from({length:26},(_,id)=>({id,label:'old-'+id})) as SqlBatch};
  const write=vi.fn();
  const replace:SqlVerifiedReplace=async(req,review,verified)=>{
    const rows=await review({identity:state.identity,rows:structuredClone(state.previous)});
    if (req.preview) return;
    if (state.broken) return;
    write(rows);
    verified();
    if (state.lost) throw Error('提交结果未知：private endpoint');
  };
  const getTableStructure=async(database:string,table:string)=>({database,table,foreignKeys:[],columns:[
    {name:'id',primaryKey:true,type:'int',nullable:false},{name:database==='shop'?'name':'label',primaryKey:false,nullable:true,
      type:convert && database!=='shop'?'int':'varchar(80)'},
  ]});
  const inspect=async()=>({identity:'source',revision:state.sourceRevision});
  const origin={getTableStructure,capabilities:{
    'sql.schema-session':async (_:unknown,work:(s:unknown)=>Promise<void>)=>work({inspect}),
    'sql.stream-rows':async (_:unknown,push:(rows:SqlBatch)=>Promise<void>)=>{
    if(state.input.length)await push(structuredClone(state.input));
  }}};
  const dest={getTableStructure,capabilities:{'sql.verified-replace':replace}};
  const registry={getSqlAdapter:(id:string)=>id==='origin'?origin:state.swap?{...dest}:dest,
    getSession:()=>({config:{type:'mysql',readOnly:state.readonly}})} as unknown as ConnectionRegistry;
  const approve=vi.fn(async()=>{});
  const manager=new TableReplacements(registry,approve);
  const run=(req:ReplaceRequest,who=owner)=>jobs.run(who,req.requestId,job=>manager.run(who,req,job,()=>{},state.epoch));
  const preview=(extra:object={})=>run({action:'preview',source,target,mapping,requestId:randomUUID(),...extra});
  const token=async()=>{
    const p=await preview();
    if(p.kind!=='preview')throw Error(JSON.stringify(p));
    expect(p).toMatchObject({before:26,after:1,fields:['id','label'],keys:['id']});
    expect(JSON.stringify(p)).not.toContain('private');
    return p.token;
  };
  const page=(token:string,offset=0,side:'after'|'before'='before',who=owner)=>
    run({action:'page',token,offset,side,requestId:randomUUID()},who);
  const apply=(token:string,extra:object={})=>run({action:'apply',token,confirmTable:target.table,confirmRows:26,requestId:randomUUID(),...extra});
  return {owner,state,write,approve,preview,token,page,apply};
}

describe('整表覆盖',()=>{
  it('先转换再分页审阅，不允许覆盖时丢失前导零',async()=>{
    const f=setup(true);
    f.state.input=[{id:1,name:'001'}];
    expect(await f.preview()).toMatchObject({kind:'error',message:expect.stringMatching(/第 1 行.*前导零/)});
    f.state.input=[{id:1,name:'7'}];
    const token=await f.token();
    expect(await f.page(token,0,'after')).toMatchObject({rows:[{id:1,label:7}]});
    f.state.input=[{id:1,name:'007'}];
    expect(await f.apply(token)).toMatchObject({kind:'error'});
    expect(f.write).not.toHaveBeenCalled();
  });
  it('主进程保管两侧全表，按新列名分页，每个预览只能提交一次',async()=>{
    const f=setup(),token=await f.token();
    expect(await f.page(token,25)).toMatchObject({kind:'page',rows:[{id:25,label:'old-25'}]});
    expect(await f.page(token,0,'after')).toMatchObject({kind:'page',rows:[{id:3,label:'row-private'}]});
    expect(await f.page(token,0,'after',window())).toMatchObject({kind:'error'});
    expect(await f.page(token,-1)).toMatchObject({kind:'error'});
    expect(f.write).not.toHaveBeenCalled();
    expect(await f.apply(token)).toEqual({kind:'done',deleted:26,inserted:1});
    expect(f.approve).toHaveBeenCalledWith(target,26,1);
    expect(f.write).toHaveBeenCalledWith([{id:3,label:'row-private'}]);
    expect(await f.apply(token)).toMatchObject({kind:'error'});
    expect(await f.page(token)).toMatchObject({kind:'error'});
    expect(f.owner.listenerCount('destroyed')).toBe(0);
  });
  it.each(['source','sourceRevision','target','identity','swap','readonly','epoch','close','declined','count','name','injected'])(
    '拒绝失效授权、漂移及伪造字段 %s',async how=>{
      const f=setup(),token=await f.token();
      if(how==='source')f.state.input[0].name='new-private';
      if(how==='sourceRevision')f.state.sourceRevision='r2';
      if(how==='target')f.approve.mockImplementationOnce(async()=>{f.state.previous[25].label='drift-private';});
      if(how==='identity')f.state.identity='t2';
      if(how==='swap')f.state.swap=true;
      if(how==='readonly')f.state.readonly=true;
      if(how==='epoch')f.state.epoch++;
      if(how==='close')f.owner.emit('did-navigate');
      if(how==='declined')f.approve.mockRejectedValueOnce(new ProductionDeclined());
      const result=await f.apply(token,how==='count'?{confirmRows:25}:how==='name'?{confirmTable:'other'}:how==='injected'?{rows:[]}:{});
      expect(result).toMatchObject({kind:'error'});
      expect(JSON.stringify(result)).not.toContain('private');
      expect(f.write).not.toHaveBeenCalled();
      if(['swap','readonly','epoch','close','count','name','injected'].includes(how))expect(f.approve).not.toHaveBeenCalled();
      f.owner.emit('destroyed');
    });
  it('空源、部分字段、旧写入策略、筛选和脏输入均不能生成预览',async()=>{
    const f=setup();
    for(const extra of [{mode:'replace'},{filter:{}},{mapping:[mapping[0],{source:'name',target:null}]},{source:target}])
      expect(await f.preview(extra)).toMatchObject({kind:'error'});
    for(const values of [[],[{id:1,name:'x'},{id:1,name:'y'}],[{id:1,name:'\uFFFD'}]]) {
      f.state.input=values;
      expect(await f.preview()).toMatchObject({kind:'error'});
    }
    expect(f.write).not.toHaveBeenCalled();
  });
  it.each(['lost','broken'] as const)('连接器没有明确提交回执 %s，提示人工核实，禁止重放',async how=>{
    const f=setup(),token=await f.token();
    f.state[how]=true;
    const result=await f.apply(token);
    expect(result).toMatchObject({kind:'error',unknown:true});
    expect(JSON.stringify(result)).not.toContain('private');
    expect(await f.apply(token)).toMatchObject({kind:'error'});
    expect(f.approve).toHaveBeenCalledOnce();
  });
  it.each([
    [{code:'23502',message:'secret value'},'非空'],
    [{code:'ER_BAD_NULL_ERROR',message:'secret value'},'非空'],
    [{message:'UNIQUE constraint failed: secret value'},'唯一'],
    [{code:'ER_CHECK_CONSTRAINT_VIOLATED',message:'secret value'},'CHECK'],
    [{code:'23514',message:'secret value'},'CHECK'],
    [{message:'CHECK constraint failed: secret value'},'CHECK'],
    [{message:'secret value'},'无法完成'],
  ] as const)('只显示约束类别，隐藏数据库原文 %#',async(error,hint)=>{
    const f=setup(),token=await f.token();
    f.write.mockImplementationOnce(()=>{throw error;});
    const result=await f.apply(token);
    expect(result).toMatchObject({kind:'error',message:expect.stringContaining(hint)});
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});
