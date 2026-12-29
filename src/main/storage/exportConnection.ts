import { isDeepStrictEqual } from 'node:util';
import type { ConnectionConfig, ConnectionGroup } from '../../shared/types/connection';
import { isLabelName } from '../../shared/utils/connectionLabels';
import { validProductionList } from '../../shared/utils/production';

const EXPORT_VERSION = 1;

function hasLocalSource(c: ConnectionConfig): boolean {
  return c?.connectorSource === undefined || c.connectorSource === 'local';
}

export function assertLocalSource(c: ConnectionConfig): void {
  if (!hasLocalSource(c)) throw new Error('仅支持本地连接器，请重新选择插件。');
}

export function isConnection(c: ConnectionConfig): boolean {
  return !!c && typeof c.id === 'string' && !!c.id && typeof c.name === 'string' && !!c.name &&
    typeof c.type === 'string' && !!c.type && ['local','dev','staging','prod'].includes(c.env) &&
    hasLocalSource(c) &&
    (c.groupId === undefined || (typeof c.groupId === 'string' && !!c.groupId)) &&
    (c.tags === undefined || (Array.isArray(c.tags) && c.tags.every(isLabelName))) &&
    (c.productionDatabases === undefined || validProductionList(c.productionDatabases)) &&
    (c.deferCatalog === undefined || (typeof c.deferCatalog==='boolean' &&
      ['mysql','postgresql','sqlite'].includes(c.type))) &&
    typeof c.host === 'string' && Number.isInteger(c.port) &&
    typeof c.createdAt === 'string' && typeof c.updatedAt === 'string' &&
    typeof c.ssh?.enabled === 'boolean' && typeof c.ssh.host === 'string' &&
    Number.isInteger(c.ssh.port) && typeof c.ssh.username === 'string' &&
    ['password','privateKey'].includes(c.ssh.authMethod) &&
    typeof c.ssl?.enabled === 'boolean' && typeof c.ssl.rejectUnauthorized === 'boolean';
}

export function isConnectionGroup(g: ConnectionGroup): boolean {
  return !!g && typeof g.id === 'string' && !!g.id && isLabelName(g.name) &&
    typeof g.color === 'string' && Number.isFinite(g.order);
}

export function exportConnections(connections: ConnectionConfig[], groups: ConnectionGroup[]) {
  return {
    exportedAt: new Date().toISOString(), app:'ConnBase', version:EXPORT_VERSION,
    groups, connections: connections.map(exportConnection),
  };
}

export function parseConnectionExport(raw: string) {
  const file = JSON.parse(raw) as ReturnType<typeof exportConnections>;
  if (file?.app !== 'ConnBase' || file.version !== EXPORT_VERSION ||
      typeof file.exportedAt !== 'string' || !Number.isFinite(Date.parse(file.exportedAt)) ||
      !Array.isArray(file.groups) || !file.groups.every(isConnectionGroup) ||
      !Array.isArray(file.connections) || !file.connections.every(isConnection)) {
    throw new Error('请使用当前版本 ConnBase 导出的连接配置文件。');
  }
  // Compare on the wire, where undefined optional fields are omitted. Never import injected secrets or trust decisions.
  const sanitized = file.connections.map(exportConnection);
  if (!isDeepStrictEqual(file.connections, JSON.parse(JSON.stringify(sanitized)))) {
    throw new Error('连接字段不符合 ConnBase 脱敏导出格式。');
  }
  return file;
}

// Configuration backups keep the selected driver and endpoint, never credential-bearing URIs,
// local key paths, trust decisions or unknown fields from an imported document.
export function exportConnection(c:ConnectionConfig):ConnectionConfig{
  const {id,connectorId,connectorSource,name,type,groupId,env,color,port,username,authSource,
    redisDb,keySeparator,sshAuthMethod,readOnly,connectionTimeoutMs,createdAt,updatedAt}=c;
  const plainHost=(input:string|undefined)=>input && !/[@/?#\\]/.test(input)?input:'';
  return {
    id,connectorId,connectorSource,name,type,groupId,tags:c.tags?.slice(),env,color,port,username,authSource,
    redisDb,keySeparator,sshAuthMethod,readOnly,connectionTimeoutMs,createdAt,updatedAt,
    productionDatabases:c.productionDatabases?.slice(),
    deferCatalog:c.deferCatalog,
    route:c.route===undefined?undefined:'unbound',
    host:plainHost(c.host),database:type==='sqlite'?undefined:c.database,
    ssh:{
      enabled:c.ssh.enabled,host:plainHost(c.ssh.host),port:c.ssh.port,
      username:c.ssh.username,authMethod:c.ssh.authMethod,
    },
    ssl:{enabled:c.ssl.enabled,rejectUnauthorized:c.ssl.rejectUnauthorized},
  };
}
