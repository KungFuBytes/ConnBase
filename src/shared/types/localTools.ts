import type { BinlogEvent } from './binlog';
import type { DriverAction, ToolViews } from '../../../sdk/index';
import type { DbType, DriverField } from './connection';

export interface ConnectorSummary {
  driver: DbType;
  defaultPort: number;
}

export interface DriverProfile {
  kind: 'sql' | 'mongodb' | 'redis' | 'elasticsearch' | 'ssh';
  transport: 'tcp' | 'file' | 'ssh';
  accentColor: string;
  capabilities: string[];
  defaults?: { username?: string; database?: string };
  fields?: DriverField[];
  actions?: DriverAction[];
}

export interface DriverDescriptor extends ConnectorSummary {
  profile: DriverProfile;
}

export interface ToolBinding {
  role:string;
  label:string;
  targets:DbType[];
  capabilities:string[];
  access:'summary'|'schema'|'rows'|'plan'|'routine';
}

export type PanelService='storage:local';
export function panelServices(ext?:PluginExtension):PanelService[]{
  const runtime=ext?.runtime;
  if(!ext?.ui || (runtime?.type!=='quickjs' && runtime?.type!=='wasm') || runtime.bindings)return [];
  return runtime.services??[];
}

export type ExtensionRuntime =
  | { type: 'quickjs'; entry: 'index.mjs'; bindings?:ToolBinding[]; views?:ToolViews; services?:PanelService[] }
  | { type: 'wasm'; entry: 'index.wasm'; bindings?:ToolBinding[]; views?:ToolViews; services?:PanelService[] }
  | { type: 'protocol'; entry: 'index.mjs'; defaultPort: number; tls: boolean; deviceModels?: string[] }
  | { type: 'pipeline'; steps: { id: string; version: string }[] }
  | { type: 'stdio'; service: string };

export interface PluginExtension {
  runtime: ExtensionRuntime;
  ui: boolean;
  ai: boolean;
}

export type {ToolView, ViewContext} from '../../../sdk/index';
export function toolViews(extension:PluginExtension|undefined,slot?:ToolViews[number]['slot']) {
  const runtime=extension?.runtime;
  if(runtime?.type!=='quickjs' && runtime?.type!=='wasm')return [];
  return runtime.views?.filter(item=>!slot || item.slot===slot)??[];
}

export function connectionBindings(ext?:PluginExtension):ToolBinding[] {
  const rt=ext?.runtime;
  return (rt?.type==='quickjs'||rt?.type==='wasm') && rt.bindings ? rt.bindings : [];
}

export function bindingTargets(ext:PluginExtension):DbType[] {
  return [...new Set(connectionBindings(ext).flatMap(role=>role.targets))];
}

export function extensionPermissions(ext: PluginExtension): string[] {
  const permissions: string[] = [];
  const roles=connectionBindings(ext);
  if (roles.length) permissions.push('connections:bind');
  if (roles.some(r=>r.access==='schema'||r.access==='routine')) permissions.push('schema:read');
  if (roles.some(r=>r.access==='rows')) permissions.push('data:read');
  if (roles.some(r=>r.access==='plan')) permissions.push('plans:read');
  if (ext.runtime.type === 'protocol') permissions.push('network:connection');
  if (ext.runtime.type === 'stdio') permissions.push('process:local');
  if (ext.ui) permissions.push('ui:panel');
  permissions.push(...panelServices(ext));
  if (ext.ai) permissions.push('ai:tool');
  return permissions;
}

export type ScriptProfile = 'mysql-binlog' | 'extension';

export function isScriptProfile(value: unknown): value is ScriptProfile {
  return value === 'mysql-binlog' || value === 'extension';
}

/** Only data crosses the IPC boundary. A local tool never receives a driver or credentials. */
export interface LocalTool {
  id: string;
  name: string;
  description: string;
  version: string;
  minAppVersion: string;
  author: string;
  enabled: boolean;
  /** 经过验签的驱动描述，不包含入口源码。 */
  connector?: DriverDescriptor;
  /** Binlog 脚本的摘要对应 index.mjs，扩展摘要对应整个原始 CBP。 */
  script?: ScriptProfile;
  scriptHash?: string;
  extension?: PluginExtension;
  filter: {
    database?: string;
    table?: string;
    operation?: 'INSERT' | 'UPDATE' | 'DELETE';
  };
}

export type OfficialSource = 'offline' | 'github' | 'gitee';
export interface OfficialEntry {
  id:string;
  version:string;
  sha256:string;
  tool?:LocalTool;
  problem?:string;
}
export interface PackageReceipt {
  sha256:string;
  signed:boolean;
  source:string;
}

export interface ToolPreview {
  packageHash?:string;
  integrity?:{source:OfficialSource;sha256:string};
  token: string;
  tool: LocalTool;
  warning?: string;
}

/** MySQL identifier case sensitivity depends on the server. Match only exact, known values. */
export function matchesFilter(event: BinlogEvent, filter: LocalTool['filter']): boolean {
  if (filter.database === undefined && filter.table === undefined && filter.operation === undefined) return false;
  return (filter.database === undefined || filter.database === event.database)
    && (filter.table === undefined || filter.table === event.table)
    && (filter.operation === undefined || filter.operation === event.operation);
}
