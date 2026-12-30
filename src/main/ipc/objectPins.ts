import { uniqueObject, validObjectIdentity, type ObjectPinRequest } from '../../shared/types/objectPins';
import { isSqlDb } from '../../shared/utils/sqlUtils';
import type { ConnectionRegistry } from '../drivers/registry';
import type { AppStore } from '../storage/appStore';

export async function manageObjectPins(store: AppStore, registry: ConnectionRegistry, request: ObjectPinRequest,
  checkAccess: () => void) {
  const invalid = '无法确认固定对象，请核对连接与目录后重试。';
  const changed = '连接已断开或配置已变化，请重新连接。';
  if (!request || Object.keys(request).some(k => !['connectionId','connectionRevision','connectedAt','action'].includes(k))) {
    throw Error(invalid);
  }
  const { connectionId, connectedAt, connectionRevision, action } = request;
  if (!action || !['save','list','open','remove'].includes(action.kind) ||
      Object.keys(action).some(k => k !== 'kind' && (action.kind === 'save' ? k !== 'object' : action.kind === 'list' || k !== 'id')) ||
      (action.kind === 'open' || action.kind === 'remove') && (typeof action.id !== 'string' || !action.id)) throw Error(invalid);
  const session = () => {
    checkAccess();
    const c = store.getConnectionById(connectionId);
    if (!c || !isSqlDb(c.type) || !connectedAt || !connectionRevision || c.updatedAt !== connectionRevision ||
        registry.getStatuses()[connectionId]?.connectedAt !== connectedAt) throw Error(changed);
    const current = registry.getSession(connectionId);
    if (current.config.updatedAt !== c.updatedAt || current.state.status !== 'connected' || current.adapter.kind !== 'sql') {
      throw Error(changed);
    }
    return current;
  };
  const active = session();
  const list = () => store.getObjectPins(connectionId);
  if (action.kind === 'list') return list();
  if (action.kind === 'remove') {
    store.removeObjectPin(connectionId, action.id);
    return list();
  }
  const object = action.kind === 'save' ? action.object : list().find(p => p.id === action.id)?.object;
  if (!object || !validObjectIdentity(object)) throw Error(invalid);
  const tree = await registry.getSqlAdapter(connectionId).getSchemaTree().catch(() => { throw Error(invalid); });
  if (session() !== active) throw Error(changed);
  if (!uniqueObject(tree,object)) throw Error('目录中未找到唯一匹配的对象，请刷新后核对。');
  if (action.kind === 'save') store.saveObjectPin(connectionId,object);
  else if (!list().some(p => p.id === action.id && p.object)) throw Error(invalid);
  return list();
}
