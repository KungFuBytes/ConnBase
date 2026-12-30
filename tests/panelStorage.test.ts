import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {ExtensionGrants,identity} from '../src/main/plugins/extensionGrants';
import {PanelStorage} from '../src/main/plugins/panelStorage';
import {parsePublishManifest} from '../src/main/tools/localTools';
import {validateExtension} from '../src/main/tools/localToolExtension';
import {supportsChannel} from '../src/shared/types/pluginScript';
import {testCrypto} from './fixtures/testCrypto';
import {code,extensionBase,runtimes} from './fixtures/toolPackage';

const spec={...extensionBase,kind:'tool',permissions:['ui:panel','storage:local','ai:tool'],
  extension:{runtime:{...runtimes.quickjs,services:['storage:local']},ui:true,ai:true}};
const parse=(value:Record<string,unknown>)=>parsePublishManifest(value,code,Buffer.from('<p>Example</p>'),'a'.repeat(64));
const read={op:'get',key:'format'};
const write={op:'set',key:'format',value:'only-in-the-panel'};
let dir:string;
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'cb-panel-state-'));});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('requires an explicit sandboxed panel service and the exact permission order',()=>{
  expect(parse(spec).extension).toEqual(spec.extension);
  const validate=(runtime:object,ui=true)=>validateExtension({runtime,ui,ai:false},'demo.panel');
  for(const type of ['quickjs','wasm'] as const){
    const runtime={...runtimes[type],services:['storage:local']};
    expect(validate(runtime).runtime).toEqual(runtime);
    expect(()=>validate(runtime,false)).toThrow();
    for(const services of [null,[],true,'local',['storage:local','storage:local'],['file:read']]){
      expect(()=>validate({...runtime,services})).toThrow();
    }
  }
  for(const runtime of [runtimes.protocol,runtimes.pipeline,runtimes.stdio]){
    expect(()=>validate({...runtime,services:['storage:local']})).toThrow();
  }
  for(const permissions of [['ui:panel','ai:tool'],[...spec.permissions].reverse(),['ui:panel','storage:local']]){
    expect(()=>parse({...spec,permissions})).toThrow();
  }
});

function fixture(){
  const tool=parse(spec), grants=new ExtensionGrants(dir);
  const open=()=>new PanelStorage(dir,testCrypto(dir),new ExtensionGrants(dir));
  const storage=new PanelStorage(dir,testCrypto(dir),grants);
  const file=join(dir,'panel-state',identity(tool)+'.json');
  return {tool,grants,open,storage,file};
}
it('keeps storage independent of AI, MCP, CLI and undeclared grants',()=>{
  const {tool,grants,storage}=fixture();
  expect(grants.state(tool)['storage:local']).toBe(false);
  expect(()=>storage.request(tool,write)).toThrow(/授权/);
  grants.grant(tool,'ai',true);
  expect(()=>storage.request(tool,read)).toThrow(/授权/);
  grants.grant(tool,'storage:local',true);
  expect(supportsChannel(tool,'storage:local' as never)).toBe(false);
  expect(grants.state(tool)).toMatchObject({ai:true,cli:false,mcp:false,'storage:local':true});
  const noPanel={...tool,extension:{runtime:runtimes.quickjs,ui:true,ai:true}};
  expect(()=>grants.grant(noPanel,'storage:local',true)).toThrow();
  expect(()=>storage.request(noPanel,read)).toThrow();
  expect(()=>storage.request({...tool,enabled:false},read)).toThrow();
  grants.grant(tool,'storage:local',false);
  expect(()=>storage.request(tool,write)).toThrow(/授权/);
  expect(grants.state(tool).ai).toBe(true);
});

it('stores encrypted preferences across restart and keeps a new package or author separate',()=>{
  const {tool,grants,storage,open,file}=fixture();
  grants.grant(tool,'storage:local',true);
  expect(grants.state(tool).name).toBeUndefined();
  expect(storage.request(tool,read)).toBeNull();
  expect(storage.request(tool,write)).toBeNull();
  const original=readFileSync(file,'utf8');
  expect(original).not.toContain(write.value);
  expect(open().request(tool,read)).toBe(write.value);
  grants.grant(tool,'storage:local',false);
  expect(()=>open().request(tool,read)).toThrow();
  grants.grant(tool,'storage:local',true);
  expect(open().request(tool,read)).toBe(write.value);
  for(const other of [{...tool,id:'other.extension'},{...tool,version:'1.0.1'},{...tool,scriptHash:'b'.repeat(64)}]){
    expect(()=>storage.request(other,read)).toThrow();
    grants.grant(other,'storage:local',true);
    expect(storage.request(other,read)).toBeNull();
    writeFileSync(join(dir,'panel-state',identity(other)+'.json'),original);
    expect(()=>storage.request(other,read)).toThrow(/无法读取/);
  }
});

it('enforces bounded string keys, values, entry count and total size before writing',()=>{
  const {tool,grants,storage,file}=fixture();
  grants.grant(tool,'storage:local',true);
  const call=(data:unknown)=>storage.request(tool,data);
  call(write);
  for(const invalid of [null,[],{}, {...read,key:'../evil'}, {...read,key:'__proto__'}, {...read,key:'a'.repeat(65)},
    {...read,tool:'demo'}, {...write,value:42}, {...write,value:'好'.repeat(1366)}, {...read,op:'list'},
    {...read,op:'delete',value:'x'}, {...write,value:'a\0b'}]){
    expect(()=>call(invalid)).toThrow();
  }
  expect(call(read)).toBe(write.value);
  call({...read,op:'delete'});
  expect(call(read)).toBeNull();
  for(let i=0;i<32;i++)call({...write,key:'a'+i,value:''});
  expect(()=>call(write)).toThrow();
  expect(call({...read,key:'a0'})).toBe('');
  for(let i=0;i<3;i++)call({...write,key:'a'+i,value:'a'.repeat(4096)});
  const previous=readFileSync(file);
  expect(()=>call({...write,key:'a3',value:'a'.repeat(4096)})).toThrow();
  expect(readFileSync(file)).toEqual(previous);
});

it('leaves corrupt, obsolete, wrongly encrypted and invalid stored content untouched',()=>{
  const {tool,storage,file,grants}=fixture();
  grants.grant(tool,'storage:local',true);
  storage.request(tool,write);
  const encrypt=(v:unknown)=>JSON.stringify(testCrypto(dir).encrypt(JSON.stringify(v)));
  const state={version:1,scope:identity(tool),entries:[['format','abc']]};
  for(const content of ['','null','{}','broken',JSON.stringify('invalid'),encrypt({...state,version:0}),
    encrypt({...state,entries:[...state.entries,...state.entries]}),encrypt({...state,extra:'bad'}),
    encrypt({...state,entries:[['format',false]]})]){
    writeFileSync(file,content);
    for(const action of [read,write,{...read,op:'delete'}]){
      expect(()=>storage.request(tool,action)).toThrow(/无法读取/);
      expect(readFileSync(file,'utf8')).toBe(content);
    }
  }
});
