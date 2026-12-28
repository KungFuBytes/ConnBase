import type { BinlogEvent } from './binlog';
import type { DbType } from './connection';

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
}

export interface DriverDescriptor extends ConnectorSummary {
  profile: DriverProfile;
}

export type ExtensionRuntime =
  | { type: 'quickjs'; entry: 'index.mjs' }
  | { type: 'wasm'; entry: 'index.wasm' }
  | { type: 'protocol'; entry: 'index.mjs'; defaultPort: number; tls: boolean; deviceModels?: string[] }
  | { type: 'pipeline'; steps: { id: string; version: string }[] }
  | { type: 'stdio'; service: string };

export interface PluginExtension {
  runtime: ExtensionRuntime;
  ui: boolean;
  ai: boolean;
}

export function extensionPermissions(ext: PluginExtension): string[] {
  const permissions: string[] = [];
  if (ext.runtime.type === 'protocol') permissions.push('network:connection');
  if (ext.runtime.type === 'stdio') permissions.push('process:local');
  if (ext.ui) permissions.push('ui:panel');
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
