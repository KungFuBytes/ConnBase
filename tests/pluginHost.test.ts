import { beforeEach, describe, expect, it } from 'vitest';
import { PluginHost } from '../src/main/plugins/pluginHost';
import { BinlogPlugin } from '../src/main/plugins/binlogPlugin';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { connectorFields, connectorFor, enabledConnectors, pluginCatalog } from '../src/shared/plugins/catalog';
import type { LocalTool } from '../src/shared/types/localTools';
import type { ConnectionConfig } from '../src/shared/types/connection';

import { signedDriver } from './fixtures/connector';
const sqlite = signedDriver('sqlite');
const preset: LocalTool = {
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

  it('makes a filter available only with an installed and enabled MySQL connector', () => {
    const available=(...rows:LocalTool[])=>pluginCatalog([filter,...rows])[0].available;
    expect(available()).toBe(false);
    expect(available({...preset,enabled:false})).toBe(false);
    expect(available(preset)).toBe(true);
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
