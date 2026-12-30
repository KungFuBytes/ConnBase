import { isProduction } from '../../shared/utils/production';
import { v4 as uuidv4 } from 'uuid';
import type { AgentReadScope } from '../../shared/types/agent';
import type { ActiveConnectionState } from '../../shared/types/connection';
import { databaseReadTools, matchesAgentRecipient, matchesAgentTarget } from '../../shared/utils/agentTargets';
import type { ConnectionRegistry } from '../drivers/registry';
import type { AppStore } from '../storage/appStore';
import type { AgentStore } from './agentStore';

interface ReadGrant {
  scope: AgentReadScope;
  // Pin registry state identity as well as the timestamp. Never retain adapters or credentials.
  sessions: Map<string, ActiveConnectionState>;
}

export class ReadGrants {
  private readonly grants = new Map<string, ReadGrant>();

  constructor(private store: AppStore, private registry: ConnectionRegistry, private agentStore: AgentStore) {}

  authorize(input: AgentReadScope) {
    if (!Array.isArray(input?.targets) || input.targets.length < 2 ||
        new Set(input.targets.map(t => t?.connectionId)).size !== input.targets.length ||
        !matchesAgentRecipient(input, this.agentStore.getConfig())) {
      throw new Error('请选择至少两个不同的在线数据库，并核对模型及隐私设置。');
    }
    const grant: ReadGrant = { scope: structuredClone(input), sessions: new Map() };
    this.validate(grant);
    const id = uuidv4();
    this.grants.set(id, grant);
    return id;
  }

  release(id: string) { this.grants.delete(id); }
  clear() { this.grants.clear(); }

  resolve(id: string) {
    const grant = this.grants.get(id);
    if (!grant) throw new Error('多连接授权已失效，请重新选择连接。');
    try {
      return this.validate(grant);
    } catch (error) {
      this.release(id);
      throw error;
    }
  }

  private validate({ scope, sessions }: ReadGrant) {
    if (!matchesAgentRecipient(scope, this.agentStore.getConfig())) {
      throw new Error('接收模型或隐私设置已变化，请重新授权。');
    }
    const statuses = this.registry.getStatuses();
    const targets = scope.targets.map(target => {
      const id = target?.connectionId;
      const config = typeof id === 'string' && this.store.getConnectionById(id);
      if (!config || !databaseReadTools(config.type).length || !matchesAgentTarget(target, config, statuses[id]) ||
          (sessions.has(id) && sessions.get(id) !== statuses[id]) ||
          this.registry.getSession(id).config.updatedAt !== config.updatedAt) {
        throw new Error('授权连接已断开、重连或配置已变化，请重新选择在线数据库。');
      }
      sessions.set(id, statuses[id]);
      return config;
    });
    if (targets.some(c => isProduction(c)) !== scope.productionConfirmed) {
      throw new Error('请单独确认所选生产连接的只读访问权限。');
    }
    return targets;
  }
}
