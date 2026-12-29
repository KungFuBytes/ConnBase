import type { AgentConfig, AgentReadScope } from '../types/agent';
import type { ActiveConnectionState, ConnectionConfig } from '../types/connection';
import { isSqlDb } from './sqlUtils';

/** No server commands, file access or extension tools in a database comparison. */
export function databaseReadTools(type: string): string[] {
  if (isSqlDb(type)) return ['sql_get_schema', 'sql_get_table_structure', 'sql_readonly_query', 'sql_explain'];
  if (type === 'mongodb') return ['mongo_find'];
  if (type === 'elasticsearch') return ['es_search'];
  if (type === 'redis') return ['redis_scan_and_get'];
  return [];
}

export function matchesAgentTarget(target: AgentReadScope['targets'][number], config?: ConnectionConfig,
  state?: ActiveConnectionState): boolean {
  return !!target && typeof target.connectionId === 'string' && !!target.connectionId &&
    config?.id === target.connectionId && !!config.updatedAt && config.updatedAt === target.connectionRevision &&
    state?.status === 'connected' && !!state.connectedAt && state.connectedAt === target.connectedAt;
}

export function matchesAgentRecipient(scope: Pick<AgentReadScope,'recipient'|'schemaOnlyPrivacy'|'offlineMode'>,
  config?: AgentConfig | null): boolean {
  const profile = config?.profiles.find(p => p.id === config.activeProfileId);
  const recipient = scope?.recipient;
  return !!config && !!profile && !!recipient && profile.id === recipient.id &&
    profile.baseUrl === recipient.baseUrl && profile.model === recipient.model && profile.kind === recipient.kind &&
    config.schemaOnlyPrivacy === scope.schemaOnlyPrivacy && config.offlineMode === scope.offlineMode;
}
