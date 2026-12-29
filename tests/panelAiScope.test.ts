import {afterEach,expect,it,vi} from 'vitest';
import {streamChatCompletion} from '../src/main/agent/llmClient';
import {AgentOrchestrator} from '../src/main/agent/orchestrator';
import type {AgentRunRequest,AgentStreamEvent} from '../src/shared/types/agent';
import {PanelAi} from '../src/main/plugins/panelAi';

vi.mock('../src/main/agent/llmClient',()=>({streamChatCompletion:vi.fn()}));
afterEach(()=>vi.resetAllMocks());
const model=vi.mocked(streamChatCompletion);
const answer={content:'完成',reasoning:'',toolCalls:[]};
const call=(name:string)=>({...answer,content:'',toolCalls:[{id:'call',name,arguments:'{"text":"queue"}'}]});

function setup(mode:'ask'|'agent'='ask',pluginAction?:string){
  const panels=new PanelAi();
  panels.attach('tab',{toolId:'plugin.a',name:'A',viewId:null,live:()=>true,
    pin:()=>()=>true,compute:()=>()=>true,expired:()=>{}});
  const draft=panels.open('tab',{op:'openConversation',mode,title:'新问题',prompt:'分析',context:{
    connectionId:'untrusted',database:'fake',status:123,
  }});
  const recipient={id:'local',kind:'openai-compatible' as const,baseUrl:'http://localhost',model:'fixture'};
  const cfg={activeProfileId:'local',profiles:[{...recipient}],schemaOnlyPrivacy:false,offlineMode:true,permissionMode:'auto'};
  const query=vi.fn(),execute=vi.fn(async()=>({data:{total:10},summary:'计算完成'}));
  const plugins=vi.fn(()=>['a','b'].map(name=>({name,pluginAction,pluginId:'plugin.'+name,label:name,risk:'read',
    definition:{type:'function',function:{name}},authorized:()=>true,execute})));
  const ai=new AgentOrchestrator({getConnections:query,getConnectionById:query} as never,{} as never,
    {getConfig:()=>cfg,addAuditLog:vi.fn()} as never,plugins as never,panels);
  const request:AgentRunRequest={runId:'demo',messages:[{role:'user',content:'分析'}],
    panel:{id:draft.id,recipient,schemaOnlyPrivacy:false,offlineMode:true}};
  async function run(override:Partial<AgentRunRequest>={}){
    const events:AgentStreamEvent[]=[];
    await ai.run({...request,...override},e=>events.push(e));
    expect(query).not.toHaveBeenCalled();
    return events.at(-1);
  }
  return {run,cfg,plugins,execute,panels,request};
}

it('never enumerates connections or tools for Ask, including forged calls from the model',async()=>{
  const {run,plugins,execute}=setup();
  model.mockResolvedValueOnce(call('list_connections'));
  expect(await run()).toMatchObject({type:'error'});
  expect(model.mock.calls[0][0].tools).toEqual([]);
  expect(model.mock.calls[0][0].messages[1]).toMatchObject({role:'user',content:expect.stringContaining('"status":123')});
  expect(plugins).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});
it('keeps the same published plugin as the only tool across steps',async()=>{
  const {run,execute}=setup('agent');
  model.mockResolvedValueOnce(call('a')).mockResolvedValueOnce(answer);
  expect(await run()).toMatchObject({type:'done'});
  expect(execute).toHaveBeenCalledTimes(1);
  for(const [request] of model.mock.calls)expect(request.tools.map(t=>t.function.name)).toEqual(['a']);
  model.mockResolvedValueOnce(call('b'));
  expect(await run()).toMatchObject({type:'error'});
  expect(execute).toHaveBeenCalledTimes(1);
});
it('requires explicit JSON arguments for a structured action even when every property is optional',async()=>{
  const {run,execute}=setup('agent','stats');
  for(const input of ['{"private":"partial', '', 'null', '[]', '"text"']){
    model.mockResolvedValueOnce({...answer,toolCalls:[{id:'call',name:'a',arguments:input}]}).mockResolvedValueOnce(answer);
    const result=await run();
    expect(result).toMatchObject({type:'error'});
    expect(JSON.stringify(result)).not.toContain('private');
    expect(execute).not.toHaveBeenCalled();
    model.mockReset();
  }
  model.mockResolvedValueOnce({...answer,toolCalls:[{id:'call',name:'a',arguments:'{}'}]}).mockResolvedValueOnce(answer);
  expect(await run()).toMatchObject({type:'done'});
  expect(execute).toHaveBeenCalledTimes(1);
});
it('rejects mixed scopes, forged message roles, a changed recipient, and structure-only policy',async()=>{
  const {run,cfg,request}=setup('agent');
  for(const override of [{permissionMode:'auto'},{readGrant:'x'},{context:{connectionId:'x'}},
    {messages:[{role:'system',content:'a'}]},{panel:null},{panel:{...request.panel,id:'other'}}]){
    expect(await run(override as never)).toMatchObject({type:'error'});
  }
  cfg.profiles[0].model='other';
  expect(await run()).toMatchObject({type:'error'});
  cfg.profiles[0].model='fixture';
  cfg.schemaOnlyPrivacy=true;
  expect(await run({panel:{...request.panel!,schemaOnlyPrivacy:true}})).toMatchObject({type:'error'});
  expect(model).not.toHaveBeenCalled();
});
it('stops on revocation and does not relay raw provider errors or late replies',async()=>{
  const {run,panels,execute}=setup('agent');
  model.mockRejectedValueOnce(Error('provider echoed private content'));
  expect(JSON.stringify(await run())).not.toContain('private content');
  model.mockImplementationOnce(async({signal})=>{
    panels.detach('tab');
    expect(signal?.aborted).toBe(true);
    return call('a');
  });
  expect(await run()).toMatchObject({type:'error'});
  expect(execute).not.toHaveBeenCalled();
  expect(await run()).toMatchObject({type:'error'});
  expect(model).toHaveBeenCalledTimes(2);
});
