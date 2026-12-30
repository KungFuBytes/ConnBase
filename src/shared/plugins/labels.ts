import type { ConnectorSummary, DriverProfile, PluginExtension, ScriptProfile } from '../types/localTools';

const driverNames = new Map([
  ['mysql', 'MySQL'], ['postgresql', 'PostgreSQL'], ['mssql', 'SQL Server'], ['sqlite', 'SQLite'],
  ['redis', 'Redis'], ['mongodb', 'MongoDB'], ['elasticsearch', 'Elasticsearch'], ['ssh', 'SSH'],
  ['clickhouse', 'ClickHouse'], ['kingbase', 'KingbaseES'], ['dameng', '达梦'],
  ['opengauss', 'openGauss'], ['oceanbase', 'OceanBase'],
]);

export const driverLabel = (driver: string) => driverNames.get(driver) ?? driver;
export const binlogRequirement = '需要支持 Binlog 读取的 MySQL 连接器';
export const extensionLabel = {
  quickjs: 'QuickJS 独立工具',
  wasm: 'WebAssembly 独立工具',
  protocol: '自定义协议连接器',
  pipeline: '组合工具',
  stdio: '本机程序 · stdio',
} as const;

type PackageInfo = {
  connector?: (ConnectorSummary & { profile?: DriverProfile }) | null;
  script?: ScriptProfile | null;
  extension?: PluginExtension | null;
};

/** Search keywords only. Matching connections always uses exact identifiers and declared capabilities. */
export function pluginTerms(item?: PackageInfo): string[] {
  if (!item) return [];
  if (item.connector) {
    const { driver, profile } = item.connector;
    const terms = [driver, driverLabel(driver), '连接器', ...(profile?.capabilities ?? [])];
    if (driver === 'postgresql') terms.push('pg');
    if (profile) terms.push(profile.transport);
    for (const files of profile?.filesystems??[])terms.push('文件服务','filesystem',files.id,files.label);
    return terms;
  }
  if (item.extension) {
    const { runtime } = item.extension;
    const terms: string[] = [runtime.type, extensionLabel[runtime.type]];
    for (const role of ('bindings' in runtime && runtime.bindings) || []) {
      terms.push('绑定连接',role.label,role.role,...role.targets,...role.targets.map(driverLabel),...role.capabilities);
    }
    if (runtime.type === 'protocol') terms.push(runtime.tls ? 'TLS' : 'TCP', ...(runtime.deviceModels ?? []));
    return terms;
  }
  return item.script === 'extension' ? [] : [binlogRequirement, 'mysql binlog'];
}
