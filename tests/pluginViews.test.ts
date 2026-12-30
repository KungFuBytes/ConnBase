import {afterEach, expect, it} from 'vitest';
import {buildToolPackage} from '../src/main/tools/buildPackage';
import {parseCbpBytes} from '../src/main/tools/localToolPackage';
import {parsePublishManifest} from '../src/main/tools/localTools';
import {validateExtension} from '../src/main/tools/localToolExtension';
import {resultViews,taskViews} from '../src/shared/types/pluginSnapshot';
import type {ConnectionConfig} from '../src/shared/types/connection';
import type {LocalTool} from '../src/shared/types/localTools';
import {useAppStore} from '../src/renderer/store/useAppStore';
import {code,extensionBase} from './fixtures/toolPackage';

const views=[{id:'sample',slot:'workbench',label:'采样分析'},{id:'compare',slot:'workbench',label:'样本对比'},
  {id:'columns',slot:'result',label:'列分布'},{id:'fields',slot:'result',label:'字段统计'}];
const compute={type:'quickjs',entry:'index.mjs'};
const binding={role:'source',label:'来源',targets:['postgresql'],capabilities:['sql.schema-session'],access:'schema'};
function fixture(id:string, bound=false, author='Ada') {
  const spec={...extensionBase,id,author,kind:'tool',targets:bound?binding.targets:[],
    permissions:bound?['connections:bind','schema:read']:[],
    extension:{ui:false,ai:false,runtime:bound?{...compute,bindings:[binding],views:views.slice(0,2)}:{...compute,views}}};
  const pkg=parseCbpBytes(buildToolPackage(Buffer.from(JSON.stringify(spec)),code));
  return parsePublishManifest(pkg.manifest,pkg.code,pkg.panel,pkg.archiveHash);
}
const validate=(runtime:object)=>validateExtension({runtime,ui:false,ai:false},'demo.tool');
const state=useAppStore.getState;
afterEach(()=>useAppStore.setState(useAppStore.getInitialState(),true));

it('limits view declarations to supported slots and keeps snapshot and role inputs separate',()=>{
  for(const invalid of [{},null,[],{result:''},{workbench:'x\ny'},{workbench:' y'},{result:'x'.repeat(33)},
    {workbench:'x',html:'unsafe'},{result:{label:'x'}},{result:'\u202Eabc'}]) {
    expect(()=>validate({...compute,views:invalid})).toThrow();
  }
  expect(()=>validate({...compute,views,bindings:[binding]})).toThrow();
  expect(()=>validate({type:'stdio',service:'local',protocolVersion:1,views})).toThrow();
  for(const invalid of [{workbench:'工作页',result:'结果'},[views[0],views[0]],[null],[{...views[0],label:' x'}],
    [{...views[1],id:'Bad/Id'}],[{...views[1],slot:'panel'}],[{...views[0],extra:'field'}],
    [views[0],{...views[2],id:views[0].id}],[views[0],{...views[1],label:views[0].label}],
    Array.from({length:9},(_,i)=>({...views[0],id:'tab'+i,label:'tab'+i}))]){
    expect(()=>validate({...compute,views:invalid})).toThrow();
  }
  const wasm={type:'wasm',entry:'index.wasm',views:views.slice(2)};
  expect(validate(wasm).runtime).toEqual(wasm);
  const a=fixture('demo.alpha'),b=fixture('demo.beta',false,'Bob');
  expect(a.extension?.runtime).toEqual({...compute,views});
  expect(resultViews([a,b]).map(t=>t.key)).toEqual([a.id+'/columns',a.id+'/fields',b.id+'/columns',b.id+'/fields']);
  expect(resultViews([{...a,enabled:false},{...b,minAppVersion:'999.0.0'},
    fixture('demo.bound',true)])).toEqual([]);
});

it('matches a task view only for its declared source and output shape',()=>{
  const task={id:'report',label:'概览',slot:'task' as const,source:'demo.alpha',output:'table' as const};
  const check=(item:unknown)=>validate({...compute,views:[item]});
  const extension=check(task);
  const consumer={...fixture('demo.beta'),extension};
  expect(taskViews([consumer],task.source,'table').map(v=>v.key)).toEqual(['demo.beta/report']);
  expect(taskViews([consumer],'demo.other','table')).toEqual([]);
  expect(taskViews([consumer],task.source,'text')).toEqual([]);
  expect(taskViews([{...consumer,enabled:false}],task.source,'table')).toEqual([]);
  expect(resultViews([consumer])).toEqual([]);
  for(const invalid of [{...task,source:'*'},{...task,source:'builtin.test'},{...task,output:'csv'},
    {...task,slot:'result'},{...task,slot:'workbench'},{...task,role:'hidden'},{...views[0],slot:'task'}]){
    expect(()=>check(invalid)).toThrow();
  }
  expect(()=>validate({...compute,views:[task],bindings:[binding]})).toThrow();
});

it('renames an open workbench without changing its selection, source manifest or plugin identity',async()=>{
  const tool={...fixture('demo.localized'),localizations:{en:{name:'Tool',views:{sample:'Sample'}}}};
  state().setLocalTools([tool]);
  state().openToolWorkbench(tool.id,'sample');
  const first=state().activeTabId;
  await state().setPluginLocale('en');
  expect(state().localTools[0].name).toBe('Tool');
  expect(state().tabs).toMatchObject([{id:first,toolId:tool.id,title:'Sample'}]);
  expect(state().activeTabId).toBe(first);
  state().setLocalTools([tool]);
  expect(state().tabs[0].title).toBe('Sample');
  await expect(state().setPluginLocale('en_US')).rejects.toThrow();
  expect(state().settings.pluginLocale).toBe('en');
  await state().setPluginLocale('zh-CN');
  expect(state().tabs).toMatchObject([{id:first,toolId:tool.id,title:'采样分析'}]);
  expect(state().localTools[0].name).toBe(tool.name);
  expect(state().toolManifests[0]).toBe(tool);
});

it('keeps distinct plugins with identical titles apart, and retires only obsolete tabs',()=>{
  const a=fixture('demo.alpha'),b=fixture('demo.beta',false,'Bob');
  state().setLocalTools([a,b]);
  state().openToolWorkbench(a.id,'columns');
  state().openToolWorkbench(a.id,'missing');
  expect(state().tabs).toHaveLength(0);
  state().openToolWorkbench(a.id,'sample');
  const first=state().activeTabId;
  expect(first).toBeTruthy();
  expect(state().selectedConnectionId).toBeNull();
  state().openToolWorkbench(b.id,'sample');
  state().openToolWorkbench(a.id,'compare');
  expect(state().activeTabId).not.toBe(first);
  state().openToolWorkbench(a.id,'sample');
  expect(state().activeTabId).toBe(first);
  expect(state().tabs.map(t=>t.toolId)).toEqual([a.id,b.id,a.id]);
  state().setLocalTools([{...a,scriptHash:'b'.repeat(64)},b]);
  expect(state().tabs.map(t=>t.toolId)).toEqual([b.id]);
  expect(state().activeTabId).toBe(state().tabs[0].id);
  state().setLocalTools([{...b,enabled:false}]);
  state().openToolWorkbench(b.id,'sample');
  expect(state().tabs).toEqual([]);
  expect(state().activeTabId).toBeNull();
});

it('isolates a named panel from its script workbench and preserves the first launch context',()=>{
  const source=fixture('demo.widgets');
  if(source.extension?.runtime.type!=='quickjs')throw Error('fixture');
  source.extension.ui=true;
  source.extension.runtime.services=['workspace:tabs'];
  state().setLocalTools([source]);
  state().openPanelTab(source.id,{viewId:'missing'});
  expect(state().tabs).toHaveLength(0);
  state().openPanelTab(source.id);
  state().openPanelTab(source.id,{viewId:'sample',context:'first'});
  const selected=state().activeTabId;
  state().openToolWorkbench(source.id,'sample');
  state().openPanelTab(source.id,{viewId:'sample',context:'second'});
  expect(state().tabs).toHaveLength(3);
  expect(state().activeTabId).toBe(selected);
  expect(state().tabs[1]).toMatchObject({viewId:null,entry:{viewId:'sample',context:'first'}});
  state().setLocalTools([{...source,scriptHash:'f'.repeat(64)}]);
  expect(state().tabs).toHaveLength(0);
});

it('keeps an embedded panel distinct from ordinary workbenches and retires revoked or replaced tabs',()=>{
  const source=fixture('demo.panel'),plain=fixture('demo.plain');
  const panel={...source,extension:{...source.extension!,ui:true}};
  state().setLocalTools([panel,plain]);
  state().openPanelTab(plain.id);
  expect(state().tabs).toHaveLength(0);
  state().openPanelTab(panel.id);
  const first=state().activeTabId;
  expect(first).toBeTruthy();
  expect(state().tabs[0]).toMatchObject({kind:'plugin',viewId:null,toolId:panel.id});
  expect(state().selectedConnectionId).toBeNull();
  state().openToolWorkbench(panel.id,'sample');
  expect(state().activeTabId).not.toBe(first);
  state().openPanelTab(panel.id);
  expect(state().activeTabId).toBe(first);
  expect(state().tabs).toHaveLength(2);
  state().setLocalTools([source]);
  expect(state().tabs.map(t=>t.id)).not.toContain(first);
  expect(state().tabs).toHaveLength(1);
  state().setLocalTools([panel]);
  state().openPanelTab(panel.id);
  expect(state().activeTabId).not.toBe(first);
  state().setLocalTools([{...panel,scriptHash:'e'.repeat(64)}]);
  expect(state().tabs).toHaveLength(0);
  state().openPanelTab(panel.id);
  state().setLocalTools([{...panel,enabled:false}]);
  expect(state().tabs).toHaveLength(0);
  expect(state().activeTabId).toBeNull();
});

it('routes routine launches by exact signature, database, namespace, package and type',()=>{
  const role={...binding,access:'routine' as const,capabilities:['sql.catalog-search','sql.routines']};
  const tool=fixture('demo.routines',true);
  if(tool.extension?.runtime.type!=='quickjs')throw Error('fixture');
  tool.extension.runtime.bindings=[role];
  const driver={id:'drivers.pg',version:'1.0.0',minAppVersion:'2.0.0-beta.4',enabled:true,
    connector:{driver:'postgresql',defaultPort:5432,profile:{kind:'sql',capabilities:role.capabilities}}} as LocalTool;
  const conn={id:'live',name:'dev',type:'postgresql',connectorSource:'local',connectorId:driver.id} as ConnectionConfig;
  useAppStore.setState({connections:[conn]});
  state().setLocalTools([driver,tool]);
  const routine={database:'db',schema:'one',name:'tax',type:'function',signature:'(integer)'} as const;
  const input={id:tool.id,role:role.role,workbenchId:'sample',connectionId:conn.id,routine};
  state().launchBinding(input);
  const first=state().activeTabId;
  for(const target of [{database:'other'},{schema:'other'},{packageName:'a'},{type:'procedure' as const},{signature:'(text)'}]){
    state().launchBinding({...input,routine:{...routine,...target}});
  }
  state().launchBinding({...input,table:{database:'db',table:'tax'}});
  state().launchBinding(input);
  expect(state().tabs).toHaveLength(6);
  expect(state().tabs[0].title).toContain('tax(integer)');
  expect(state().activeTabId).toBe(first);
  state().setLocalTools([{...driver,enabled:false},tool]);
  expect(state().tabs).toEqual([]);
});

it('opens a distinct tab per exact connection, role and table, without recording credentials',()=>{
  const tool=fixture('demo.bound',true);
  const driver={id:'drivers.pg',version:'1.0.0',minAppVersion:'2.0.0-beta.4',enabled:true,
    connector:{driver:'postgresql',defaultPort:5432,profile:{kind:'sql',capabilities:binding.capabilities}}} as LocalTool;
  const connections=['A','B'].map(id=>({id,name:id,type:'postgresql',connectorSource:'local',connectorId:driver.id,
    username:'PRIVATE_USER',host:'PRIVATE_HOST'} as ConnectionConfig));
  useAppStore.setState({connections});
  state().setLocalTools([tool,driver]);
  const input={id:tool.id,connectionId:'A',role:'source',workbenchId:'sample',table:{database:'db',schema:'sales',table:'orders'}};
  state().launchBinding(input);
  const first=state().activeTabId;
  state().launchBinding({...input,connectionId:'B'});
  state().launchBinding({...input,workbenchId:'compare'});
  state().launchBinding({...input,workbenchId:'unknown'});
  state().launchBinding({...input,table:{...input.table,schema:'audit'}});
  state().launchBinding({...input,role:'unknown'});
  state().launchBinding({...input,connectionId:'missing'});
  state().launchBinding(input);
  expect(state().page).toBe('workbench');
  expect(state().tabs).toHaveLength(4);
  expect(state().activeTabId).toBe(first);
  expect(state().tabs[0].title).toContain('sales');
  expect(JSON.stringify(state().tabs)).not.toContain('PRIVATE_');
  state().setLocalTools([tool]);
  expect(state().tabs).toEqual([]);
});
