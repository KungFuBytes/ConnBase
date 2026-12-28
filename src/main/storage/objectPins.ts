import { createHash } from 'node:crypto';
import { validate as validUuid } from 'uuid';
import { sqlObjectKey, validObjectIdentity, type SqlObjectIdentity } from '../../shared/types/objectPins';
import type { StoredConnection } from './connectionVault';

export interface StoredObjectPin {
  id: string;
  connectionId: string;
  revision: string;
  object: SqlObjectIdentity;
}

export function validObjectPins(pins: StoredObjectPin[] | undefined, connections: StoredConnection[]) {
  if (pins === undefined) return true;
  const ids = new Set<string>(), keys = new Set<string>();
  const targets = new Set(connections.map(c => c.config.id));
  return Array.isArray(pins) && pins.every(pin => {
    if (!pin || Object.keys(pin).some(k => !['id','connectionId','revision','object'].includes(k)) ||
        typeof pin.id !== 'string' || !validUuid(pin.id) || ids.has(pin.id) || !targets.has(pin.connectionId) ||
        typeof pin.revision !== 'string' || !/^[a-f0-9]{64}$/.test(pin.revision) || !validObjectIdentity(pin.object)) return false;
    const key = JSON.stringify([pin.connectionId, pin.revision, sqlObjectKey(pin.object)]);
    if (keys.has(key)) return false;
    ids.add(pin.id);
    keys.add(key);
    return true;
  });
}

/** Include the stored configuration and referenced jump configuration without opening credentials. */
export function pinRevision(connections: StoredConnection[], id: string) {
  const config = connections.find(c => c.config.id === id);
  if (!config) throw Error('连接不存在。');
  const source = config.config.ssh.sharedFrom;
  const owner = source ? connections.find(c => c.config.id === source) : undefined;
  return createHash('sha256').update(JSON.stringify([config, owner])).digest('hex');
}
