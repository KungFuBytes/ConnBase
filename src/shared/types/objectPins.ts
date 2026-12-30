import type { DatabaseTree, TableMeta } from './database';

export interface SqlObjectIdentity {
  database: string;
  schema?: string;
  name: string;
  type: TableMeta['type'];
}

/** Do not disclose names from a previous configuration to the replacement connection. */
export interface LocalObjectPin {
  id: string;
  object?: SqlObjectIdentity;
}

export type ObjectPinAction =
  | { kind: 'list' }
  | { kind: 'save'; object: SqlObjectIdentity }
  | { kind: 'open' | 'remove'; id: string };

export interface ObjectPinRequest {
  connectionId: string;
  connectionRevision: string;
  connectedAt: string;
  action: ObjectPinAction;
}

export function validObjectIdentity(item: SqlObjectIdentity) {
  const label = (value: unknown) => typeof value === 'string' && !!value && value.length <= 1024 && !value.includes('\0');
  return !!item && Object.keys(item).every(k => ['database','schema','name','type'].includes(k)) &&
    label(item.database) && (item.schema === undefined || label(item.schema)) && label(item.name) &&
    (item.type === 'table' || item.type === 'view');
}

export function sqlObjectKey(item: SqlObjectIdentity) {
  return JSON.stringify([item.database,item.schema,item.name,item.type]);
}

/** The editor addresses objects by name only. A table and view collision is ambiguous too. */
export function uniqueObject(tree: DatabaseTree, object: SqlObjectIdentity) {
  let matches = 0;
  let exact = false;
  const scan = (entries: TableMeta[] | undefined, type: TableMeta['type'], schema?: string) => {
    for (const entry of entries ?? []) {
      if (entry.name !== object.name) continue;
      const actual = schema ?? entry.schema;
      if (actual !== object.schema && (entry.schema === undefined || entry.schema !== object.schema)) continue;
      matches++;
      exact = actual === object.schema && (entry.schema === undefined || entry.schema === actual) &&
        type === entry.type && type === object.type;
    }
  };
  for (const db of tree.databases) {
    if (db.name !== object.database) continue;
    scan(db.tables,'table');
    scan(db.views,'view');
    for (const schema of db.schemas ?? []) {
      scan(schema.tables,'table',schema.name);
      scan(schema.views,'view',schema.name);
    }
  }
  return matches === 1 && exact;
}
