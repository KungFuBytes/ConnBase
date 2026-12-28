import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { PluginSpec } from '../src/renderer/components/tools/PluginInfo';
import { driverLabel, pluginTerms } from '../src/shared/plugins/labels';
import { BINLOG_READER } from '../src/shared/types/binlog';
import type { LocalTool } from '../src/shared/types/localTools';

const item: LocalTool = {
  minAppVersion:'2.0.0-beta.4',
  id:'demo.example', name:'示例', description:'测试', version:'1.0.0', author:'Demo', enabled:true, filter:{},
};
const render = (tool: LocalTool) => renderToStaticMarkup(createElement(PluginSpec, { item:tool }));
const driver = (driver:string, capabilities:string[] = []):LocalTool => ({
  ...item, connector:{driver, defaultPort:driver === 'postgresql' ? 5432 : 3306,
    profile:{kind:'sql', transport:'tcp', accentColor:'#0066cc', capabilities}},
});

it('连接器只展示清单声明的类型和能力，搜索简称不改变正式标识', () => {
  const postgres = driver('postgresql');
  expect(render(postgres)).toContain('PostgreSQL');
  expect(render(postgres)).toContain('TCP · 默认端口 5432');
  expect(pluginTerms(postgres)).toContain('pg');
  expect(driverLabel('pg')).toBe('pg');
  expect(pluginTerms(driver('mysql'))).not.toContain('pg');
  expect(render(driver('mysql'))).toContain('未声明 Binlog 读取能力');
  expect(render(driver('mysql', [BINLOG_READER]))).toContain('提供 Binlog 读取');
  expect(render(driver('oceanbase', [BINLOG_READER]))).not.toContain('提供 Binlog 读取');
  expect(render({ ...postgres, name:'MySQL Binlog' })).not.toContain('Binlog');
});

it('筛选、日志分析、独立工具和协议连接器预览显示不同连接要求', () => {
  for (const tool of [item, { ...item, script:'mysql-binlog' as const }]) {
    expect(render(tool)).toContain('需要支持 Binlog 读取的 MySQL 连接器');
    expect(render(tool)).toContain('账号须有日志读取权限');
  }
  const independent: LocalTool = { ...item, script:'extension', extension:{
    runtime:{ type:'quickjs', entry:'index.mjs' }, ui:false, ai:false,
  }};
  const protocol: LocalTool = { ...independent, extension:{
    runtime:{type:'protocol', entry:'index.mjs', tls:true, defaultPort:8883}, ui:false, ai:false,
  }};
  expect(render(independent)).toContain('无需连接');
  expect(render(protocol)).toContain('自定义协议连接器 · TLS · 默认端口 8883');
  expect(render(protocol)).not.toContain('声明适配');
  expect(pluginTerms(protocol)).not.toContain('mysql binlog');
  expect(pluginTerms({script:'extension'})).toEqual([]);
});

it('协议的适配型号与传输、权限分开展示并可独立检索', () => {
  const protocol: LocalTool = { ...item, script:'extension', extension:{
    runtime:{type:'protocol', entry:'index.mjs', tls:false, defaultPort:8000, deviceModels:['ESP32','Mini.v2']},
    ui:false, ai:false,
  }};
  const html = render(protocol);
  expect(html).toContain('声明适配 · ESP32、Mini.v2');
  expect(html).toContain('自定义协议连接器 · TCP 明文');
  expect(html).toContain('network:connection');
  expect(html).not.toContain('ai:tool');
  expect(pluginTerms(protocol)).toEqual(expect.arrayContaining(['ESP32', 'Mini.v2', 'TCP']));
});
