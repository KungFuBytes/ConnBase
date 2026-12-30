import {describe, expect, it} from 'vitest';
import {workspaceService} from '../src/shared/utils/panelWorkspace';
import {validRecommendations, resolveRecommendations} from '../src/shared/utils/panelAi';
import {validateExtension} from '../src/main/tools/localToolExtension';
import {PanelAi} from '../src/main/plugins/panelAi';
import {chatReducer, initialChat, newConversation, titleFor} from '../src/renderer/components/agent/agentSessions';

const row={id:'stats',label:'分析 {{resource.name}}',prompt:'状态 {{items.0.status}}，成功 {{ok}}',order:2};
const data={resource:{name:'队列'},items:[{status:0}],ok:false};
const direct={op:'openConversation',title:'队列报告',prompt:'分析',context:data} as const;
const service='ai:conversation';
const source=()=>{
  let grant=true,ai=true;
  const broker=new PanelAi();
  const events:string[]=[];
  broker.attach('a',{toolId:'sample.one',name:'工具',viewId:'stats',defaults:[row],live:()=>true,
    pin:()=>()=>grant,compute:()=>ai?()=>ai:undefined,expired:id=>events.push(id)});
  return {broker,events,revoke:()=>{grant=false;},disable:()=>{ai=false;}};
};

describe('panel AI handoff',()=>{
  it('accepts only JSON snapshots, with UTF-8 byte, field, shape and protocol limits',()=>{
    expect(workspaceService(direct)).toBe(service);
    expect(workspaceService({...direct,mode:'agent',send:true,title:'a'.repeat(200),prompt:'b'.repeat(32000)})).toBe(service);
    for(const context of [[],null,new Date(),{a:undefined},{x:NaN},{x:BigInt(2)},{x:new Uint8Array(3)},
      {x:'中'.repeat(700000)},JSON.parse('{"__proto__":true}'),{x:{constructor:1}},new Map()]){
      expect(workspaceService({...direct,context})).toBeUndefined();
    }
    const circular:Record<string,unknown>={};circular.self=circular;
    expect(workspaceService({...direct,context:circular})).toBeUndefined();
    for(const patch of [{title:'a'.repeat(201)},{prompt:' '},{prompt:'x'.repeat(32001)},{send:1},
      {mode:'auto'},{connectionId:'secret'},{profileId:'send'},{tools:[]},{context:undefined}]){
      expect(workspaceService({...direct,...patch})).toBeUndefined();
    }
    expect(workspaceService({op:'setRecommendations',context:{},items:[]})).toBe(service);
    expect(workspaceService({op:'clearRecommendations',context:{}})).toBeUndefined();
  });
  it('resolves only own scalar paths, skips unresolved items and limits sorted results',()=>{
    expect(resolveRecommendations([row],data)).toEqual([{id:'stats',label:'分析 队列',prompt:'状态 0，成功 false'}]);
    expect(resolveRecommendations([row],{})).toEqual([]);
    for(const key of ['resource.__proto__','constructor','prototype.foo','resource..x','items[0]','foo bar','']){
      expect(validRecommendations([{...row,label:'{{'+key+'}}'}])).toBe(false);
    }
    for(const label of ['{{toString}}','{{resource}}','{{items.length}}','{{items.1}}','{{items.00.status}}']){
      expect(resolveRecommendations([{...row,label}],data)).toEqual([]);
    }
    const batch=Array.from({length:7},(_,i)=>({...row,id:'test'+i,order:-i}));
    expect(resolveRecommendations(batch,data).map(x=>x.id)).toEqual(['test6','test5','test4','test3','test2']);
  });
  it('validates workbench declarations and rejects unauthorized or malformed entries',()=>{
    const view={slot:'workbench',id:'stats',label:'概况',recommendations:[row]};
    const read=(item:unknown,services=[service,'workspace:tabs'])=>validateExtension({ui:true,ai:false,
      runtime:{type:'quickjs',entry:'index.mjs',views:[item],services}},'sample.one');
    expect(read(view).runtime).toMatchObject({views:[view]});
    expect(()=>read(view,['workspace:tabs'])).toThrow();
    expect(()=>read(view,[service])).toThrow();
    expect(()=>read({...view,slot:'result'})).toThrow();
    for(const recommendations of [[],[row,row],[{...row,order:1.2}],[{...row,send:true}],[{...row,prompt:'{{bad'}]]){
      expect(()=>read({...view,recommendations})).toThrow();
    }
  });
  it('isolates recommendations by instance, rejects stale clicks and freezes each reviewed snapshot',()=>{
    const {broker}=source();
    expect(broker.suggestions('a')).toBeUndefined();
    broker.update('a',{op:'setRecommendations',context:data});
    const list=broker.suggestions('a')!;
    expect(list.items).toEqual([{id:'stats',label:'分析 队列'}]);
    expect(broker.suggestions('other')).toBeUndefined();
    const first=broker.select('a',list.generation,'stats');
    expect(first).toMatchObject({mode:'agent',viewId:'stats',prompt:'状态 0，成功 false',send:true});
    broker.update('a',{op:'setRecommendations',context:{},items:[{...row,label:'新报告',prompt:'新问题'}]});
    expect(()=>broker.select('a',list.generation,'stats')).toThrow();
    expect(broker.suggestions('a')?.items[0].label).toBe('新报告');
    expect(JSON.parse(broker.resolve(first.id).context)).toEqual(data);
    broker.update('a',{op:'setRecommendations',context:data,items:[]});
    expect(broker.suggestions('a')).toBeUndefined();
    broker.update('a',{op:'setRecommendations',context:data});
    expect(broker.suggestions('a')?.items[0].label).toBe('分析 队列');
    broker.update('a',{op:'clearRecommendations'});
    expect(broker.suggestions('a')).toBeUndefined();
    broker.detach('a');
    expect(()=>broker.resolve(first.id)).toThrow();
  });
  it('treats compute grants separately and aborts pending sends on revocation',()=>{
    const {broker,disable,revoke,events}=source();
    const ask=broker.open('a',direct);
    const agent=broker.open('a',{...direct,mode:'agent'});
    expect(ask.mode).toBe('ask');
    const controller=new AbortController();
    broker.watch(agent.id,controller);
    disable();
    broker.invalidate();
    expect(controller.signal.aborted).toBe(true);
    expect(events).toEqual([agent.id]);
    expect(()=>broker.open('a',{...direct,mode:'agent'})).toThrow();
    expect(broker.resolve(ask.id)).toMatchObject({mode:'ask'});
    revoke();
    expect(()=>broker.resolve(ask.id)).toThrow();
    expect(()=>broker.open('a',direct)).toThrow();
  });
  it('never transfers a plugin draft when a new target or comparison is selected',()=>{
    const panel=source().broker.open('a',direct);
    const thread={...newConversation('p',undefined,panel.prompt),panel};
    expect(titleFor(thread)).toBe('队列报告');
    const state=chatReducer(initialChat('a'),{kind:'new',thread});
    const switched=chatReducer(state,{kind:'context',id:'new'});
    expect(switched.threads[0]).toMatchObject({draft:''});
    expect(switched.threads[0].panel).toBeUndefined();
    const compared=chatReducer(state,{kind:'compare',id:'new',comparison:{grant:'x',labels:[],scope:{} as never}});
    expect(compared.threads[0].draft).toBe('');
    expect(compared.threads[1]).toBe(thread);
  });
});
