import { beforeEach, describe, expect, it } from 'vitest';
import { dependencyMatch, dependencyStatus } from '../src/renderer/store/dependency';
import { PluginHost } from '../src/main/plugins/pluginHost';
import { BinlogPlugin } from '../plugins/workbenches/data/src/main/plugins/binlogPlugin';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import {
  connectorFields, connectorFor, enabledConnectors, matchingConnections, matchingConnectors,
  pluginCatalog, supportsRequirements, toolRequirements,
} from '../src/shared/plugins/catalog';
import { BINLOG_READER } from '../src/shared/types/binlog';
import type { LocalTool } from '../src/shared/types/localTools';
import type { ConnectionConfig } from '../src/shared/types/connection';

import { signedDriver } from './fixtures/connector';
const sqlite = signedDriver('sqlite');
const preset: LocalTool = {
  minAppVersion:'2.0.0-beta.4',
  id:'example.custom', name:'Custom', description:'Custom', enabled:true, version:'1.0.0', author:'Tester',
  filter:{}, connector:{...signedDriver('mysql').item.connector!,defaultPort:7330},
};
const filter: LocalTool = { ...preset, id:'example.filter', connector:undefined, filter:{operation:'INSERT'} };
const old: ConnectionConfig = {
  type:'mysql', id:'old', name:'unbound', env:'local', host:'', port:0, createdAt:'', updatedAt:'',
  ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
  ssl:{enabled:false,rejectUnauthorized:true},
};

describe('plugin catalog', () => {
  it('starts empty and never assigns a connector based on the database type', () => {
    expect(pluginCatalog()).toEqual([]);
    const catalog = pluginCatalog([preset]);
    expect(connectorFor(catalog,old)).toBeUndefined();
    expect(connectorFor(catalog,{...old,connectorId:preset.id})).toBeUndefined();
    expect(enabledConnectors(catalog)).toHaveLength(1);
    const installed = enabledConnectors(catalog).find(p=>p.id===preset.id)!;
    const record = {...old,...connectorFields(installed)};
    expect(record).toMatchObject({connectorId:preset.id,connectorSource:'local',port:7330,type:'mysql'});
    expect(connectorFor(catalog,record)).toEqual(installed);
    expect(connectorFor(catalog,{...record,type:'ssh'})).toBeUndefined();
    expect(connectorFor(pluginCatalog(),record)).toBeUndefined();
    expect(connectorFor(catalog,{...record,connectorSource:'remote'})).toBeUndefined();
  });

  const mysql = preset.connector!;
  const withoutReader = {...preset, id:'example.basic', connector:{...mysql, profile:{...mysql.profile, capabilities:[]}}};
  const otherDriver = {...preset, id:'example.other', connector:{...mysql, driver:'postgresql'}};
  const analyzer: LocalTool = {...filter, id:'example.analyze', filter:{}, script:'mysql-binlog', scriptHash:'a'.repeat(64)};

  it.each([filter, analyzer])('explains missing, incompatible and disabled providers for $id', item => {
    const resolve = (...rows: LocalTool[]) => pluginCatalog([item, ...rows])[0];
    expect(resolve(otherDriver)).toMatchObject({available:false, reason:expect.stringContaining('安装 MySQL')});
    expect(resolve(withoutReader, otherDriver)).toMatchObject({available:false, reason:expect.stringContaining('Binlog 读取')});
    expect(resolve(withoutReader, {...preset,enabled:false})).toMatchObject({available:false, reason:expect.stringContaining('已停用')});
    expect(resolve(preset).available).toBe(true);
  });

  it('only offers connections bound to the exact compatible provider and source', () => {
    const second = {...preset, id:'example.second'};
    const disabled = {...preset, id:'example.disabled', enabled:false};
    const plugins = pluginCatalog([analyzer, otherDriver, preset, withoutReader, disabled, second]);
    const tool = plugins[0];
    if (tool.kind !== 'tool') throw new Error('Expected a tool');
    expect(toolRequirements(tool)).toEqual({targets:['mysql'], capabilities:[BINLOG_READER]});
    const providers = matchingConnectors(plugins, tool);
    expect(providers.map(c => c.id)).toEqual([preset.id, second.id]);
    const first = {...old, ...connectorFields(providers[0]), id:'first'};
    const next = {...old, ...connectorFields(providers[1]), id:'second'};
    const connections = [
      old, first, {...first, connectorId:withoutReader.id}, {...first, connectorId:disabled.id},
      {...first, type:'postgresql', connectorId:otherDriver.id}, {...first, type:'postgresql'},
      {...next, connectorSource:'other'}, next,
    ];
    expect(matchingConnections(plugins, tool, connections)).toEqual([first, next]);
    expect(matchingConnections(plugins, {...tool, available:false}, connections)).toEqual([]);
    expect(matchingConnections(plugins, {...tool, targets:[], capabilities:[]}, connections)).toEqual([]);
  });

  it('accepts matching alternatives only for a new tool, never for a bound connection', () => {
    const task = {id:'drivers.mysql', taskName:'Binlog', driver:'mysql', parentId:analyzer.id,
      requirements:{targets:['mysql'], capabilities:[BINLOG_READER]}};
    expect(dependencyMatch(task,withoutReader)).toContain(BINLOG_READER);
    expect(dependencyMatch(task,otherDriver)).toContain('驱动不匹配');
    expect(dependencyMatch(task,preset)).toBeUndefined();
    expect(dependencyStatus(task,[preset],pluginCatalog([preset]))).toBeUndefined();
    expect(dependencyStatus(task,[preset],pluginCatalog([{...preset,enabled:false}]))).toBeTruthy();
    expect(dependencyMatch({...task,parentId:undefined},preset)).toContain('插件标识');
  });

  it('requires one provider to supply every capability for an accepted target', () => {
    const needs = {targets:['mysql','postgresql'], capabilities:['sql.read', 'sql.explain']};
    const driver = {...mysql, driver:'postgresql', profile:{...mysql.profile, capabilities:['sql.read']}};
    expect(supportsRequirements(driver, needs)).toBe(false);
    expect(supportsRequirements({...driver, profile:{...driver.profile, capabilities:needs.capabilities}}, needs)).toBe(true);
  });
});

describe('desktop plugin host', () => {
  let list:LocalTool[];
  const filterOnly = {scriptSource:()=>{throw new Error('A declarative filter has no script');}};
  const external = {driverSource:sqlite.source,list:()=>structuredClone(list), ...filterOnly};
  const attach=()=>{
    const host=new PluginHost();
    host.attach(external);
    return host;
  };
  beforeEach(()=>{
    list=[];
  });
  it('blocks direct calls without installed plugins and respects removal', async ()=>{
    const registry=new ConnectionRegistry(attach());
    const plugin=new BinlogPlugin(registry,external);
    expect((await registry.testConnection(old)).success).toBe(false);
    expect(await registry.connect(old)).toMatchObject({status:'error'});
    const req={connectionId:'old',file:'a.000001',limit:1,position:4};
    await expect(plugin.files('old',filter)).rejects.toThrow(/卸载/);
    await expect(plugin.read(req,undefined as never)).rejects.toThrow(/工具/);
    list=[preset,filter];
    const bound={...old,connectorId:preset.id,connectorSource:'local'};
    expect(registry.plugins.connector(bound).driver).toBe('mysql');
    await expect(plugin.read(req,preset)).rejects.toThrow(/工具/);
    await expect(plugin.files('old',{id:filter.id,version:'1.1.0'})).rejects.toThrow(/更新/);
    list=[];
    expect(()=>registry.plugins.connector(bound)).toThrow(/移除/);
    await expect(plugin.read(req,filter)).rejects.toThrow(/卸载/);
  });

  it('keeps busy connectors installed and closes disabled sessions', async ()=>{
    list=[{...preset,connector:sqlite.item.connector}];
    const registry=new ConnectionRegistry(attach());
    const cfg={...old,type:'sqlite' as const,filePath:':memory:',connectorId:preset.id,connectorSource:'local'};
    const pending=registry.connect(cfg);
    expect(()=>registry.requireIdle(preset.id)).toThrow(/正在使用/);
    expect(await pending).toMatchObject({status:'connected'});
    expect((await registry.getSqlAdapter(cfg.id).ping()).version).toMatch(/^SQLite/);
    expect(()=>registry.requireIdle(preset.id)).toThrow(/正在使用/);
    list[0].enabled=false;
    expect(()=>registry.getSession(cfg.id)).toThrow(/已停用/);
    await registry.disconnectUnavailable();
    expect(registry.getStatuses()).toEqual({});
    registry.requireIdle(preset.id);
  });

  it('rejects a non-local source even when the driver and id both match',async ()=>{
    list=[preset];
    await expect(attach().authorize({...old,connectorId:preset.id,connectorSource:'remote'})).rejects.toThrow(/来源/);
  });
});
