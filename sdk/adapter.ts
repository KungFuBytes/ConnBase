import fs from 'node:fs';
import type {
  ServerSystemInfo,
  SftpListResponse,
  SftpTransferProgress,
} from '../src/shared/types/ssh';
import type { DriverInputHost, SSLConfig } from '../src/shared/types/connection';
import type {
  ApplyMutationsRequest,
  ApplyMutationsResult,
  DatabaseTree,
  DDLChangeRequest,
  QueryExecutionResponse,
  TableDataRequest,
  TableDataResponse,
  TableStructure,
} from '../src/shared/types/database';
import type {
  EsIndexMeta,
  EsRestRequest,
  EsRestResponse,
  EsSearchRequest,
  EsSearchResponse,
  MongoCommandRequest,
  MongoCommandResponse,
  MongoDatabaseMeta,
  MongoFindRequest,
  MongoFindResponse,
  RedisCliResult,
  RedisDbMeta,
  RedisKeyDetail,
  RedisMutationRequest,
  RedisScanRequest,
  RedisScanResponse,
} from '../src/shared/types/nosql';

import type {VirtualContent, VirtualEntry, VirtualMutation} from './index';
export type FilesystemIdentity={providerId:string;connectionId?:string};
type FileTarget=FilesystemIdentity & {uri:string};
export type FileUpload=FileTarget & {transferId:string} & (
  | {phase:'begin';size:number;create:true;overwrite:false}
  | {phase:'begin';size:number;create:false;overwrite:true;etag:string}
  | {phase:'chunk';offset:number;bytes:Uint8Array}
  | {phase:'commit'|'abort'}
);
export type FileUploadReply={nextOffset:number}|{aborted:true}|VirtualMutation;
export interface FileRange {
  offset:number;
  size:number;
  etag:string;
  bytes:Uint8Array;
}
export interface FilesystemProvider {
  list(input:FileTarget & {limit:number;cursor?:string},signal:AbortSignal):Promise<{entries:VirtualEntry[];nextCursor?:string}>;
  read(input:FileTarget & {maxBytes:number},signal:AbortSignal):Promise<VirtualContent>;
  /** Each exact range is bound to the same object version. No local paths leave the host. */
  download?(input:FileTarget & {offset:number;maxBytes:number;etag?:string},signal:AbortSignal):Promise<FileRange>;
  /** Stage ordered chunks. Commit atomically if the original creation/version constraint still holds. */
  upload?(input:FileUpload,signal:AbortSignal):Promise<FileUploadReply>;
  write?(input:FileTarget & {dataBase64:string;create:boolean;overwrite:boolean;etag?:string},signal:AbortSignal):Promise<VirtualMutation>;
  createDirectory?(input:FileTarget,signal:AbortSignal):Promise<VirtualMutation>;
  delete?(input:FileTarget & {recursive:boolean},signal:AbortSignal):Promise<VirtualMutation>;
  rename?(input:FilesystemIdentity & {sourceUri:string;targetUri:string;overwrite:boolean},signal:AbortSignal):Promise<VirtualMutation>;
}
export interface StorageAdapter extends BaseAdapter {
  kind:'filesystem';
  readonly filesystems:Record<string,FilesystemProvider>;
}

export interface BaseAdapter {
  readonly filesystems?:Record<string,FilesystemProvider>;
  readonly capabilities?: Readonly<Record<string, unknown>>;
  connect(signal?: AbortSignal,host?:DriverInputHost): Promise<void>;
  disconnect(): Promise<void>;
  ping(): Promise<{ version: string; latencyMs: number }>;
}

/** Only the owner of a single live tab may use the returned dedicated backend. */
export interface SqlTransaction {
  active(): boolean;
  execute(sql: string, signal?: AbortSignal): Promise<QueryExecutionResponse>;
  executeBound?(sql: string, values: SqlBoundValue[], signal?: AbortSignal): Promise<QueryExecutionResponse>;
  finish(commit: boolean): Promise<void>;
}

export type SqlBoundValue = string | number | boolean | null;
export type SqlBoundQuery = (sql:string, values:SqlBoundValue[], database?:string, signal?:AbortSignal) => Promise<QueryExecutionResponse>;
export type SqlBatch = Record<string, unknown>[];
export type SqlPush = (rows: SqlBatch) => Promise<void>;
export interface SqlStreamRequest { database: string; sql: string; fields: string[]; requireCommitted?: true }
export interface SqlAppendRequest { database: string; schema?: string; table: string; fields: string[]; keys: string[] }
export type SqlRowStream = (req: SqlStreamRequest, push: SqlPush, signal: AbortSignal) => Promise<void>;
export type SqlVerifiedAppend = (
  req: SqlAppendRequest, produce: (push: SqlPush) => Promise<void>, signal: AbortSignal
) => Promise<void>;
export type SqlMergeMode = 'skip' | 'update' | 'upsert';
export type SqlVerifiedDelete = (
  req: SqlAppendRequest & ({action:'inspect'} | {action:'preview'|'apply'; expected:string; rows:SqlBatch}),
  beforeCommit: ()=>Promise<void>, signal: AbortSignal
)=>Promise<string>;

/** One isolated target snapshot. Review once before deletion. Verify once before commit. */
export type SqlVerifiedReplace = (
  req: SqlAppendRequest & {preview:boolean},
  review: (state:{identity:string;rows:SqlBatch})=>Promise<SqlBatch|undefined>,
  verified: ()=>void, signal:AbortSignal
)=>Promise<void>;
export type SqlMergeObservation = {
  action: 'insert' | 'update' | 'skip' | 'unchanged';
  before: Record<string,unknown> | null;
};
/** Observe each complete batch in source order before mutation. A rejected producer aborts the whole transaction. */
export type SqlVerifiedMerge = (
  req: SqlAppendRequest & {mode:SqlMergeMode;preview:boolean}, produce: (push: SqlPush) => Promise<void>,
  observe: (entries: SqlMergeObservation[]) => Promise<void>, signal: AbortSignal
) => Promise<void>;

/** Inspect the actual tables read-only. Apply rechecks that digest inside the target transaction. */
export type SqlBatchOperation =
  | {action:'inspect'}
  | {action:'apply';digest:string;sourceRows:number[];
    work:(push:(index:number,rows:SqlBatch,observe:(entries:SqlMergeObservation[])=>Promise<void>)=>Promise<void>)=>Promise<void>;
    verified:()=>void};
export type SqlVerifiedBatch = (
  tables:(SqlAppendRequest & {mode:'append'|SqlMergeMode})[],
  operation:SqlBatchOperation,signal:AbortSignal
)=>Promise<string>;

export type SchemaStep = {kind:'column';name:string;type:string} | {kind:'index';name:string;columns:string[]};
export interface SchemaInspection {
  structure:TableStructure;
  identity:string;
  revision:string;
  addableColumns:string[];
  addableIndexes:string[];
}
export interface SchemaSession {
  inspect:()=>Promise<SchemaInspection>;
  statement:(step:SchemaStep)=>string;
  execute:(step:SchemaStep)=>Promise<void>;
}
export type SqlSchemaSession = (
  req:{database:string;schema?:string;table:string;write:boolean},
  work:(session:SchemaSession)=>Promise<void>,signal:AbortSignal
) => Promise<void>;

export type CreateClock = {kind:'clock';value:'CURRENT_TIMESTAMP'|'CURRENT_DATE'|'CURRENT_TIME'|
  'LOCALTIMESTAMP'|'LOCALTIME'|'now'|'transaction_timestamp';precision:number|null};
export type CreateDefault = {kind:'number'|'text'|'boolean';value:string} | CreateClock;
export type CreateAction = 'NO ACTION'|'RESTRICT'|'CASCADE'|'SET NULL'|'SET DEFAULT';
export type CreateForeignKey = {
  name:string|null; columns:string[]; table:string; references:string[];
  onDelete:CreateAction; onUpdate:CreateAction;
};
export type CreateDefinition = {
  columns: {name:string;type:string;nullable:boolean;defaultValue:CreateDefault|null;updateClock?:true}[];
  primaryKey:string[];
  indexes:{name:string;columns:string[];unique:boolean}[];
  uniqueConstraints:{name:string|null;columns:string[]}[];
  foreignKeys:CreateForeignKey[];
  mysql?:{charset:string;collation:string};
};
export type CreateParent = {table:string;identity:string;definition:CreateDefinition} &
  ({kind:'created'} | {kind:'existing';revision:string});
export type CreateRequest = {database:string;schema?:string;table:string} & (
  | {action:'source'}
  | {action:'reference'}
  | {action:'probe';definition:CreateDefinition}
  | {action:'create';definition:CreateDefinition;expected:string;sql:string;indexSql:string[];parents:CreateParent[]}
);
export type CreateResult =
  | {kind:'source';identity:string;revision:string;definition:CreateDefinition}
  | {kind:'reference';identity:string;revision:string;definition:CreateDefinition}
  | {kind:'missing';identity:string;sql:string;indexSql:string[]}
  | {kind:'created';identity:string;definition:CreateDefinition;rows:0};
export type SqlSchemaCreate=(input:CreateRequest,signal:AbortSignal)=>Promise<CreateResult>;

export type CycleMember={table:string;definition:CreateDefinition;expected:string;sql:string;indexSql:string[];alterSql:string|null};
export type CycleRequest={database:string;schema?:string;members:CycleMember[]} &
  ({action:'probe'}|{action:'create';parents:CreateParent[]});
export type CycleResult={kind:'ready'}|
  {kind:'created';tables:{table:string;identity:string;definition:CreateDefinition;rows:0}[]}|
  {kind:'partial';statuses:('applied'|'unknown'|'not-run'|'failed'|'rolled-back')[]};
export type SqlSchemaCycle=(input:CycleRequest,signal:AbortSignal)=>Promise<CycleResult>;

export interface SqlRoutine {
  database: string;
  schema?: string;
  packageName?: string;
  name: string;
  type: 'function' | 'procedure';
  signature?: string;
}
export type SqlRoutineList = {action:'routines'; database:string; query:string; offset:number; limit:number};
export type SqlRoutineRequest = SqlRoutineList | {action:'resolveRoutine'; routine:SqlRoutine};
export type SqlRoutineResult = {kind:'routines'; items:SqlRoutine[]; hasMore:boolean};
export type SqlRoutines = (request:SqlRoutineRequest, signal:AbortSignal) => Promise<SqlRoutineResult>;

export type SqlCatalogItem = {
  database:string; schema?:string; name:string; type:'table'|'view'; column?:string;
};
export type SqlCatalogRequest =
  | {action:'databases'}
  | {action:'schemas';database:string}
  | {action:'search';database:string;schema?:string;type:'any'|'table'|'view';
     field:'name'|'column';query:string;offset:number;limit:number}
  | {action:'resolve';database:string;schema?:string;type:'table'|'view';name:string};
export type SqlCatalogResult =
  | {kind:'names';names:string[]}
  | {kind:'objects';items:SqlCatalogItem[];hasMore:boolean};
export type SqlCatalogSearch = (req:SqlCatalogRequest,signal:AbortSignal)=>Promise<SqlCatalogResult>;

export interface SqlAdapter extends BaseAdapter {
  readonly capabilities?: Readonly<Record<string, unknown> & {
    'sql.safe-mutations'?: boolean;
    'sql.bound-query'?: SqlBoundQuery;
    'sql.cancel-query'?: boolean;
    'sql.manual-transaction'?: (database?: string) => Promise<SqlTransaction>;
    'sql.stream-rows'?: SqlRowStream;
    'sql.committed-stream'?: boolean;
    'sql.verified-append'?: SqlVerifiedAppend;
    'sql.verified-merge'?: SqlVerifiedMerge;
    'sql.verified-delete'?: SqlVerifiedDelete;
    'sql.verified-replace'?: SqlVerifiedReplace;
    'sql.verified-batch'?: SqlVerifiedBatch;
    'sql.schema-session'?: SqlSchemaSession;
    'sql.schema-create'?: SqlSchemaCreate;
    'sql.schema-cycle'?: SqlSchemaCycle;
    'sql.catalog-search'?: SqlCatalogSearch;
    'sql.routines'?: SqlRoutines;
  }>;
  readonly kind: 'sql';
  getSchemaTree(): Promise<DatabaseTree>;
  getTableStructure(database: string, table: string, schema?: string): Promise<TableStructure>;
  getTableData(req: TableDataRequest): Promise<TableDataResponse>;
  executeQuery(sql: string, database?: string, signal?: AbortSignal): Promise<QueryExecutionResponse>;
  applyMutations(req: ApplyMutationsRequest): Promise<ApplyMutationsResult>;
  previewDDL(req: DDLChangeRequest): string[];
  applyDDL(req: DDLChangeRequest): Promise<{ success: boolean; statements: string[]; error?: string }>;
  getAllRows(database: string, table: string, schema?: string): Promise<Record<string, unknown>[]>;
}

export interface MongoAdapter extends BaseAdapter {
  readonly kind: 'mongodb';
  getDatabases(): Promise<MongoDatabaseMeta[]>;
  findDocuments(req: MongoFindRequest): Promise<MongoFindResponse>;
  insertDocument(
    database: string,
    collection: string,
    docJson: string
  ): Promise<{ success: boolean; insertedId?: string; error?: string }>;
  updateDocument(
    database: string,
    collection: string,
    idValue: unknown,
    docJson: string
  ): Promise<{ success: boolean; modifiedCount?: number; error?: string }>;
  deleteDocument(
    database: string,
    collection: string,
    idValue: unknown
  ): Promise<{ success: boolean; deletedCount?: number; error?: string }>;
  executeCommand(req: MongoCommandRequest): Promise<MongoCommandResponse>;
  getAllDocuments(database: string, collection: string): Promise<Record<string, unknown>[]>;
}

export interface RedisAdapter extends BaseAdapter {
  readonly kind: 'redis';
  getDatabases(): Promise<RedisDbMeta[]>;
  scanKeys(req: RedisScanRequest): Promise<RedisScanResponse>;
  getKeyDetail(db: number, key: string): Promise<RedisKeyDetail>;
  mutateKey(
    mutation: RedisMutationRequest
  ): Promise<{ success: boolean; message?: string; error?: string }>;
  executeCommand(db: number, commandLine: string): Promise<RedisCliResult>;
  deleteByPattern(
    db: number,
    pattern: string
  ): Promise<{ success: boolean; deletedCount: number; error?: string }>;
}

export interface EsAdapter extends BaseAdapter {
  readonly kind: 'elasticsearch';
  getIndices(): Promise<EsIndexMeta[]>;
  search(req: EsSearchRequest): Promise<EsSearchResponse>;
  indexDocument(
    index: string,
    docJson: string,
    id?: string
  ): Promise<{ success: boolean; id?: string; error?: string }>;
  deleteDocument(index: string, id: string): Promise<{ success: boolean; error?: string }>;
  executeRest(req: EsRestRequest): Promise<EsRestResponse>;
  getAllDocuments(index: string): Promise<Record<string, unknown>[]>;
}

export interface SshAdapter extends BaseAdapter {
  readonly kind: 'ssh';
  execCommand(command: string): Promise<{ stdout: string; stderr: string; code: number }>;
  getServerInfo(): Promise<ServerSystemInfo>;
  openShell(
    cols: number,
    rows: number,
    onData: (sessionId: string, data: string) => void,
    onClosed: (sessionId: string, reason?: string) => void
  ): Promise<{ sessionId: string }>;
  writeShell(sessionId: string, data: string): void;
  resizeShell(sessionId: string, cols: number, rows: number): void;
  closeShell(sessionId: string): void;
  listDir(remotePath?: string): Promise<SftpListResponse>;
  readFile(remotePath: string): Promise<{ content: string; size: number }>;
  writeFile(remotePath: string, content: string): Promise<{ success: boolean; error?: string }>;
  mkdir(remotePath: string): Promise<{ success: boolean; error?: string }>;
  createFile(remotePath: string): Promise<{ success: boolean; error?: string }>;
  rename(oldPath: string, newPath: string): Promise<{ success: boolean; error?: string }>;
  chmod(remotePath: string, modeOctal: string): Promise<{ success: boolean; error?: string }>;
  deleteEntry(remotePath: string, isDirectory: boolean): Promise<{ success: boolean; error?: string }>;
  uploadFile(
    localPath: string,
    remoteDir: string,
    onProgress?: (ev: SftpTransferProgress) => void
  ): Promise<void>;
  downloadFile(
    remotePath: string,
    localPath: string,
    onProgress?: (ev: SftpTransferProgress) => void
  ): Promise<void>;
}

export type AnyDatabaseAdapter = SqlAdapter | MongoAdapter | RedisAdapter | EsAdapter | SshAdapter | StorageAdapter;

export function buildTlsOptions(ssl?: SSLConfig): Record<string, unknown> | undefined {
  if (!ssl || !ssl.enabled) return undefined;
  const opts: Record<string, unknown> = {
    rejectUnauthorized: ssl.rejectUnauthorized,
  };
  try {
    if(ssl.caPath) opts.ca=fs.readFileSync(ssl.caPath,'utf8');
    if(ssl.certPath) opts.cert=fs.readFileSync(ssl.certPath,'utf8');
    if(ssl.keyPath) opts.key=fs.readFileSync(ssl.keyPath,'utf8');
  } catch { throw Object.assign(new Error('无法读取 TLS 证书文件'), {code:'TLS_FILE'}); }
  return opts;
}
