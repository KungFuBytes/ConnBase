import { validate, version } from 'uuid';
import { transferBatchLimit, type TransferCheck, type TransferItem, type TransferTable } from '../../shared/types/transfer';
import type { StoredConnection } from './connectionVault';

export interface StoredTransferRecovery {
  id: string;
  revision: string;
  updatedAt: string;
  binding: string;
  entries: { item: TransferItem; signature: string; status: TransferCheck['status'] }[];
}

export const transferRecoveryLimit = 20;
const maxBytes = 512 * 1024;
const uuid4 = (s: string) => typeof s === 'string' && validate(s) && version(s) === 4;
const digest = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const name = (s: string) => typeof s === 'string' && !!s.trim() && s.length <= 512 && !/[\0\ud800-\udfff]/u.test(s);
const statuses: TransferCheck['status'][] = ['not-run', 'unknown', 'stopped', 'failed', 'committed'];
const modes: TransferItem['mode'][] = ['append', 'skip', 'update', 'upsert'];

function only(value: object, keys: string[]) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key));
}

function dense(values: unknown[], limit: number) {
  if (!Array.isArray(values) || values.length > limit) return false;
  const keys = Object.keys(values);
  return keys.length === values.length && keys.every((k, i) => k === String(i));
}

function validMapping({ mapping, mode }: TransferItem) {
  if (!dense(mapping, 4096)) return false;
  const sources = new Set<string>(), targets = new Set<string>();
  for (const pair of mapping) {
    if (!only(pair, ['source', 'target']) || !name(pair.source) || sources.has(pair.source)) return false;
    sources.add(pair.source);
    if (pair.target === null) continue;
    if (!name(pair.target) || targets.has(pair.target)) return false;
    targets.add(pair.target);
  }
  // A merge that can update needs at least one key and one non-key. The
  // actual columns, field types and key identities are checked on re-preview.
  return targets.size >= (mode === 'update' || mode === 'upsert' ? 2 : 1);
}

function tableInBatch(table: TransferTable, first: TransferTable, seen: Set<string>, connections: Set<string>) {
  if (!only(table, ['connectionId', 'database', 'schema', 'table']) || !name(table.connectionId) ||
      !connections.has(table.connectionId) || !name(table.database) || !name(table.table) ||
      (table.schema !== undefined && !name(table.schema)) || table.connectionId !== first.connectionId ||
      table.database !== first.database || table.schema !== first.schema) return false;
  const key = table.table.toLowerCase();
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

// Recovery data is a new preview request, never a serialized execution proof.
// In particular, no row samples, filters, driver objects or approvals belong here.
export function validTransferRecovery(value: StoredTransferRecovery, connections: StoredConnection[]) {
  if (!only(value, ['id', 'revision', 'updatedAt', 'binding', 'entries']) ||
      !uuid4(value.id) || !uuid4(value.revision) || !digest(value.binding) ||
      typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt)) ||
      new Date(value.updatedAt).toISOString() !== value.updatedAt ||
      !dense(value.entries, transferBatchLimit) || value.entries.length < 2) return false;
  const saved = new Set(connections.map(c => c.config.id));
  const sources = new Set<string>(), targets = new Set<string>();
  for (const entry of value.entries) {
    if (!only(entry, ['item', 'signature', 'status']) || !statuses.includes(entry.status) ||
        !digest(entry.signature)) return false;
    const { item } = entry;
    if (!only(item, ['mode', 'source', 'target', 'mapping']) || !modes.includes(item.mode) ||
        !tableInBatch(item.source, value.entries[0].item.source, sources, saved) ||
        !tableInBatch(item.target, value.entries[0].item.target, targets, saved) ||
        item.source.connectionId === item.target.connectionId || !validMapping(item)) return false;
  }
  return value.entries.some(entry => entry.status !== 'committed') &&
    Buffer.byteLength(JSON.stringify(value)) <= maxBytes;
}

export function validTransferRecoveries(values: StoredTransferRecovery[] | undefined, connections: StoredConnection[]) {
  return values === undefined || (dense(values, transferRecoveryLimit) &&
    values.every(value => validTransferRecovery(value, connections)) &&
    new Set(values.map(value => value.id.toLowerCase())).size === values.length);
}
