import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {expect,it} from 'vitest';
import {buildToolPackage} from '../src/main/tools/buildPackage';
import {parsePublishManifest,LocalToolStore} from '../src/main/tools/localTools';
import {parseCbpBytes} from '../src/main/tools/localToolPackage';
import {pluginCatalog,matchingConnections,isBinlogTool} from '../src/shared/plugins/catalog';
import {snapshotTools} from '../src/shared/types/pluginSnapshot';
import {supportsChannel} from '../src/shared/types/pluginScript';
import type {LocalTool} from '../src/shared/types/localTools';
import type {ConnectionConfig} from '../src/shared/types/connection';
import {code,extensionBase} from './fixtures/toolPackage';

const rows={role:'source',label:'订单',targets:['mysql','postgresql'],capabilities:['sql.schema-session','sql.stream-rows'],access:'rows'};
const server={role:'server',label:'主机',targets:['ssh'],capabilities:[],access:'summary'};
const runtime={type:'quickjs',entry:'index.mjs',bindings:[rows,server]};
const spec={...extensionBase,id:'user.cross-check',kind:'tool',targets:['mysql','postgresql','ssh'],
  permissions:['connections:bind','data:read'],extension:{runtime,ai:false,ui:false}};
const pack=(patch:object={})=>buildToolPackage(Buffer.from(JSON.stringify({...spec,...patch})),code);
const installed=(patch:object={})=>{
  const pkg=parseCbpBytes(pack(patch));
  return parsePublishManifest(pkg.manifest,pkg.code,pkg.panel,pkg.archiveHash);
};
const driver=(type:string,capabilities:string[]=[],enabled=true)=>({
  id:'drivers.'+type,name:type,enabled,version:'1.0.0',minAppVersion:'2.0.0-beta.4',
  connector:{driver:type,defaultPort:22,profile:{kind:type==='ssh'?'ssh':'sql',capabilities}},
} as LocalTool);

it('retains named targets in the verified package and requires each role, with alternatives within a role',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'cb-bound-'));
  try {
    const file=join(dir,'private.cbp');
    writeFileSync(file,pack());
    const store=new LocalToolStore(dir);
    const preview=await store.preview(file);
    expect(preview.tool.extension?.runtime).toEqual(runtime);
    store.install(preview.token);
    const [tool]=new LocalToolStore(dir).list();
    expect(tool).toEqual(installed());
    expect(store.extensionFiles(tool).code).toEqual(code);
    const mysql=driver('mysql'),pg=driver('postgresql',rows.capabilities),ssh=driver('ssh');
    expect(pluginCatalog([tool])[0].reason).toContain('订单');
    expect(pluginCatalog([tool,mysql,ssh])[0].reason).toContain('sql.stream-rows');
    expect(pluginCatalog([tool,pg,{...ssh,enabled:false}])[0].reason).toMatch(/主机.*停用/);
    const plugins=pluginCatalog([tool,mysql,pg,ssh]);
    const [item]=plugins;
    if(item.kind!=='tool') throw Error('expected tool');
    expect(item.available).toBe(true);
    expect(item.targets).toEqual(spec.targets);
    expect(isBinlogTool(item)).toBe(false);
    const configs=[mysql,pg,ssh].map(d=>({type:d.connector!.driver,connectorId:d.id,connectorSource:'local'} as ConnectionConfig));
    configs.push({...configs[1],connectorSource:'other'});
    expect(matchingConnections(plugins,item,configs,'source')).toEqual([configs[1]]);
    expect(matchingConnections(plugins,item,configs,'server')).toEqual([configs[2]]);
    expect(matchingConnections(plugins,item,configs)).toEqual([]);
    expect(matchingConnections(plugins,item,configs,'fake')).toEqual([]);
    const pipeline:LocalTool={...tool,id:'user.group',extension:{ai:false,ui:false,
      runtime:{type:'pipeline',steps:[{id:tool.id,version:tool.version}]}}};
    expect(pluginCatalog([pipeline,tool,pg,ssh])[0].available).toBe(false);
    expect(snapshotTools([tool,pg,ssh])).toEqual([]);
    for(const channel of ['ai','cli','mcp'] as const) expect(supportsChannel(tool,channel)).toBe(false);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it('rejects ambiguous, mismatched, hidden or unbounded requirements at package validation',()=>{
  expect(installed().extension?.runtime).toEqual(runtime);
  for(const patch of [{targets:[]},{targets:['mysql','ssh']},{targets:[...spec.targets,'redis']},
      {permissions:['connections:bind']},{permissions:['data:read','connections:bind']},
      {extension:{...spec.extension,ai:true},permissions:[...spec.permissions,'ai:tool']}]) {
    expect(()=>installed(patch)).toThrow();
  }
  for(const bindings of [[],null,[rows,rows],[rows,{...server,role:rows.role}],
    [rows,{...server,label:'a\nspoof'}],[{...rows,targets:['mysql','mysql','postgresql']},server],
    [{...rows,role:'__proto__'},server],[{...rows,capabilities:['sql.stream-rows']},server],
    [{...rows,access:'write'},server],[{...rows,connectionId:'forged'},server],
    [{...rows,capabilities:[...rows.capabilities,'sql.stream-rows']},server]]) {
    expect(()=>installed({extension:{...spec.extension,runtime:{...runtime,bindings}}})).toThrow();
  }
});

import {vi} from 'vitest';
import {ToolBindings} from '../src/main/plugins/toolBindings';
import type {ConnectionRegistry} from '../src/main/drivers/registry';
import type {ScriptHost} from '../src/main/plugins/scriptHost';

function fixture(tool=installed(),capabilities=rows.capabilities){
  const db=driver('postgresql',capabilities),ssh=driver('ssh');
  const list=[tool,db,ssh];
  const ref={id:tool.id,version:tool.version,scriptHash:tool.scriptHash!};
  const config=(p:LocalTool)=>({updatedAt:'initial',id:p.id+'-id',type:p.connector!.driver,connectorId:p.id,connectorSource:'local',
    name:'私有名称',host:'private-host',password:'private-cred',env:'test',readOnly:true});
  const state={private:false,approve:true,owner:{},revision:'b'.repeat(64)};
  const inspect=vi.fn(async(_scope:unknown,visit:(s:unknown)=>Promise<void>)=>{
    await visit({inspect:async()=>({identity:'a'.repeat(64),revision:state.revision,addableColumns:[],addableIndexes:[],
      structure:{database:'db',schema:'one',table:'orders',indexes:[],foreignKeys:[],
        columns:['id','price'].map(name=>({name,type:'integer(13) /* private */',nullable:false,primaryKey:name==='id'}))}})});
  });
  const read=vi.fn(async(_r:unknown,batch:(r:unknown)=>Promise<void>,_signal:AbortSignal)=>batch([{price:41}]));
  const session=(p:LocalTool)=>({state:{status:'connected',connectedAt:'first'},config:config(p),driver:pluginCatalog([p])[0],
    adapter:{kind:p.connector!.profile.kind,capabilities:{'sql.stream-rows':read,'sql.schema-session':inspect}}});
  const first=session(db),second=session(ssh);
  const sessions=new Map([first,second].map(s=>[s.config.id,s]));
  const registry={getSession:(id:string)=>{const s=sessions.get(id);if(!s) throw Error('未连接');return s;}} as unknown as ConnectionRegistry;
  const run=vi.fn(async(request:{text:string},check:()=>void)=>{check();return {result:{type:'text',text:request.text}};});
  const cancel=vi.fn();
  const confirm=vi.fn(async(_s:string)=>state.approve);
  const host=new ToolBindings(registry,{runBound:run,cancel} as unknown as ScriptHost,()=>list,async()=>{},()=>state.owner,confirm,()=>state.private);
  const source={tool:ref,role:'source',connectionId:first.config.id,selection:{
    database:'db',schema:'one',table:'orders',columns:['price'],limit:10,
  }};
  const serverGrant={tool:ref,role:'server',connectionId:second.config.id};
  const request=(...tokens:string[])=>({tool:ref,requestId:'task',text:'ok',tokens});
  return {host,source,serverGrant,run,request,ref,first,second,state,sessions,list,read,confirm,cancel};
}

const boundAction={id:'total',label:'合计',description:'汇总已授权的选定字段',roles:['source'],channels:['ai','mcp','cli'],
  inputSchema:{type:'object',properties:{scale:{type:'integer',minimum:1}},required:['scale'],additionalProperties:false}};
const boundSpec=(actions:unknown=[boundAction])=>installed({permissions:[...spec.permissions,'ai:tool'],
  extension:{ai:true,ui:false,runtime:{...runtime,actions}}});

it('requires the exact role set, opt-in and action channel declaration, never grants global access',()=>{
  const tool=boundSpec();
  expect(tool.extension!.runtime).toMatchObject({actions:[boundAction]});
  expect(supportsChannel(tool,'ai')).toBe(false);
  for(const roles of [undefined,[],['unknown'],['source','source'],['server',null]]){
    expect(()=>boundSpec([{...boundAction,roles}])).toThrow();
  }
  expect(()=>boundSpec([{...boundAction,channels:['cli']}])).toThrow();
});

it('binds actions only to the chosen roles, grant set, connection and channel',async()=>{
  const f=fixture(boundSpec());
  const primary=await f.host.grant(f.source);
  const other={...f.first,config:{...f.first.config,id:'other',name:'备用'}};
  f.sessions.set('other',other);
  const secondary=await f.host.grant({...f.source,connectionId:'other'});
  const extra=await f.host.grant(f.serverGrant);
  const request={tool:f.ref,action:'total',channel:'cli' as const,tokens:[primary.token]};
  expect(f.host.published('cli')).toHaveLength(0);
  for(const tokens of [[extra.token],[],[primary.token,secondary.token]])await expect(f.host.publish({...request,tokens})).rejects.toThrow();
  f.state.approve=false;
  await expect(f.host.publish(request)).rejects.toThrow();
  f.state.approve=true;
  const a=await f.host.publish(request);
  expect(a.channel).toBe('cli');
  expect(f.host.published('mcp')).toHaveLength(0);
  const [route]=f.host.published('cli');
  await expect(route.invoke({scale:0},{})).rejects.toThrow();
  await expect(route.invoke({scale:1,connectionId:'other'},{})).rejects.toThrow();
  expect(f.read).not.toHaveBeenCalled();
  const result=await route.invoke({scale:1},{});
  expect(result.type).toBe('text');
  const payload=JSON.parse(f.run.mock.calls[0][0].text);
  expect(payload).toMatchObject({kind:'connections',action:'total',arguments:{scale:1},connections:[{role:'source',rows:[[41]]}]});
  expect(payload.connections).toHaveLength(1);
  for(const value of ['private-','私有名称',primary.token,f.source.connectionId,'other','备用'])expect(JSON.stringify(payload)).not.toContain(value);
  const b=await f.host.publish({...request,tokens:[secondary.token]});
  await f.host.publish({...request,channel:'mcp'});
  expect(a.target).not.toBe(b.target);
  expect(f.host.published('cli')).toHaveLength(2);
  f.host.unpublish(a.target);
  expect(route.authorized()).toBe(false);
  expect(f.host.published('mcp')).toHaveLength(1);
  expect(f.host.published('cli')[0].info.target).toBe(b.target);
  const next=await f.host.publish(request);
  expect(next.target).not.toBe(a.target);
  await expect(route.invoke({scale:1},{})).rejects.toThrow();
  f.sessions.set(f.first.config.id,{...f.first});
  expect(f.host.published('mcp')).toHaveLength(0);
  expect(f.host.published('cli')).toHaveLength(1);
  f.state.private=true;
  expect(f.host.published('cli')).toHaveLength(0);
  f.state.private=false;
  expect(f.host.published('cli')).toHaveLength(0);
});

it.each(['revision','state','reconnect','privacy'])('expires the approved target on %s even if its id is unchanged',async reason=>{
  const f=fixture(boundSpec());
  const grant=await f.host.grant(f.source);
  await f.host.publish({tool:f.ref,action:'total',channel:'ai',tokens:[grant.token]});
  const [route]=f.host.published('ai');
  if(reason==='revision')f.first.config.updatedAt='new';
  if(reason==='state')f.first.state.status='disconnected';
  if(reason==='reconnect')f.first.state.connectedAt='another';
  if(reason==='privacy'){
    f.state.private=true;
    f.host.privacyChanged();
    f.state.private=false;
    f.host.privacyChanged();
  }
  expect(route.authorized()).toBe(false);
  expect(f.host.published('ai')).toHaveLength(0);
  await expect(route.invoke({scale:1},{})).rejects.toThrow();
  expect(f.read).not.toHaveBeenCalled();
});

it.each(['revoke','cancel','disconnect','policy'])('aborts a running bound action on %s and never delivers stale values',async reason=>{
  const f=fixture(boundSpec());
  const grant=await f.host.grant(f.source);
  const route=await f.host.publish({tool:f.ref,action:'total',channel:'ai',tokens:[grant.token]});
  const controller=new AbortController();
  let allowed=true;
  const checkAccess=()=>{if(!allowed)throw Error()};
  f.read.mockImplementationOnce(async(_r,batch,signal)=>{
    if(reason==='revoke')f.host.unpublish(route.target);
    if(reason==='cancel')controller.abort();
    if(reason==='disconnect')f.host.clear(f.source.connectionId);
    if(reason==='policy')allowed=false;
    if(reason!=='policy')expect(signal.aborted).toBe(true);
    await batch([{price:42}]);
  });
  await expect(f.host.published('ai')[0].invoke({scale:1},{signal:controller.signal,checkAccess})).rejects.toThrow();
  expect(f.read).toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
});

const role={...rows,access:'routine',capabilities:['sql.catalog-search','sql.routines']};
const forRoutines=(binding=role,permissions=['connections:bind','schema:read'])=>installed({
  targets:role.targets,permissions,extension:{...spec.extension,runtime:{...runtime,bindings:[binding]}}});
const target={database:'db',schema:'sales',type:'function',name:'tax',signature:'(integer)'} as const;

it('requires the routine capability and the metadata permission together',()=>{
  expect(forRoutines().extension?.runtime).toMatchObject({bindings:[role]});
  expect(()=>forRoutines({...role,capabilities:['sql.schema-session']})).toThrow();
  expect(()=>forRoutines({...role,capabilities:['sql.routines']})).toThrow();
  expect(()=>forRoutines({...role,capabilities:['sql.catalog-search']})).toThrow();
  expect(()=>forRoutines(role,['connections:bind'])).toThrow();
  expect(()=>forRoutines(role,['connections:bind','data:read'])).toThrow();
});

it('resolves the exact routine for review and again before sharing only its identity',async()=>{
  const f=fixture(forRoutines(),role.capabilities);
  const resolve=vi.fn(async()=>({kind:'routines',items:[target],hasMore:false}));
  Object.assign(f.first.adapter.capabilities,{'sql.routines':resolve});
  const request={tool:f.ref,role:role.role,connectionId:f.source.connectionId,routine:target};
  for(const bad of [{routine:undefined},{routine:{...target,body:'hidden'}},{selection:f.source.selection},
    {planDatabase:'db'},{routine:{...target,name:'tax\n'}},{routine:{...target,type:'table'}}]) {
    await expect(f.host.grant({...request,...bad} as typeof request)).rejects.toThrow();
  }
  expect(f.confirm).not.toHaveBeenCalled();
  const grant=await f.host.grant(request);
  expect(f.confirm.mock.calls[0][0]).toMatch(/sales.*tax.*integer/);
  expect(f.host.forConnection(request.connectionId)[0].routine).toEqual(target);
  await f.host.run(f.request(grant.token));
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(resolve).toHaveBeenCalledWith({action:'resolveRoutine',routine:target},expect.any(AbortSignal));
  const delivered=JSON.parse(f.run.mock.calls[0][0].text);
  expect(delivered.connections).toEqual([{driver:'postgresql',role:role.role,readOnly:true,
    capabilities:role.capabilities,routine:target}]);
  for(const wrong of [{schema:'archive'},{database:'else'},{packageName:'other'},{signature:'(text)'},{type:'procedure'}]){
    resolve.mockResolvedValueOnce({kind:'routines',items:[{...target,...wrong} as typeof target],hasMore:false});
    await expect(f.host.run(f.request(grant.token))).rejects.toThrow();
  }
  expect(f.run).toHaveBeenCalledOnce();
  f.host.revoke(grant.token);
  await expect(f.host.run(f.request(grant.token))).rejects.toThrow();
});

it('reviews only the selected connection in the current window and revokes exactly the reviewed grant',async()=>{
  const f=fixture();
  const a=await f.host.grant(f.source),b=await f.host.grant(f.serverGrant);
  const second=installed({id:'user.other'});
  f.list.push(second);
  const tool={id:second.id,version:second.version,scriptHash:second.scriptHash!};
  const c=await f.host.grant({...f.source,tool});
  const review=()=>f.host.forConnection(f.source.connectionId);
  expect(()=>f.host.forConnection('')).toThrow();
  expect(f.host.forConnection('unknown')).toEqual([]);
  const items=review();
  expect(items.map(r=>r.token)).toEqual([a.token,c.token]);
  expect(items[0]).toEqual({id:f.ref.id,name:f.list[0].name,author:f.list[0].author,version:f.ref.version,
    role:rows.role,label:rows.label,access:rows.access,token:a.token,selection:f.source.selection});
  expect(JSON.stringify(items)).not.toMatch(/private|私有|connectionId|scriptHash|password/);
  items[0].selection!.columns[0]='other';
  expect(review()[0].selection?.columns).toEqual(['price']);
  const newer=await f.host.grant(f.source);
  f.host.revoke(items[0].token);
  f.host.revoke(items[1].token);
  expect(review().map(r=>r.token)).toEqual([newer.token]);
  expect(f.host.forConnection(f.serverGrant.connectionId).map(r=>r.token)).toEqual([b.token]);
  f.state.private=true;
  expect(review()).toEqual([]);
  f.state.owner={};
  expect(f.host.forConnection(f.serverGrant.connectionId)).toEqual([]);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
});

it('requires the exact live providers and separate approvals, then sends only the scoped payload',async()=>{
  const f=fixture();
  await expect(f.host.grant({...f.source,connectionId:f.second.config.id})).rejects.toThrow();
  await expect(f.host.grant({...f.serverGrant,selection:f.source.selection})).rejects.toThrow();
  await expect(f.host.grant({...f.source,selection:{...f.source.selection,columns:['secret']}})).rejects.toThrow();
  expect(f.confirm).not.toHaveBeenCalled();
  f.state.approve=false;
  await expect(f.host.grant(f.source)).rejects.toThrow(/取消/);
  expect(f.host.list(f.ref)).toEqual([]);
  f.state.approve=true;
  const a=await f.host.grant(f.source),b=await f.host.grant(f.serverGrant);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.confirm.mock.calls[1][0]).toContain('SELECT "price" FROM "one"."orders" LIMIT 10');
  for(const tokens of [[a.token],[b.token,a.token],[a.token,a.token]]){
    await expect(f.host.run(f.request(...tokens))).rejects.toThrow();
  }
  const request=f.request(a.token,b.token);
  await expect(f.host.run({...request,tool:{...f.ref,id:'other'}})).rejects.toThrow();
  await f.host.run(request);
  const text=f.run.mock.calls[0][0].text;
  expect(text).not.toMatch(/private|私有|orders|drivers|session_id|password/);
  expect(JSON.parse(text)).toMatchObject({kind:'connections',text:'ok',connections:[
    {role:'source',driver:'postgresql',columns:[{name:'price',type:'integer'}],rows:[[41]]},
    {role:'server',driver:'ssh',readOnly:true},
  ]});
  expect(f.read).toHaveBeenCalledTimes(1);
  f.host.revoke(a.token);
  expect(f.host.list(f.ref)).toEqual([b]);
  await expect(f.host.run(request)).rejects.toThrow();
  expect(f.run).toHaveBeenCalledTimes(1);
});

it.each(['privacy','disconnect','update','disable','reconnect','owner','reset','structure'])(
  'discards stale scoped consent after %s',async change=>{
    const f=fixture();
    const a=await f.host.grant(f.source),b=await f.host.grant(f.serverGrant);
    if(change==='privacy') f.state.private=true;
    if(change==='disconnect') f.host.clear(f.first.config.id);
    if(change==='update') f.list[0]={...f.list[0],scriptHash:'c'.repeat(64)};
    if(change==='disable') f.list[2].enabled=false;
    if(change==='reconnect') f.sessions.set(f.second.config.id,{...f.second});
    if(change==='owner') f.state.owner={};
    if(change==='reset') f.host.clear();
    if(change==='structure') f.state.revision='f'.repeat(64);
    await expect(f.host.run(f.request(a.token,b.token))).rejects.toThrow();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
  });

it('revocation during native approval and while reading prevents late delivery',async()=>{
  const f=fixture();
  f.confirm.mockImplementationOnce(async()=>{f.host.clear();return true;});
  await expect(f.host.grant(f.source)).rejects.toThrow();
  const a=await f.host.grant(f.source),b=await f.host.grant(f.serverGrant);
  f.read.mockImplementationOnce(async (_req,batch,signal)=>{
    f.host.revoke(b.token);
    expect(signal.aborted).toBe(true);
    await batch([{price:8}]);
  });
  await expect(f.host.run(f.request(a.token,b.token))).rejects.toThrow();
  expect(f.read).toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
});
