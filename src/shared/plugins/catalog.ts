import { BINLOG_READER } from '../types/binlog';
import type { ConnectionConfig, DbType } from '../types/connection';
import type { LocalTool, PluginExtension, DriverDescriptor } from '../types/localTools';

type ToolRuntime = 'extension' | 'quickjs' | 'binlog-filter';

interface Descriptor {
  extension?: PluginExtension;
  id: string;
  name: string;
  version: string;
  description: string;
  source: 'local';
  targets: DbType[];
  enabled: boolean;
  available: boolean;
  reason?: string;
}

export type ConnectorPlugin = Descriptor & DriverDescriptor & {
  kind: 'connector';
  runtime: 'connector';
};
export type ToolPlugin = Descriptor & {
  kind: 'tool';
  runtime: ToolRuntime;
  driver?: never;
  defaultPort?: never;
};
export type ProtocolPlugin = Descriptor & {
  kind:'protocol';
  runtime:'protocol';
  driver?:never;
  defaultPort:number;
};
export type Plugin = ConnectorPlugin | ToolPlugin | ProtocolPlugin;

function installed(item: LocalTool): Plugin {
  const shared: Descriptor = {
    id:item.id, name:item.name, description:item.description, version:item.version,
    source:'local', targets:[],
    enabled:item.enabled, available:item.enabled,
    reason:item.enabled ? undefined : '插件已停用',
  };
  if (item.extension) {
    const {runtime}=item.extension;
    return runtime.type==='protocol'
      ? {...shared,extension:item.extension,kind:'protocol',runtime:'protocol',defaultPort:runtime.defaultPort}
      : {...shared,extension:item.extension,kind:'tool',runtime:'extension'};
  }
  if (item.script) return {
    ...shared, kind:'tool', runtime:'quickjs', targets:item.script === 'mysql-binlog' ? ['mysql'] : [],
  };
  if (item.connector) return { ...shared, kind:'connector', runtime:'connector', ...item.connector };
  return { ...shared, kind:'tool', runtime:'binlog-filter', targets:['mysql'] };
}

export function providesBinlog(connector?: ConnectorPlugin): boolean {
  return !!connector?.available && connector.driver === 'mysql' && connector.profile.capabilities.includes(BINLOG_READER);
}

/** One dependency resolution pass shared by the main process and every desktop entry point. */
export function pluginCatalog(external: readonly LocalTool[] = []): Plugin[] {
  const plugins = external.map(installed);
  const providers = enabledConnectors(plugins);
  for (const p of plugins) {
    if (p.kind !== 'tool' || !p.available) continue;
    if (p.extension?.runtime.type==='pipeline') {
      const missing=p.extension.runtime.steps.find(step=>!external.some(item=>canCompose(step,item)));
      if (missing) {
        p.available=false;
        p.reason='需要已启用的独立工具 '+missing.id+' v'+missing.version;
      }
    } else if (p.targets.length && !providers.some(providesBinlog)) {
      p.available = false;
      p.reason = '请先安装并启用支持 Binlog 读取的 MySQL 连接器';
    }
  }
  return plugins;
}

/** A pipeline can only call computing plugins from the same channel. No implicit process or connection grants. */
export function canCompose(step:{id:string;version:string}, item:LocalTool) {
  return item.id===step.id && item.version===step.version && item.enabled &&
    item.script==='extension' &&
      (item.extension?.runtime.type==='wasm' || item.extension?.runtime.type==='quickjs');
}

export function isConnector(p: Plugin): p is ConnectorPlugin {
  return p.kind === 'connector';
}

export function enabledConnectors(plugins: Plugin[]): ConnectorPlugin[] {
  return plugins.filter(isConnector).filter(p=>p.available);
}

export function connectorFields(plugin: ConnectorPlugin) {
  return {
    type:plugin.driver, connectorId:plugin.id, connectorSource:plugin.source, port:plugin.defaultPort,
  };
}

/** An unavailable connector must not silently fall back to another plugin with the same driver. */
export function connectorFor(plugins: Plugin[], config: ConnectionConfig): ConnectorPlugin | undefined {
  const plugin = plugins.find(p=>p.id===config.connectorId);
  if (plugin?.kind !== 'connector' || plugin.driver !== config.type) return;
  if (plugin.source !== config.connectorSource) return;
  return plugin;
}
