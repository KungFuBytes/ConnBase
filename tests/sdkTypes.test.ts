import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { parsePublishManifest } from '../src/main/tools/localTools';
import { parseCbpBytes } from '../src/main/tools/localToolPackage';
import { extensionExamples } from './fixtures/toolPackage';

const read = (file: string) => readFileSync(resolve(file), 'utf8');
const examples = ['../plugins/connectors/mysql/manifest.json', 'orders-delete.json', 'sdk/text-stats/manifest.json', 'sdk/event-stats/manifest.json',
  'orders-insert.json', 'orders-update.json', ...['uppercase','filesystem','file-library','word-panel','panel-state','clipboard','files','network','browser','workspace','panel-resources','connection-draft','panel-ai','actions','bound-actions','observe','protocol','pipeline','stdio','query-data','workbench','routine-info','estimated-plan','bound-tool'].map(name => 'sdk/' + name + '/manifest.json'),
].map(path => JSON.parse(read('examples/' + path)));

it.each(['clipboard','files','network','browser','workspace','panel-resources','connection-draft','panel-ai','actions','bound-actions','observe','panel-state','routine-info', 'estimated-plan', 'workbench', 'bound-tool', 'query-data'])('示例包 %s 与公开的源码一致', name => {
  const base = 'examples/sdk/' + name;
  const pkg = parseCbpBytes(readFileSync(resolve(base + '.cbp')));
  expect(pkg.manifest).toEqual(JSON.parse(read(base + '/manifest.json')));
  expect(pkg.code?.toString('utf8').replaceAll('\r\n', '\n')).toBe(read(base + '/index.mjs').replaceAll('\r\n', '\n'));
  if(['clipboard','files','network','browser','workspace','panel-resources','connection-draft','panel-ai','observe','panel-state'].includes(name))expect(pkg.panel?.toString('utf8').replaceAll('\r\n','\n')).toBe(read(base+'/panel.html').replaceAll('\r\n','\n'));
  else expect(pkg.panel).toBeUndefined();
  if(name==='panel-resources'){
    expect(pkg.assets.size).toBe(5);
    for(const [asset,contents] of pkg.assets)
      expect(contents.toString('utf8').replaceAll('\r\n','\n')).toBe(read(base+'/'+asset).replaceAll('\r\n','\n'));
  }
});

it('校验所有随附示例，拒绝不兼容的版本、权限、入口和驱动配置', () => {
  // Use the JSON Schema validator already pinned by electron-builder. The published SDK needs none.
  const project = createRequire(import.meta.url);
  const builder = createRequire(project.resolve('electron-builder'));
  const Ajv = createRequire(builder.resolve('app-builder-lib'))('ajv');
  const validate = new Ajv({ strict: true }).compile(JSON.parse(read('sdk/manifest.schema.json')));
  const [connector, filter, text, mysql] = examples;
  const stats=examples.find(x=>x.id==='example.batch-stat');
  expect(validate(stats)).toBe(true);
  const publisher={keyId:'d'.repeat(64),githubUrl:'https://github.com/alice/sample',giteeUrl:''};
  expect(validate({...stats,publisher})).toBe(true);
  expect(validate({...stats,publisher:{...publisher,githubUrl:'',giteeUrl:'https://gitee.com/alice/sample'}})).toBe(true);
  for(const patch of [{keyId:'fake'},{githubUrl:''},{githubUrl:'https://github.com/alice/sample.git'},
    {githubUrl:'https://user@github.com/alice/sample'},{giteeUrl:'https://github.com/alice/sample'},{secret:'never'}]){
    expect(validate({...stats,publisher:{...publisher,...patch}})).toBe(false);
  }
  for(const invalid of [{...connector,publisher},{...stats,publisher,id:'drivers.copy'},{...stats,publisher,author:undefined}]){
    expect(validate(invalid)).toBe(false);
  }
  for(const patch of [{channels:[]},{channels:['mcp','mcp']},{channels:['unknown']},
    {id:'constructor'},{inputSchema:{type:'object',properties:{},additionalProperties:true}}]){
    const broken=structuredClone(stats);
    Object.assign(broken.extension.runtime.actions[0],patch);
    expect(validate(broken)).toBe(false);
  }
  const metrics=examples.find(x=>x.id==='example.bound-metrics');
  for(const roles of [undefined,[],['source','source'],['?bad']]){
    const broken=structuredClone(metrics);
    broken.extension.runtime.actions[0].roles=roles;
    expect(validate(broken)).toBe(false);
  }
  const standalone=structuredClone(stats);
  standalone.extension.runtime.actions[0].roles=['source'];
  expect(validate(standalone)).toBe(false);
  expect(validate({...metrics,permissions:['connections:bind','data:read']})).toBe(false);
  const aiMismatch=structuredClone(stats);
  aiMismatch.extension.ai=false;
  aiMismatch.permissions=[];
  expect(validate(aiMismatch)).toBe(false);
  const service=examples.find(item=>item.id==='example.filebox')!;
  const profile=service.extension.runtime.profile;
  const provider=profile.filesystems[0];
  for(const filesystems of [undefined,[],[provider,provider],[{...provider,capabilities:['write']}],
    [{...provider,scope:'standalone'}],[{...provider,scope:'global'}],[{...provider,scope:undefined}],
    [{...provider,capabilities:['read','upload']}],
    [{...provider,rootUri:'file:///tmp/'}],[{...provider,capabilities:['read','chmod']}]]) {
    const spec=structuredClone(service);
    spec.extension.runtime.profile.filesystems=filesystems;
    expect(validate(spec)).toBe(false);
    expect(()=>parsePublishManifest(spec,Buffer.from('x'),undefined,'1'.repeat(64))).toThrow();
  }
  const library=structuredClone(service);
  const rt=library.extension.runtime;
  rt.defaultPort=0;
  rt.profile.transport='standalone';
  rt.profile.filesystems=[{...provider,scope:'standalone'}];
  expect(validate(library)).toBe(true);
  expect(parsePublishManifest(library,Buffer.from('x'),undefined,'1'.repeat(64)).connector).toBeDefined();
  for(const patch of [{filesystems:[provider]},{fields:[{type:'text',key:'opt',label:'Option'}]},{defaults:{}},
    {capabilities:['test']},{kind:'sql'},{transport:'file'}]){
    const spec=structuredClone(library);
    Object.assign(spec.extension.runtime.profile,patch);
    expect(validate(spec)).toBe(false);
    expect(()=>parsePublishManifest(spec,Buffer.from('x'),undefined,'1'.repeat(64))).toThrow();
  }
  for(const entry of [{type:'quickjs',entry:'index.mjs'},{type:'wasm',entry:'index.wasm'}]){
    const stored={...text,permissions:['ui:panel','storage:local'],
      extension:{ui:true,ai:false,runtime:{...entry,services:['storage:local']}}};
    expect(validate(stored)).toBe(true);
    expect(validate({...stored,permissions:['ui:panel']})).toBe(false);
    expect(validate({...stored,extension:{...stored.extension,ui:false}})).toBe(false);
    expect(validate({...stored,extension:{...stored.extension,runtime:entry}})).toBe(false);
    expect(validate({...stored,extension:{...stored.extension,ai:true},permissions:[...stored.permissions,'ai:tool']})).toBe(true);
    const observer=(services:string[],permissions=['ui:panel',...services])=>({...stored,permissions,
      extension:{...stored.extension,runtime:{...entry,services}}});
    const topics=['events:queries','events:ai','events:plugins','events:connections','events:transfers','storage:local','clipboard:read','clipboard:write','files:read','files:write','workspace:tabs','workspace:files','workspace:floating','panel:fullscreen','connections:edit','ai:conversation'];
    expect(validate(observer(topics))).toBe(true);
    expect(validate(observer(['ai:conversation'],['ui:panel','connections:edit']))).toBe(false);
    const panelExample=examples.find(x=>x.id==='example.panel-ai');
    expect(validate(panelExample)).toBe(true);
    const invalidView=structuredClone(panelExample);
    invalidView.extension.runtime.views[0].slot='result';
    expect(validate(invalidView)).toBe(false);
    const missingGrant=structuredClone(panelExample);
    missingGrant.permissions=['ui:panel','workspace:tabs','ai:tool'];
    missingGrant.extension.runtime.services=['workspace:tabs'];
    expect(validate(missingGrant)).toBe(false);
    expect(validate(observer(['panel:fullscreen'],['ui:panel','workspace:tabs']))).toBe(false);
    expect(validate(observer(['connections:edit'],['ui:panel','workspace:files']))).toBe(false);
    expect(validate(observer(['connections:edit'],['ui:panel','connections:edit']))).toBe(true);
    expect(validate({...stored,assets:['assets/app.js'],localizations:{en:{name:'Local settings'}}})).toBe(true);
    expect(validate({...stored,assets:['assets/../app.js']})).toBe(false);
    expect(validate({...stored,assets:['assets/app.js','assets/app.js']})).toBe(false);
    expect(validate({...stored,localizations:{en:{bindings:{one:'Input'},permissions:[]}}})).toBe(false);
    expect(validate({...stored,localizations:{en_US:{name:'Invalid'}}})).toBe(false);
    expect(validate({...text,assets:['assets/app.js']})).toBe(false);
    expect(validate(observer(['workspace:tabs'],['ui:panel','workspace:files']))).toBe(false);
    expect(validate(observer(['workspace:*']))).toBe(false);
    expect(validate(observer(['workspace:tabs','workspace:floating'],['ui:panel','workspace:tabs']))).toBe(false);
    expect(validate(observer(['events:queries']))).toBe(true);
    expect(validate(observer(['clipboard:read']))).toBe(true);
    expect(validate(observer(['clipboard:write'],['ui:panel','clipboard:read']))).toBe(false);
    expect(validate(observer(['clipboard:*']))).toBe(false);
    expect(validate(observer(['files:read']))).toBe(true);
    expect(validate(observer(['files:write'],['ui:panel','files:read']))).toBe(false);
    expect(validate(observer(['files:*']))).toBe(false);
    expect(validate(observer(['file:read']))).toBe(false);
    const site='network:https://api.example.org';
    const browser='browser:https://api.example.org';
    expect(validate(observer([browser,site,'browser:http://[::1]:8080','browser:http://localhost']))).toBe(true);
    expect(validate(observer([browser],['ui:panel',site]))).toBe(false);
    expect(validate(observer([site],['ui:panel',browser]))).toBe(false);
    expect(validate(observer([browser,site],['ui:panel',browser]))).toBe(false);
    for(const bad of [browser+'/',browser+':443',browser+'?x=1',browser+'#hash','browser:http://host:80',
      'browser:https://user@host','browser:https://*.example.org','browser:file:///tmp','browser:https://127.1']){
      expect(validate(observer([bad])),bad).toBe(false);
    }
    const panel=observer([...topics,site,site+':8443']);
    expect(validate(panel)).toBe(true);
    expect(validate({...panel,extension:{...panel.extension,ai:true},permissions:[...panel.permissions,'ai:tool']})).toBe(true);
    for(const invalid of [site+'/',site+':443',site+'?key=1',site+':65536','network:*','network:https://127.0.0.1']){
      expect(validate(observer([invalid]))).toBe(false);
    }
    expect(validate(observer([site],['ui:panel','files:read']))).toBe(false);
    expect(validate(observer([site],['ui:panel',site,'ai:tool']))).toBe(false);
    for(const bad of [observer([]),observer(['events:*']),observer(['events:ai','events:ai']),
      observer(['events:queries'],['ui:panel','events:connections']),observer(['events:ai'],['ui:panel','events:ai','ai:tool'])]){
      expect(validate(bad)).toBe(false);
    }
  }
  const runtime = (spec: typeof connector, patch: object) => ({
    ...spec, extension: { ...spec.extension, runtime: { ...spec.extension.runtime, ...patch } },
  });
  const withFields=(fields:unknown[])=>runtime(connector,{profile:{...connector.extension.runtime.profile,fields}});
  const toggle={type:'boolean',key:'enabled',label:'启用',default:false};
  const token={type:'password',key:'token',label:'口令',visibleWhen:{field:'enabled',oneOf:[true]}};
  expect(validate(withFields([toggle,token])),JSON.stringify(validate.errors)).toBe(true);
  const file={type:'file',key:'cert',label:'证书',accept:['.pem','.cer']};
  const refresh={id:'refresh',label:'刷新',writes:['enabled'],when:'edit',requiresValidForm:false,timeoutMs:1500};
  const withAction=(action:unknown)=>runtime(connector,{profile:{...connector.extension.runtime.profile,
    fields:[toggle],actions:[action]}});
  expect(validate(withAction(refresh)),JSON.stringify(validate.errors)).toBe(true);
  for(const patch of [{writes:undefined},{writes:['enabled','enabled']},{when:'test'},{timeoutMs:120001},
    {closeOnSuccess:true},{unknown:true},{requiresValidForm:1}]){
    expect(validate(withAction({...refresh,...patch}))).toBe(false);
  }
  expect(validate(withFields([file])),JSON.stringify(validate.errors)).toBe(true);
  for(const invalid of [{...file,default:'/test.pem'},{...file,type:'text'},{...file,accept:['*']},
    {...file,accept:[]},{...file,accept:['.pem','.pem']}])expect(validate(withFields([invalid]))).toBe(false);
  for(const invalid of [[],[{...token,default:'bad'}],[{...toggle,type:'select'}],[{...toggle,default:'true'}],
    [{...toggle,visibleWhen:{not:{}}}],[{...toggle,additional:true}]]){
    expect(validate(withFields(invalid))).toBe(false);
  }
  for (const spec of [...examples, ...extensionExamples]) {
    const valid = validate(spec);
    expect(valid, JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...spec, version: '1.0.0-beta.10+build.001' })).toBe(true);
    for (const patch of [
      { minAppVersion: undefined }, { minAppVersion: '1.0.0-beta.01' }, { minAppVersion: '1.0' }, { schemaVersion: '1.2' },
      { version: '1.0.0-x.01' }, { version: '01.2.3' }, { id: 'builtin.demo' }, { id: 'demo..test' },
      { author: '' }, { name: 'x'.repeat(65) }, { description: ' spaces ' }, { schemaVersion: '2.0' }, { code: '' },
    ]) expect(validate({ ...spec, ...patch })).toBe(false);
  }
  expect(validate(runtime(connector, { driver: 'customdb', defaultPort: 0, profile:{...connector.extension.runtime.profile,transport:'file',capabilities:[]} }))).toBe(true);
  const bound=examples.at(-1);
  const routine=examples.find(spec=>spec.id==='example.routine-info');
  expect(validate({...routine,permissions:['connections:bind']})).toBe(false);
  for(const capabilities of [['sql.catalog-search'],['sql.routines']]) {
    expect(validate(runtime(routine,{bindings:[{...routine.extension.runtime.bindings[0],capabilities}]}))).toBe(false);
  }
  const planner=examples.at(-2);
  const role=planner.extension.runtime.bindings[0];
  expect(validate({...planner,permissions:['connections:bind']})).toBe(false);
  expect(validate({...bound,permissions:[...bound.permissions,'plans:read']})).toBe(false);
  expect(validate(runtime(planner,{bindings:[{...role,capabilities:[]}]}))).toBe(false);
  expect(validate(runtime(planner,{bindings:[{...role,targets:['ssh']}]}))).toBe(false);
  expect(validate(runtime(planner,{bindings:[{...role,access:'analyze'}]}))).toBe(false);
  expect(validate({...bound,targets:[]})).toBe(false);
  expect(validate({...bound,permissions:[]})).toBe(false);
  expect(validate(runtime(bound,{bindings:[]}))).toBe(false);
  const [panel, wasm, network, pipeline, stdio] = extensionExamples;
  const views=[{id:'analyze',slot:'workbench',label:'分析工具'},{id:'columns',slot:'result',label:'列分布'}];
  for(const spec of [panel,wasm])expect(validate(runtime(spec,{views}))).toBe(true);
  const task={slot:'task',id:'report',label:'统计报告',source:'demo.first',output:'table'};
  expect(validate(runtime(wasm,{views:[task]}))).toBe(true);
  for(const illegal of [{...task,source:'*'},{...task,slot:'result'},{...task,output:'rows'},
    {...views[0],slot:'task'}])expect(validate(runtime(wasm,{views:[illegal]}))).toBe(false);
  expect(validate(runtime(bound,{views:[task]}))).toBe(false);
  expect(validate(runtime(bound,{views:[views[0]]}))).toBe(true);
  for(const spec of [network,pipeline,stdio,bound,connector])expect(validate(runtime(spec,{views}))).toBe(false);
  for(const invalid of [null,{},[],{workbench:'工作页'},{result:' a'},{workbench:'x\ny'},{result:'x',frame:'y'},
    [...views,views[1]],[{...views[0],slot:'html'}],[{...views[1],id:'Bad'}],[{...views[1],label:' foo'}]]){
    expect(validate(runtime(wasm,{views:invalid}))).toBe(false);
  }
  const documented = [...read('sdk/MANIFEST.md').matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map(m => JSON.parse(m[1]));
  expect(documented).toHaveLength(6);
  expect(documented.find(sample=>sample.id==='example.manual')).toEqual(examples.find(sample=>sample.id==='example.manual'));
  expect(documented.find(sample=>sample.id==='example.filebox')).toEqual(service);
  const regionFields=documented.find(sample=>sample.id==='example.regional-sql').extension.runtime.profile.fields;
  expect(regionFields).toHaveLength(6);
  expect(regionFields).toContainEqual({key:'clientCert',type:'file',label:'客户端证书',accept:['.pem','.crt']});
  expect(documented.find(sample=>sample.id==='example.regional-sql').extension.runtime.profile.capabilities)
    .toContain('connection.input');
  expect(documented.find(sample=>sample.id==='example.regional-sql').extension.runtime.profile.actions)
    .toMatchObject([{id:'refresh',writes:['batch'],requiresValidForm:false}]);
  const source = Buffer.from('export function run() {}');
  for (const sample of documented) {
    expect(validate(sample),JSON.stringify(validate.errors)).toBe(true);
    expect(parsePublishManifest(sample,source,undefined,'a'.repeat(64)).id).toBe(sample.id);
  }
  for (const invalid of [
    runtime(connector,{driver:'postgresql'}), runtime(connector,{profile:{...connector.extension.runtime.profile,kind:'redis'}}),
    runtime(network,{deviceModels:[]}), runtime(network,{deviceModels:['ESP32','ESP32']}),
    runtime(network,{deviceModels:[' bad']}), runtime(network,{deviceModels:['ESP32\n']}),
    runtime(text,{deviceModels:['ESP32']}), {...network,tags:['ESP32']},
  ]) {
    expect(validate(invalid)).toBe(false);
    expect(() => parsePublishManifest(invalid,source,undefined,'a'.repeat(64))).toThrow();
  }
  for (const invalid of [
    { ...panel, permissions: ['ai:tool','ui:panel'] }, { ...wasm, extension: { ...wasm.extension, ai: true } },
    { ...network, kind: 'tool' }, { ...network, id: 'builtin.mysql' }, { ...network, runtime: network.extension.runtime },
    { ...pipeline, extension: { ...pipeline.extension, runtime: { type: 'pipeline', steps: [] } } },
    { ...stdio, extension: { ...stdio.extension, ai: true }, permissions: ['process:local','ui:panel','ai:tool'] },
    { ...text, extension: panel.extension }, { ...connector, extension: network.extension },
    { ...connector, id: 'builtin.mysql' }, { ...connector, targets: ['mysql'] }, { ...connector, permissions: ['network'] },
    runtime(connector, { host: 'localhost' }), runtime(connector, { driver: '../sqlite' }), runtime(connector, { defaultPort: 0 }),
    runtime(filter, { filter: {} }), runtime(filter, { filter: { operation: 'DROP' } }), { ...filter, permissions: mysql.permissions },
    { ...text, permissions: mysql.permissions }, { ...text, filter: filter.extension.runtime.filter },
    { ...mysql, targets: [] }, runtime(mysql, { entry: 'custom.js' }),
  ]) expect(validate(invalid)).toBe(false);
});

it('插件入口可在没有 Node、DOM 和宿主声明的 TypeScript 项目中独立使用', () => {
  const options: ts.CompilerOptions = {
    strict: true, noEmit: true, types: [], lib: ['lib.es2022.d.ts'],
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const name = join(process.cwd(), 'sdk', 'guest.ts').replaceAll('\\', '/');
  const source = `
    import type { PluginManifest, Run, ScriptResult, ScriptEvent, ProtocolRun, ProtocolRequest, WasmRun,
      PanelRequest, PanelReply, StdioRequest, StdioResponse, BoundToolAction, ToolAction, BoundActionInput } from './index';
    const examples: PluginManifest[] = ${JSON.stringify([...examples, ...extensionExamples])};
    declare const action: ToolAction;
    // @ts-expect-error Connection actions always specify roles.
    const missingRoles: BoundToolAction = action;
    const scoped: BoundToolAction = {...action,roles:['source']};
    declare const input: BoundActionInput;
    // @ts-expect-error A bound action receives arguments, never a second text input.
    const extraInput = input.text;
    const transform: Run<'extension'> = ({ text }) => ({ type: 'text', text });
    const wasm: WasmRun = (ptr, len) => (BigInt(ptr) << 32n) | BigInt(len);
    const protocol: ProtocolRun = ({ phase, text }) => phase === 'encode'
      ? { type: 'json', value: { hex: '01', length: 1 } } : { type: 'text', text };
    const panel = ({ id, text }: PanelRequest): PanelReply => ({ type: 'connbase.result', id, result: transform({ text }) });
    const service = ({ id, method, params }: StdioRequest): StdioResponse => {
      if (method === 'initialize') return {jsonrpc:'2.0',id,result:{
        protocolVersion:params.protocolVersion, id:'demo.user', version:'1.0.0', service:'demo.reports',
        capabilities:['run','progress','cancel']}};
      if (method === 'run') return {jsonrpc:'2.0',id,result:transform(params)};
      return {jsonrpc:'2.0',id,result:{connected:method==='connect'}};
    };
    // @ts-expect-error Exactly one framing strategy is required.
    const framing: ProtocolRequest = { type: 'json', value: { hex: '01', length: 1, untilHex: '0a' } };
    const analysis: Run<'mysql-binlog'> = ({ events }) => ({
      type: 'table', columns: ['位置'], rows: events.map(event => [event.position])
    });
    const json: ScriptResult = { type: 'json', value: { list: [1, true, null, 'ok'] } };
    // @ts-expect-error Guests cannot access the server's raw Info.
    type Raw = ScriptEvent['info'];
    // @ts-expect-error Text tools never receive events.
    const leaked: Run<'extension'> = ({ events }) => ({ type: 'text', text: String(events.length) });
    // @ts-expect-error The public entry point is synchronous.
    const asyncRun: Run = async () => ({ type: 'text', text: '' });
    // @ts-expect-error Arbitrary output views are unavailable.
    const html: ScriptResult = { type: 'html', text: '' };
    // @ts-expect-error A table cell cannot embed an object.
    const table: ScriptResult = { type: 'table', columns: ['x'], rows: [[{}]] };
  `;
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (file, ...rest) => file.replaceAll('\\', '/') === name
    ? ts.createSourceFile(name, source, ts.ScriptTarget.ES2022)
    : original(file, ...rest);
  const program = ts.createProgram([name], options, host);
  expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
}, 15000);
