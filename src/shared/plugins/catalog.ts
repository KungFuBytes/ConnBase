import { appVersionIssue } from '../utils/pluginCompatibility';
import { BINLOG_READER } from '../types/binlog';
import type { ConnectionConfig, DbType } from '../types/connection';
import type { LocalTool, PluginExtension, DriverDescriptor } from '../types/localTools';
import { driverLabel } from './labels';
import { bindingTargets, connectionBindings, toolViews, type ToolBinding } from '../types/localTools';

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
export interface ToolRequirements {
  targets: DbType[];
  capabilities: string[];
}
export type ToolPlugin = Descriptor & ToolRequirements & {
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
  const issue = appVersionIssue(item.minAppVersion);
  const shared: Descriptor = {
    id:item.id, name:item.name, description:item.description, version:item.version,
    source:'local', targets:[],
    enabled:item.enabled, available:!issue && item.enabled,
    reason:issue || (item.enabled ? undefined : '插件已停用'),
  };
  if (item.extension) {
    const {runtime}=item.extension;
    return runtime.type==='protocol'
      ? {...shared,extension:item.extension,kind:'protocol',runtime:'protocol',defaultPort:runtime.defaultPort}
      : {...shared,extension:item.extension,kind:'tool',runtime:'extension',targets:bindingTargets(item.extension),capabilities:[]};
  }
  if (item.connector) return { ...shared, kind:'connector', runtime:'connector', ...item.connector };
  // The manifest validator binds both Binlog runtimes to their exact targets and permissions.
  if (item.script === 'mysql-binlog') return { ...shared, ...binlogRequirements(), kind:'tool', runtime:'quickjs' };
  if (item.script) throw new Error('工具缺少有效的运行方式声明');
  return { ...shared, ...binlogRequirements(), kind:'tool', runtime:'binlog-filter' };
}

function binlogRequirements(): ToolRequirements {
  return {targets:['mysql'], capabilities:[BINLOG_READER]};
}

export function toolRequirements({targets, capabilities}: ToolPlugin): ToolRequirements {
  return {targets, capabilities};
}

/** Pure compatibility check. It can also describe disabled providers before activation. */
export function supportsRequirements(connector: DriverDescriptor, requirements: ToolRequirements): boolean {
  return connector.profile.transport!=='standalone' && requirements.targets.includes(connector.driver)
    && requirements.capabilities.every(capability => connector.profile.capabilities.includes(capability));
}

export function providesBinlog(connector?: ConnectorPlugin): boolean {
  return !!connector?.available && supportsRequirements(connector, binlogRequirements());
}

export function isBinlogTool(plugin:Plugin|undefined):boolean {
  return plugin?.kind==='tool' && (plugin.runtime==='binlog-filter'||plugin.runtime==='quickjs');
}

export function boundToolsFor(plugins:Plugin[],config:ConnectionConfig) {
  const provider=connectorFor(plugins,config);
  if(!provider?.available)return [];
  const entries=plugins.flatMap(tool=>{
    if(tool.kind!=='tool' || !tool.available)return [];
    const views=toolViews(tool.extension,'workbench');
    return connectionBindings(tool.extension).filter(role=>supportsRequirements(provider,role))
      .flatMap(binding=>(views.length?views:[undefined]).map(view=>({
        tool,binding,workbenchId:view?.id,
        label:[tool.name,binding.label,views.length>1?view?.label:undefined].filter(Boolean).join(' · '),
      })));
  });
  return entries.map(entry=>entries.some(e=>e!==entry && e.label===entry.label)
    ?{...entry,label:entry.label+' · '+entry.tool.id}:entry);
}

export function matchingConnectors(plugins: Plugin[], tool: ToolPlugin,role?:string): ConnectorPlugin[] {
  if (!tool.available) return [];
  const roles=connectionBindings(tool.extension);
  const needs=roles.length?roles.find(r=>r.role===role):role===undefined?tool:undefined;
  return needs?enabledConnectors(plugins).filter(provider => supportsRequirements(provider, needs)):[];
}

export function matchingConnections(plugins: Plugin[], tool: ToolPlugin, connections: ConnectionConfig[],role?:string): ConnectionConfig[] {
  const providers = new Set(matchingConnectors(plugins, tool,role));
  return connections.filter(connection => {
    const provider = connectorFor(plugins, connection);
    return !!provider && providers.has(provider);
  });
}

export function missingProvider(connectors: ConnectorPlugin[], requirements: ToolRequirements): string | undefined {
  const candidates = connectors.filter(c => c.profile.transport!=='standalone' && requirements.targets.includes(c.driver));
  const compatible = candidates.filter(c => supportsRequirements(c, requirements));
  if (compatible.some(c => c.available)) return;
  const label = requirements.targets.map(driverLabel).join(' 或 ');
  if (!candidates.length) return '请先安装 ' + label + ' 连接器';
  if (!compatible.length) {
    const missing = requirements.capabilities.map(c => c === BINLOG_READER ? 'Binlog 读取' : c).join('、');
    return '已安装的 ' + label + ' 连接器不支持 ' + missing + '，请安装支持该能力的连接器';
  }
  if (compatible.some(c => !c.enabled)) return label + ' 连接器已停用，请先启用';
  return compatible[0].reason ?? label + ' 连接器不可用';
}

/** One dependency resolution pass shared by the main process and every desktop entry point. */
export function pluginCatalog(external: readonly LocalTool[] = []): Plugin[] {
  const plugins = external.map(installed);
  const providers = plugins.filter(isConnector);
  for (const p of plugins) {
    if (p.kind !== 'tool' || !p.available) continue;
    if (p.extension?.runtime.type==='pipeline') {
      const missing=p.extension.runtime.steps.find(step=>!external.some(item=>canCompose(step,item)));
      if (missing) {
        p.available=false;
        p.reason='需要已启用的独立工具 '+missing.id+' v'+missing.version;
      }
    } else if (p.runtime==='extension' && p.targets.length) {
      const missing=missingRoles(providers,connectionBindings(p.extension));
      if(missing.length){
        p.reason=missing.map(({binding,reason})=>binding.label+' · '+reason).join('；');
        p.available=false;
      }
    } else if (p.targets.length) {
      p.reason = missingProvider(providers, p);
      p.available = !p.reason;
    }
  }
  return plugins;
}

/** A pipeline can only call computing plugins from the same channel. No implicit process or connection grants. */
export function canCompose(step:{id:string;version:string}, item:LocalTool) {
  return item.id===step.id && item.version===step.version && item.enabled &&
    !appVersionIssue(item.minAppVersion) && item.script==='extension' && !connectionBindings(item.extension).length &&
      (item.extension?.runtime.type==='wasm' || item.extension?.runtime.type==='quickjs');
}

export function missingRoles(connectors:ConnectorPlugin[],bindings:ToolBinding[]) {
  return bindings.flatMap(binding=>{
    const reason=missingProvider(connectors,binding);
    return reason?[{binding,reason}]:[];
  });
}

export function isConnector(p: Plugin): p is ConnectorPlugin {
  return p.kind === 'connector';
}

export function offersConnection(p:Plugin){
  return p.kind==='protocol' || (p.kind==='connector' && p.profile.transport!=='standalone');
}

export function independentServices(plugins:Plugin[]){
  return plugins.flatMap(plugin=>plugin.kind==='connector' && plugin.available
    ?(plugin.profile.filesystems??[]).filter(f=>f.scope==='standalone').map(provider=>({plugin,provider})):[]);
}

export function enabledConnectors(plugins: Plugin[]): ConnectorPlugin[] {
  return plugins.filter(isConnector).filter(p=>p.available && p.profile.transport!=='standalone');
}

export function connectorFields(plugin: ConnectorPlugin) {
  return {
    type:plugin.driver, connectorId:plugin.id, connectorSource:plugin.source, port:plugin.defaultPort,
  };
}

/** An unavailable connector must not silently fall back to another plugin with the same driver. */
export function connectorFor(plugins: Plugin[], config: ConnectionConfig): ConnectorPlugin | undefined {
  const plugin = plugins.find(p=>p.id===config.connectorId);
  if (plugin?.kind !== 'connector' || plugin.profile.transport==='standalone' || plugin.driver !== config.type) return;
  if (plugin.source !== config.connectorSource) return;
  return plugin;
}
