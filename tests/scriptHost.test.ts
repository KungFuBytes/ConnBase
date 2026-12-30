import { afterEach, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { LocalToolStore } from '../src/main/tools/localTools';
import { buildToolPackage } from '../src/main/tools/buildPackage';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { ScriptHost } from '../src/main/plugins/scriptHost';
import { BinlogPlugin } from '../plugins/workbenches/data/src/main/plugins/binlogPlugin';
import { pluginCatalog } from '../src/shared/plugins/catalog';
import { scriptInput } from '../src/main/plugins/scriptInput';
import type { ScriptRequest } from '../src/shared/types/pluginScript';

let dir:string;
let tools:LocalToolStore;
let owner:ScriptHost;
let req:ScriptRequest;
let registry: ConnectionRegistry;
beforeEach(async ()=>{
  dir=mkdtempSync(join(tmpdir(),'connbase-script-host-'));
  const worker = join(dir,'sandbox.cjs');
  buildSync({entryPoints:['src/main/plugins/sandbox.ts'],outfile:worker,bundle:true,platform:'node',target:'node20'});
  tools=new LocalToolStore(dir);
  registry=new ConnectionRegistry();
  registry.plugins.attach(tools);
  owner=new ScriptHost(registry,tools,worker);
  const name='examples/sdk/text-stats/';
  const bytes=buildToolPackage(readFileSync(name+'manifest.json'),readFileSync(name+'index.mjs'));
  const input=join(dir,'input.cbp');
  writeFileSync(input,bytes);
  const preview=await tools.preview(input);
  const [plugin]=tools.install(preview.token);
  req={id:plugin.id,scriptHash:plugin.scriptHash!,version:plugin.version,requestId:randomUUID(),text:'one two one'};
});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('routes workbench input and refuses to impersonate a result view from ordinary runs',async()=>{
  const review=await tools.preview(join(process.cwd(),'examples/sdk/workbench.cbp'));
  tools.install(review.token);
  const tool=tools.list().find(p=>p.id==='example.cell-stats')!;
  const base={id:tool.id,version:tool.version,scriptHash:tool.scriptHash!,text:'abc\ndef',requestId:randomUUID()};
  expect((await owner.run({...base,workbenchId:'lines'})).result).toEqual({type:'text',text:'文本行数 2'});
  expect((await owner.run({...base,workbenchId:'characters'})).result).toEqual({type:'text',text:'字符数 7'});
  for(const invalid of [{workbenchId:'columns'},{workbenchId:'absent'},{resultViewId:'size'},
    {view:{id:'size',slot:'result'}},{workbenchId:undefined}]){
    await expect(owner.run({...base,...invalid})).rejects.toThrow();
  }
  await expect(owner.run(base,undefined,{slot:'result',id:'size'})).rejects.toThrow();
  await expect(owner.run({...base,workbenchId:'lines'},()=>{},{slot:'result',id:'columns'})).rejects.toThrow();
  await expect(owner.run(base,()=>{},{slot:'task',id:'columns'})).rejects.toThrow();
  await expect(owner.run(base,()=>{},{slot:'workbench',id:'lines'})).rejects.toThrow();
  const text=JSON.stringify({kind:'rows',columns:['c1'],rows:[['***']]});
  expect((await owner.run({...base,text},()=>{},{slot:'result',id:'size'})).result).toEqual({type:'text',text:'1 行，1 列'});
  const task={slot:'task' as const,id:'report'};
  const body={kind:'task',source:tool.id,result:{type:'text',text:'字符数 7'}};
  const report=(value:unknown)=>owner.run({...base,text:JSON.stringify(value)},()=>{},task);
  expect((await report(body)).result).toEqual({type:'table',columns:['统计项','数量'],rows:[['字符数',7]]});
  for(const input of [{...body,source:'other'},{...body,result:{type:'json',value:7}},
    {...body,result:{type:'text',text:7}},{...body,input:'secret'}]){
    await expect(report(input)).rejects.toThrow(/任务视图输入/);
  }
});

it('runs the installed release only and rejects stale references, caller-supplied data and revoked permissions',async()=>{
  expect((await owner.run(req)).result).toEqual({type:'table',columns:['词','次数'],rows:[['one',2],['two',1]]});
  await expect(owner.run({...req,version:'0.1.0'})).rejects.toThrow();
  await expect(owner.run({...req,scriptHash:'e'.repeat(64)})).rejects.toThrow();
  await expect(owner.run({...req,binlog:{connectionId:'a',file:'e.000001',position:4,limit:1}})).rejects.toThrow();
  await expect(owner.run({...req,code:'ignored'} as ScriptRequest)).rejects.toThrow();
  tools.setEnabled(req.id,false);
  await expect(owner.run(req)).rejects.toThrow();
});

it('does not pass raw SQL, unrecognized metadata or file/connection identifiers to guest code',()=>{
  const event={position:4,endPosition:10,serverId:1,eventType:'Query',info:'sensitive',connectionId:'private'};
  const input=scriptInput('mysql-binlog','',[event]);
  expect(input).toEqual({text:'',events:[{position:4,endPosition:10,serverId:1,eventType:'Query'}]});
  expect(()=>scriptInput('extension','',[event])).toThrow();
});

it('rejects concurrent runs and prevents cancelled work from publishing a result',async()=>{
  const waiting = owner.run(req);
  await expect(owner.run({...req,requestId:randomUUID()})).rejects.toThrow(/运行/);
  owner.cancel(req.requestId);
  await expect(waiting).rejects.toThrow(/取消/);
  const pending=owner.run({...req,requestId:randomUUID()});
  tools.setEnabled(req.id,false);
  owner.invalidate();
  await expect(pending).rejects.toThrow();
});

it('links script analyzers to a MySQL connector but leaves independent plugins available',async()=>{
  const [tool]=tools.list();
  const preview=await tools.preview(join(process.cwd(),'examples/sdk/event-stats.cbp'));
  const plugins=pluginCatalog(tools.install(preview.token));
  expect(plugins.find(p=>p.id===tool.id)?.available).toBe(true);
  expect(plugins.find(p=>p.id===preview.tool.id)?.available).toBe(false);
});

it('runs the installed Binlog tool only while its independently installed reader is available', async () => {
  const install = async (name: string) => {
    const preview = await tools.preview(join(process.cwd(), 'examples/optional', name + '.cbp'));
    tools.install(preview.token);
    return preview.tool;
  };
  const tool = await install('binlog');
  const available = () => pluginCatalog(tools.list()).find(item => item.id === tool.id)?.available;
  expect(tool.version).toBe('2.0.1');
  expect(available()).toBe(false);
  const connector = await install('mysql');
  expect(available()).toBe(true);
  const { startBinlogServer } = createRequire(import.meta.url)('./fixtures/mysql-binlog.cjs');
  const server = await startBinlogServer();
  const request = {
    id:tool.id, version:tool.version, scriptHash:tool.scriptHash!, requestId:randomUUID(), text:'UPDATE',
    binlog:{connectionId:'loopback', file:'mysql-bin.000001', position:4, limit:20},
  };
  try {
    const state = await registry.connect({
      id:'loopback', name:'Fixture', type:'mysql', env:'dev', host:'127.0.0.1', port:server.port,
      username:'demo', password:'demo', readOnly:true, createdAt:'', updatedAt:'',
      connectorId:connector.id, connectorSource:'local',
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true},
    });
    expect(state.status).toBe('connected');
    const response = await owner.run(request);
    expect(response.result).toMatchObject({ type:'table', rows:[['shop.orders','UPDATE',1,88,368,456]] });
    const binlog = new BinlogPlugin(registry, tools);
    await expect(binlog.check('loopback',tool)).resolves.toEqual({ok:true,files:[{name:'mysql-bin.000001',size:606}]});
    await expect(binlog.check('loopback',{...tool,version:'0.0.0'})).resolves.toMatchObject({ok:false,stage:'capability'});
    const source = readFileSync('examples/optional/binlog.cbp');
    const name = readdirSync(dir).find(file=>file.endsWith('.cbp') && readFileSync(join(dir,file)).equals(source));
    expect(name).toBeDefined();
    writeFileSync(join(dir,name!), 'invalid snapshot');
    await expect(binlog.check('loopback',tool)).resolves.toMatchObject({ok:false,stage:'capability'});
    await expect(binlog.files('loopback',tool)).rejects.toThrow('快照');
    await expect(binlog.scan({...request.binlog,requestId:'broken',maxEvents:20,endPosition:606},tool))
      .rejects.toThrow('快照');
    writeFileSync(join(dir,name!),source);
    tools.setEnabled(connector.id,false);
    expect(available()).toBe(false);
    await expect(owner.run(request)).rejects.toThrow();
    expect((await owner.run(req)).result.type).toBe('table');
  } finally {
    await registry.disconnectAll();
    await server.close();
  }
  tools.uninstall(connector.id);
  expect(available()).toBe(false);
}, 15000);
