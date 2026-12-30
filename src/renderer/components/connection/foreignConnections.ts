import type { ConnectorPlugin } from '../../../shared/plugins/catalog';
import type { ConnectionConfig, EnvTag } from '../../../shared/types/connection';
import { labelKey } from '../../../shared/utils/connectionLabels';
import { checkInput, ConnectionInputError, parseSqlAddress, publicText, safeInputError, sqlHost, sqlPort, type SqlAddress, type SqlDriver } from './sqlAddress';

export type ForeignSource = 'DBeaver' | 'Navicat' | 'DataGrip';
type Entry = { name: string; address: SqlAddress };
export type ImportRow = Entry | { error: string };

const networkIssue = '含隧道、代理、证书或自定义驱动设置，请手动新建。';
const structureIssue = '配置结构不符合所选来源。';
const typeIssue = '仅支持 MySQL 和 PostgreSQL 直连。';
const mismatch = '主机、端口、数据库或驱动与 JDBC 地址冲突。';
const maxRows = 1000;

function named(value: unknown, address: SqlAddress): Entry {
  const name = publicText(value).trim();
  checkInput(name, '连接名称不能为空。');
  return { name, address };
}

function endpoint(type: SqlDriver, host: unknown, port: unknown, database: unknown, username: unknown): SqlAddress {
  return {
    type, host: sqlHost(host), port: sqlPort(port, type),
    database: publicText(database ?? ''), username: publicText(username ?? ''),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function empty(value: unknown) {
  return value == null || value === '' || (record(value) && !Object.keys(value).length);
}

function dbeaver(row: unknown): Entry {
  checkInput(record(row) && record(row.configuration), structureIssue);
  const { provider, driver, configuration: config } = row;
  checkInput(provider === 'mysql' || provider === 'postgresql', typeIssue);
  checkInput(driver === undefined || (provider === 'mysql' ? typeof driver === 'string' && ['mysql8', 'mysql5', 'mysql'].includes(driver)
    : driver === 'postgres-jdbc'), typeIssue);
  checkInput(['handlers', 'config-profile', 'properties', 'bootstrap', 'server'].every(key => empty(config[key]))
    && (!config['auth-model'] || config['auth-model'] === 'native'), networkIssue);
  checkInput(config.configurationType === undefined || config.configurationType === 'URL'
    || config.configurationType === 'MANUAL', structureIssue);
  // Never open credentials-config.json or transfer auth-properties, driver options or arbitrary fields.
  if (config.url) {
    checkInput(typeof config.url === 'string', structureIssue);
    const { address } = parseSqlAddress(config.url);
    checkInput(address.type === provider, mismatch);
    if (config.configurationType !== 'URL') {
      checkInput((!config.host || sqlHost(config.host).toLowerCase() === address.host.toLowerCase())
        && (config.port === undefined || sqlPort(config.port, provider) === address.port)
        && (!config.database || config.database === address.database), mismatch);
    }
    return named(row.name, address);
  }
  checkInput(config.configurationType !== 'URL', '未找到 JDBC 地址。');
  return named(row.name, endpoint(provider, config.host, config.port, config.database, undefined));
}

function navicat(node: Element): Entry {
  checkInput(node.tagName === 'Connection', structureIssue);
  const attr = (name: string) => node.getAttribute(name) ?? undefined;
  const type = attr('ConnType')?.toLowerCase();
  checkInput(type === 'mysql' || type === 'postgresql', typeIssue);
  checkInput(['SSH', 'SSL', 'HTTP', 'NamedPipe', 'UseAdvanced', 'Compression'].every(
    key => /^(?:|0|false)$/i.test(attr(key) ?? '')) && (!attr('ServiceProvider') || attr('ServiceProvider') === 'Default'),
  networkIssue);
  return named(attr('ConnectionName'), endpoint(type, attr('Host'), attr('Port'), attr('Database'), attr('UserName')));
}

function dataGrip(node: Element): Entry {
  checkInput(!node.querySelector('ssh-settings, ssl-settings, driver-properties > property, init-sql, ssh-config'), networkIssue);
  const urls = node.querySelectorAll(':scope > jdbc-url');
  checkInput(urls.length === 1, '每条连接须有一个 JDBC 地址。');
  const { address } = parseSqlAddress(urls[0].textContent?.trim() ?? '');
  const driver = node.querySelector(':scope > driver-ref')?.textContent?.trim();
  checkInput(!driver || driver === address.type || (driver === 'mysql.8' && address.type === 'mysql'), mismatch);
  return named(node.getAttribute('name'), address);
}

function inspectRows<T>(rows: T[], parse: (value: T) => Entry): ImportRow[] {
  checkInput(rows.length, '文件中没有连接。');
  checkInput(rows.length <= maxRows, '每次最多迁入 ' + maxRows + ' 条连接。');
  return rows.map(row => {
    try { return parse(row); }
    catch (error) { return { error: safeInputError(error) }; }
  });
}

/** Only the selected file is read. XML never enters the page. */
export function readForeignConnections(source: ForeignSource, text: string): ImportRow[] {
  if (source === 'DBeaver') {
    let file: unknown;
    try { file = JSON.parse(text); }
    catch { throw new ConnectionInputError('DBeaver JSON 格式错误。'); }
    checkInput(record(file) && record(file.connections) && !('app' in file), '请选择 DBeaver 的 data-sources.json。');
    return inspectRows(Object.values(file.connections), dbeaver);
  }
  checkInput(!/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(text), '不支持 XML 文档类型、实体或外部样式。');
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  checkInput(!doc.querySelector('parsererror'), 'XML 格式错误。');
  const root = doc.documentElement;
  if (source === 'Navicat') {
    checkInput(root.tagName === 'Connections', '请选择 Navicat 导出的 NCX 文件。');
    return inspectRows(Array.from(root.children), navicat);
  }
  checkInput(root.tagName === 'project', '请选择 DataGrip 的 dataSources.xml。');
  const rows = root.querySelectorAll(':scope > component[name="DataSourceManagerImpl"] > data-source');
  return inspectRows(Array.from(rows), dataGrip);
}

export type ConflictAction = 'skip' | 'rename';
type Preview = { index: number; info: string; config?: ConnectionConfig };

/** Empty IDs instruct the main process to allocate new records, never overwrite existing ones. */
export function planMigration(rows: ImportRow[], names: string[], plugins: ConnectorPlugin[],
  policy: ConflictAction, excluded: Set<number>, env: EnvTag): Preview[] {
  const used = new Set(names.map(labelKey));
  return rows.map((row, index) => {
    if ('error' in row) return { index, info: row.error };
    if (excluded.has(index)) return { index, info: '已跳过' };
    const { address } = row;
    const matching = plugins.filter(plugin => plugin.driver === address.type);
    if (!matching.length) return { index, info: '请先安装并启用对应连接器。' };
    if (matching.length > 1) return { index, info: '存在多个匹配连接器，请只启用一个。' };
    let name = row.name;
    if (policy === 'skip' && used.has(labelKey(name))) return { index, info: '重名，已跳过' };
    for (let n = 2; used.has(labelKey(name)); n++) name = row.name + ' (' + n + ')';
    used.add(labelKey(name));
    const plugin = matching[0];
    const now = new Date().toISOString();
    return {
      index, info: name === row.name ? '新建' : '改名为 ' + name,
      config: {
        id: '', name, env, readOnly: true, connectorId: plugin.id, connectorSource: plugin.source,
        type: address.type, host: address.host, port: address.port, database: address.database, username: address.username,
        ssl: address.ssl ?? { enabled: false, rejectUnauthorized: true },
        ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
        connectionTimeoutMs: address.connectionTimeoutMs ?? 15000, createdAt: now, updatedAt: now,
      },
    };
  });
}
