import {createServer} from 'node:http';
import {streamChatCompletion} from '../src/main/agent/llmClient';
import {describe,it,expect} from 'vitest';
import {checkActionInput,validActions} from '../src/shared/utils/pluginActions';
import {validateExtension} from '../src/main/tools/localToolExtension';
import {supportsGrant} from '../src/shared/types/pluginScript';

const record={type:'object',additionalProperties:false,properties:{
  ms:{type:'integer',minimum:0,maximum:1000},ok:{type:'boolean'}
},required:['ms']};
const inputSchema={type:'object',additionalProperties:false,required:['batch','items'],properties:{
  batch:{type:'string',minLength:1,maxLength:3},
  items:{type:'array',minItems:1,maxItems:8,items:record},
  unit:{type:'string',enum:['ms','s']},scale:{type:'number',minimum:0.1,maximum:100},
}};
const stats={id:'summary',label:'统计',description:'统计该批次耗时',channels:['ai','cli'],inputSchema};
const data={batch:'甲',items:[{ms:1,ok:true},{ms:0}]};
const runtime={type:'quickjs',entry:'index.mjs',actions:[stats]};
const parse=(changes:Record<string,unknown>={},ai=true)=>validateExtension({ai,ui:false,runtime:{...runtime,...changes}},'example.durations');

it('preserves initial action input and assembles partial input JSON in the model stream',async()=>{
  const server=createServer((req,res)=>{
    req.resume();
    res.setHeader('Content-Type','text/event-stream');
    for(const [id,input,parts] of [['empty',{},[]],['full',{n:1},[]],['split',{},['{"n":','2}']]] as const){
      const events=[
        {type:'content_block_start',content_block:{type:'tool_use',id,name:'stats',input}},
        ...parts.map(partial_json=>({type:'content_block_delta',delta:{type:'input_json_delta',partial_json}})),
        {type:'content_block_stop'},
      ];
      for(const event of events)res.write('data: '+JSON.stringify(event)+'\n\n');
    }
    res.end();
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const addr=server.address();
    if(!addr||typeof addr==='string')throw Error();
    const result=await streamChatCompletion({profile:{id:'local',name:'local',model:'fixture',kind:'anthropic',
      baseUrl:'http://127.0.0.1:'+addr.port,apiKey:''},messages:[],tools:[],offlineMode:true});
    expect(result.toolCalls.map(c=>c.arguments)).toEqual(['{}','{"n":1}','{"n":2}']);
  }finally{server.closeAllConnections();server.close();}
});

describe('structured plugin actions',()=>{
  it('requires explicit channels, valid action identities and an exact match with AI opt-in',()=>{
    expect(parse().runtime).toEqual(runtime);
    const shuffled=Object.fromEntries(Object.entries(stats).reverse());
    expect(JSON.stringify(parse({actions:[shuffled]}))).toBe(JSON.stringify(parse()));
    expect(parse({type:'wasm',entry:'index.wasm'}).runtime.type).toBe('wasm');
    expect(()=>parse({},false)).toThrow();
    expect(()=>parse({actions:[{...stats,channels:['mcp']}]})).toThrow();
    expect(()=>parse({bindings:[]})).toThrow();
    for(const actions of [null,[],[stats,stats],[{...stats,id:'UpperCase'}],[{...stats,channels:[]}],
      [{...stats,channels:['ai','ai']}],[{...stats,channels:['ai','other']}],[{...stats,extra:true}],
      [{...stats,description:' '}],[{...stats,channels:['ai'],id:'prototype'}]]){
      expect(()=>parse({actions})).toThrow();
    }
    const tool={script:'extension',scriptHash:'hash',extension:parse()} as const;
    expect(supportsGrant(tool as never,'ai')).toBe(false);
    expect(supportsGrant(tool as never,'cli:action:summary')).toBe(true);
    expect(supportsGrant(tool as never,'mcp:action:summary')).toBe(false);
    expect(supportsGrant(tool as never,'ai:action:missing')).toBe(false);
  });
  it('limits portable JSON schemas at every level and reserves host-owned keys',()=>{
    for(const shape of [{additionalProperties:true},{additionalProperties:undefined},{type:'string'},
      {required:['batch','batch']},{required:['other']},{definitions:{}},
      ...['connectionId','connectionName','lifecycle','prototype','constructor','api-key','__proto__']
        .map(k=>({properties:{[k]:{type:'number'}},required:[]})),
      ...[{type:'number',pattern:'.*'},{type:'string',enum:['x','x']},{type:'integer',minimum:0.1},
        {type:'string',minLength:-1},{type:'array',maxItems:4},{type:'object',properties:{}},
        {type:'number',minimum:2,maximum:1},{type:'integer',minimum:Number.POSITIVE_INFINITY},
        {type:'string',maxLength:2,enum:['abc']}].map(batch=>({properties:{...inputSchema.properties,batch}})),
    ])expect(validActions([{...stats,inputSchema:{...inputSchema,...shape}}])).toBe(false);
    let deep:unknown={type:'boolean'};
    for(let i=0;i<8;i++)deep={type:'array',items:deep};
    expect(validActions([{...stats,inputSchema:{...record,properties:{ms:deep}}}])).toBe(false);
  });
  it('rejects invalid calls before execution without echoing the supplied value or unknown key',()=>{
    expect(validActions([stats])).toBe(true);
    if(!validActions([stats]))throw Error('fixture');
    const [action]=[stats] as unknown as import('../sdk').ToolAction[];
    expect(checkActionInput(action,{...data,scale:1.125,unit:'ms'})).toEqual({...data,scale:1.125,unit:'ms'});
    for(const patch of [{batch:'long'},{batch:null},{unit:'private-marker'},{items:[]},{items:[{}]},
      {items:[{ms:'2'}]},{items:[{ms:3.5}]},{items:[{ms:1001}]},{items:[{ms:1,ok:1}]},
      {items:[{ms:1,extra:false}]},{scale:NaN},{scale:200},{'private-marker':'private-marker'}]){
      expect(()=>checkActionInput(action,{...data,...patch})).toThrow(/动作参数/);
      expect(()=>checkActionInput(action,{...data,...patch})).not.toThrow(/private-marker/);
    }
    const schema={type:'object',additionalProperties:false,properties:{text:{type:'string'}}};
    expect(()=>checkActionInput({...action,inputSchema:schema as never},{text:'甲'.repeat(23000)})).toThrow(/64 KiB/);
    const next=checkActionInput(action,data);
    data.items[0].ms=5;
    expect(next.items).toMatchObject([{ms:1},{ms:0}]);
  });
});
