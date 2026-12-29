import {afterEach,expect,it,vi} from 'vitest';
import type {ConnectionConfig} from '../src/shared/types/connection';
import type {EditRoute} from '../src/shared/types/pluginScript';
import {PanelEdits,type EditTarget,editFields} from '../src/main/plugins/panelEdits';
import {workspaceService} from '../src/shared/utils/panelWorkspace';
import {replaceCredential,credentialPlan} from '../src/renderer/components/connection/ConnectionCredentials';

function fixture(){
  const config={id:'real-id',name:'internal',updatedAt:'rev-1',type:'sql',host:'internal.example',
    port:3306,username:'private',savedSecrets:['password'],ssh:{enabled:false},ssl:{enabled:false},
    filePath:'private-path',note:'private-note'} as ConnectionConfig;
  const target:EditTarget={config,profile:{kind:'sql',transport:'tcp'},driverRevision:'sha1'};
  let enabled=true,live=true;
  const broker=new PanelEdits(id=>enabled && id===config.id?target:undefined);
  const routes:EditRoute[]=[];
  const source={key:'A',live:()=>live,send:(route:EditRoute)=>{routes.push(route);}};
  const request=()=>broker.request(source,{op:'getEditFields'});
  const answer=()=>broker.answer(routes.at(-1)!.request,{op:'select',id:config.id,revision:config.updatedAt});
  const select=async()=>{
    const result=request();
    answer();
    const response=await result;
    if(!response.value || typeof response.value!=='object' || !('ticket' in response.value))throw Error('no ticket');
    return response.value;
  };
  return {config,target,broker,routes,source,request,answer,select,disable:()=>{enabled=false;},revoke:()=>{live=false;}};
}
afterEach(()=>vi.useRealTimers());

it('selects one saved target and reports descriptors only, without echoing values or the save result',async()=>{
  const {broker,source,routes,select,config}=fixture();
  const chosen=await select();
  expect(chosen.fields.map(f=>f.key)).toEqual(['name','note','color','host','port','username','password','database']);
  expect(JSON.stringify(chosen)).not.toMatch(/private|internal|real-id|3306|rev-1|savedSecrets/);
  const command={op:'openEdit' as const,ticket:chosen.ticket,fields:{
    name:'副本',note:'只做核对',host:'2001:db8::1',port:5432,color:'#ABCDEF',username:'staff',password:'new-value',database:''}};
  expect(workspaceService(command)).toBe('connections:edit');
  await expect(broker.request({...source,key:'B'},command)).resolves.toHaveProperty('error');
  const result=broker.request(source,command);
  const route=routes.at(-1)!;
  expect(route).toMatchObject({op:'editConnection',id:config.id,revisionAt:'rev-1',fields:command.fields});
  expect(()=>broker.requireDraft(route.request,config.id)).toThrow();
  broker.answer(route.request,{op:'opened'});
  expect(await result).toEqual({value:{opened:true}});
  broker.requireDraft(route.request,config.id);
  expect(()=>broker.requireDraft(route.request,'different')).toThrow();
  expect(config.name).toBe('internal');
  broker.answer(route.request,{op:'closed'});
  expect(()=>broker.requireDraft(route.request,config.id)).toThrow();
  await expect(broker.request(source,command)).resolves.toHaveProperty('error');
});

it('restricts the patch to fields actually shown by this saved driver and mode',async()=>{
  const {target}=fixture();
  const keys=()=>editFields(target).map(f=>f.key);
  const common=['name','note','color'];
  target.profile={kind:'sql',transport:'file'};
  expect(keys()).toEqual(common);
  target.profile={kind:'mongodb',transport:'tcp'};
  target.config.savedSecrets=['uri'];
  expect(keys()).toEqual(common);
  target.config.savedSecrets=[];
  expect(keys()).toContain('database');
  target.profile={kind:'redis',transport:'tcp'};
  expect(keys()).not.toContain('database');
  expect(keys()).toContain('password');
  target.profile={kind:'ssh',transport:'ssh'};
  target.config.sshAuthMethod='privateKey';
  expect(keys()).not.toContain('password');
  target.profile={kind:'elasticsearch',transport:'tcp'};
  target.config.savedSecrets=['apiKey'];
  expect(keys()).not.toContain('password');
});

it('rejects illegal mixed edits atomically without sending any patch or leaking the supplied password',async()=>{
  for(const fields of [{ssl:{}},{ssh:{}},{driverOptions:{}},{type:'redis'},{env:'dev'},{readOnly:false},
    {filePath:'a'},{uri:'x'},{savedSecrets:[]},{host:'host:3306'},{host:'https://example.org'},{host:'bad name'},
    {host:'127.0.0.999'},{host:''},{port:0},{port:65536},{port:'3'},{port:1.4},{name:' '},{color:'red'},
    {password:'a'.repeat(4097)},{note:'\u0000'},JSON.parse('{"__proto__":"x"}')]){
    const {broker,routes,source,select}=fixture();
    const {ticket}=await select();
    const result=await broker.request(source,{op:'openEdit',ticket,fields:{password:'hidden-value',name:'safe',...fields}});
    expect(result).toHaveProperty('error');
    expect(JSON.stringify(result)).not.toContain('hidden-value');
    expect(routes).toHaveLength(1);
  }
  const f=fixture();
  f.target.profile.transport='file';
  const {ticket}=await f.select();
  await expect(f.broker.request(f.source,{op:'openEdit',ticket,fields:{host:'example.org'}})).resolves.toHaveProperty('error');
  expect(workspaceService({op:'getEditFields',id:'real-id'})).toBeUndefined();
  expect(workspaceService({op:'openEdit',ticket,fields:{password:12}})).toBeUndefined();
  expect(workspaceService({op:'openEdit',ticket,save:true})).toBeUndefined();
  expect(workspaceService({op:'getEditFields'})).toBe('connections:edit');
});

it('invalidates changed or expired choices, keeps one host chooser and releases it on revoke or timeout',async()=>{
  vi.useFakeTimers();
  for(const reason of ['changed','driver','revoked','missing','timeout']){
    const f=fixture();
    const {ticket}=await f.select();
    if(reason==='changed')f.config.updatedAt='newer';
    if(reason==='driver')f.target.driverRevision='sha2';
    if(reason==='missing')f.disable();
    if(reason==='revoked')f.revoke();
    if(reason==='timeout')vi.advanceTimersByTime(301000);
    await expect(f.broker.request(f.source,{op:'openEdit',ticket})).resolves.toHaveProperty('error');
    expect(f.routes).toHaveLength(1);
  }
  const f=fixture();
  const pending=f.request();
  await expect(f.request()).resolves.toHaveProperty('error');
  f.broker.cancel('A');
  expect(await pending).toHaveProperty('error');
  expect(f.routes.at(-1)).toMatchObject({op:'cancelEdit'});
  const late=f.request();
  vi.advanceTimersByTime(121000);
  f.answer();
  expect(await late).toHaveProperty('error');
});

it('rechecks selection, rejects an occupied editor, and withdraws open drafts when source or grant goes away',async()=>{
  const f=fixture();
  const ask=f.request();
  f.broker.answer(f.routes.at(-1)!.request,{op:'select',id:f.config.id,revision:'old'});
  expect(await ask).toHaveProperty('error');
  const cancel=f.request();
  f.broker.answer(f.routes.at(-1)!.request,{op:'cancel'});
  expect(await cancel).toEqual({value:null});
  for(const reply of ['busy','opened'] as const){
    const {ticket}=await f.select();
    const open=f.broker.request(f.source,{op:'openEdit',ticket});
    const route=f.routes.at(-1)!;
    f.broker.answer(route.request,{op:reply});
    if(reply==='busy')expect(await open).toHaveProperty('error');
    else{
      expect(await open).toEqual({value:{opened:true}});
      f.broker.cancel(f.source.key);
      expect(f.routes.at(-1)).toEqual({op:'cancelEdit',request:route.request});
      expect(()=>f.broker.requireDraft(route.request,f.config.id)).toThrow();
    }
  }
});

it('never reuses a saved credential for a suggested endpoint change',()=>{
  const {config}=fixture();
  const draft={...config,host:'other.example'};
  expect(credentialPlan(draft,config,false,'sql').blocked).toContain('password');
  const replaced=replaceCredential(draft,'password','');
  expect(credentialPlan(replaced,config,false,'sql').removed).toContain('password');
  expect(config.savedSecrets).toEqual(['password']);
});
