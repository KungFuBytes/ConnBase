// ─── MongoDB Types ───────────────────────────────────────────

export interface MongoCollectionMeta {
  name: string;
  documentCount?: number;
}

export interface MongoDatabaseMeta {
  name: string;
  sizeOnDisk?: number;
  collections: MongoCollectionMeta[];
}

export interface MongoIndexMeta {
  name: string;
  key: Record<string, unknown>;
  unique?: boolean;
}

export interface MongoFindRequest {
  connectionId: string;
  database: string;
  collection: string;
  filterJson?: string;
  sortJson?: string;
  projectionJson?: string;
  page: number;
  pageSize: number;
}

export interface MongoFindResponse {
  documents: Record<string, unknown>[];
  totalCount: number;
  page: number;
  pageSize: number;
  durationMs: number;
  indexes: MongoIndexMeta[];
}

export interface MongoCommandRequest {
  connectionId: string;
  database: string;
  collection?: string;
  operation: 'find' | 'aggregate' | 'insertOne' | 'updateOne' | 'deleteOne' | 'command';
  payloadJson: string;
}

export interface MongoCommandResponse {
  success: boolean;
  data: unknown;
  durationMs: number;
  message: string;
  error?: string;
}

// ─── Redis Types ─────────────────────────────────────────────

export type RedisKeyType = 'string' | 'hash' | 'list' | 'set' | 'zset' | 'stream' | 'none' | 'unknown';

export interface RedisDbMeta {
  index: number;
  keyCount: number;
}

export interface RedisKeyEntry {
  key: string;
  type: RedisKeyType;
  ttl: number; // -1 = no expire, -2 = missing, >= 0 = seconds
}

export interface RedisKeyTreeNode {
  id: string;
  label: string;
  fullKey?: string;
  isLeaf: boolean;
  keyType?: RedisKeyType;
  ttl?: number;
  count: number;
  children: RedisKeyTreeNode[];
}

export interface RedisScanRequest {
  connectionId: string;
  db: number;
  pattern?: string;
  cursor?: string;
  count?: number;
}

export interface RedisScanResponse {
  cursor: string;
  keys: RedisKeyEntry[];
  totalDbSize: number;
  durationMs: number;
}

export interface RedisZSetMember {
  member: string;
  score: number;
}

export interface RedisKeyDetail {
  key: string;
  db: number;
  type: RedisKeyType;
  ttl: number;
  memoryUsage?: number;
  length: number;
  value:
    | string
    | Record<string, string>
    | string[]
    | RedisZSetMember[]
    | null;
}

export type RedisMutationRequest =
  | { action: 'setString'; db: number; key: string; value: string; ttl?: number }
  | { action: 'setHashField'; db: number; key: string; field: string; value: string }
  | { action: 'delHashField'; db: number; key: string; field: string }
  | { action: 'pushList'; db: number; key: string; value: string; direction: 'left' | 'right' }
  | { action: 'setListIndex'; db: number; key: string; index: number; value: string }
  | { action: 'removeListValue'; db: number; key: string; value: string }
  | { action: 'addSetMember'; db: number; key: string; member: string }
  | { action: 'remSetMember'; db: number; key: string; member: string }
  | { action: 'addZSetMember'; db: number; key: string; member: string; score: number }
  | { action: 'remZSetMember'; db: number; key: string; member: string }
  | { action: 'setTtl'; db: number; key: string; ttl: number }
  | { action: 'renameKey'; db: number; key: string; newKey: string }
  | { action: 'deleteKey'; db: number; key: string };

export interface RedisCliResult {
  command: string;
  output: string;
  raw?: unknown;
  durationMs: number;
  isError?: boolean;
}

// ─── Elasticsearch Types ─────────────────────────────────────

export interface EsIndexMeta {
  name: string;
  health: 'green' | 'yellow' | 'red' | 'unknown';
  status: string;
  docsCount: number;
  storeSize: string;
  primaryShards?: number;
  replicas?: number;
}

export interface EsSearchRequest {
  connectionId: string;
  index: string;
  queryJson?: string;
  page: number;
  pageSize: number;
}

export interface EsDocumentHit {
  _id: string;
  _index: string;
  _score: number | null;
  _source: Record<string, unknown>;
}

export interface EsSearchResponse {
  hits: EsDocumentHit[];
  total: number;
  tookMs: number;
  mapping?: Record<string, unknown>;
  settings?: Record<string, unknown>;
}

export interface EsRestRequest {
  connectionId: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD';
  path: string;
  bodyJson?: string;
}

export interface EsRestResponse {
  status: number;
  ok: boolean;
  data: unknown;
  durationMs: number;
  error?: string;
}
