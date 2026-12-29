import type { BinlogCheck, BinlogPage, BinlogRequest, BinlogReport, BinlogScanProgress, BinlogScanRequest } from './binlog';
import type { LocalBinlogView } from './localBinlog';
import type { LocalObjectPin, ObjectPinRequest } from './objectPins';
import type { LocalTool, ToolPreview } from './localTools';
import type { DriverActionRequest, DriverActionResponse } from './connection';
import type {
  AgentAuditEntry,
  AgentConfig,
  AgentReadScope,
  AgentRunRequest,
  AgentStreamEvent,
  McpBridgeSettings, McpClientChange, McpClientReceipt,
  McpBridgeStatus,
  ModelProfile,
  SystemEnvInfo,
} from './agent';
import type {
  ActiveConnectionState,
  ConnectionConfig,
  NetworkRef,
  ConnectionGroup,
  ConnectionTestResult,
  ConnectionStep,
  PendingConnectionQuestion,
} from './connection';
import type {
  ApplyMutationsRequest,
  ApplyMutationsResult,
  DatabaseTree,
  DDLChangeRequest,
  QueryExecutionResponse,
  TableDataRequest,
  TableDataResponse,
  TableStructure,
} from './database';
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
} from './nosql';
import type {
  ServerSystemInfo,
  SftpListResponse,
  SftpTransferProgress,
  SshShellClosedEvent,
  SshShellDataEvent,
} from './ssh';
import type {
  AppSettings,
  ExportRequest,
  ExportResult,
  HistoryEntry,
  ImportRequest,
  ImportResult,
  SavedSnippet,
  SqlScriptFile,
} from './workspace';

import type { ExtensionApi, ScriptRequest, ScriptResponse } from './pluginScript';

export interface NexusApi {
  updates: import('./updates').UpdateApi;
  diagnostics: import('./diagnostics').DiagnosticApi;
  security: import('./security').SecurityApi;
  plugins: ExtensionApi & import('./pluginSnapshot').SnapshotApi & {
    run(request: ScriptRequest): Promise<ScriptResponse>;
    onProgress(listener:(update:{requestId:string;percent:number})=>void):()=>void;
    cancel(requestId: string): Promise<void>;
  };
  tools: {
    list: () => Promise<LocalTool[]>;
    preview: () => Promise<ToolPreview | null>;
    verifyPackage: (id:string,version:string) => Promise<import('./localTools').PackageReceipt>;
    publisherStatus: () => Promise<import('./localTools').CatalogStatus>;
    importCatalog: () => Promise<import('./localTools').CatalogUpdate|null>;
    publisherFeed: () => Promise<import('./localTools').CatalogFeedState>;
    setPublisherFeed: (url:string|null) => Promise<import('./localTools').CatalogFeedState|null>;
    checkCatalog: () => Promise<import('./localTools').CatalogFeedState>;
    onCatalogFeed: (listener:(state:import('./localTools').CatalogFeedState,applied?:import('./localTools').CatalogUpdate)=>void)=>()=>void;
    official: () => Promise<import('./localTools').OfficialEntry[]>;
    previewOfficial: (id:string,source:import('./localTools').OfficialSource) => Promise<ToolPreview>;
    cancelPreview: () => Promise<void>;
    install: (token: string) => Promise<LocalTool[]>;
    setEnabled: (id: string, enabled: boolean) => Promise<LocalTool[]>;
    uninstall: (id: string) => Promise<LocalTool[]>;
    checkBinlog: (connectionId: string, tool: Pick<LocalTool, 'id' | 'version'>) => Promise<BinlogCheck>;
    readBinlog: (request: BinlogRequest, tool: Pick<LocalTool, 'id' | 'version'>) => Promise<BinlogPage & { scanned: number }>;
    scanBinlog: (request:BinlogScanRequest, tool:Pick<LocalTool,'id'|'version'>) => Promise<BinlogReport>;
    cancelBinlogScan: (requestId:string) => Promise<void>;
    onBinlogProgress: (listener:(value:BinlogScanProgress)=>void) => () => void;
    exportBinlogReport: (report:BinlogReport) => Promise<boolean>;
    openLocalBinlog: (requestId: string) => Promise<LocalBinlogView | null>;
    pageLocalBinlog: (requestId: string, token: string, firstRow: number) => Promise<LocalBinlogView | null>;
    closeLocalBinlog: (token: string) => Promise<void>;
    exportLocalBinlog: (token: string) => Promise<boolean>;
    cancelLocalBinlog: (requestId: string) => Promise<void>;
  };
  // Window & System
  window: {
    minimize: () => Promise<void>;
    maximizeToggle: () => Promise<void>;
    close: () => Promise<void>;
    reportGridDrafts: (pending: boolean) => void;
    onReviewGridDrafts: (listener: (target: 'window' | 'reload') => void) => () => void;
    isMaximized: () => Promise<boolean>;
    pickFile: (options: {
      title?: string;
      filters?: Array<{ name: string; extensions: string[] }>;
      mode?: 'open' | 'save' | 'directory';
      defaultPath?: string;
    }) => Promise<string | null>;
    getPathForFile: (file: File) => string;
    getSystemEnv: () => Promise<SystemEnvInfo>;
    saveFeedback: (text:string) => Promise<boolean>;
  };

  // Connections & Groups (Encrypted storage)
  connections: {
    lanAddresses:()=>Promise<string[]>;
    networkProfiles:()=>Promise<import('./network').NetworkProfile[]>;
    saveNetworkProfile:(draft:import('./network').NetworkDraft)=>Promise<import('./network').NetworkProfile>;
    deleteNetworkProfile:(ref:NetworkRef)=>Promise<void>;
    probeNetwork:(id:string,request:import('./network').NetworkProbe)=>Promise<import('./network').NetworkResult>;
    cancelNetwork:(id:string)=>Promise<void>;
    duplicate: (id: string) => Promise<ConnectionConfig>;
    list: () => Promise<{ connections: ConnectionConfig[]; groups: ConnectionGroup[]; tagNames: string[] }>;
    save: (config: ConnectionConfig, groupName?: string, draftId?:string) => Promise<ConnectionConfig>;
    delete: (id: string) => Promise<void>;
    saveGroup: (group: ConnectionGroup) => Promise<ConnectionGroup>;
    deleteGroup: (id: string) => Promise<void>;
    test: (config: ConnectionConfig, requestId?: string, draftId?:string) => Promise<ConnectionTestResult>;
    cancelTest: (requestId:string) => Promise<void>;
    formAction: (config:ConnectionConfig,request:DriverActionRequest)=>Promise<DriverActionResponse>;
    cancelFormAction: (requestId:string)=>Promise<void>;
    onQuestion: (ask:(question:PendingConnectionQuestion)=>void,close:(id:string)=>void)=>()=>void;
    answer: (id:string,value:string|null)=>Promise<boolean>;
    onTestProgress: (listener:(id:string,step:ConnectionStep)=>void) => () => void;
    onTunnelLost: (listener:(id:string,connectedAt?:string)=>void) => () => void;
    connect: (id: string) => Promise<ActiveConnectionState>;
    disconnect: (id: string) => Promise<void>;
    getStatuses: () => Promise<Record<string, ActiveConnectionState>>;
    exportConfigs: () => Promise<{ success: boolean; canceled?: boolean; filePath?: string; count?: number; error?: string }>;
    importConfigs: () => Promise<{ success: boolean; canceled?: boolean; importedCount?: number; error?: string }>;
  };

  // SQL Operations
  sql: import('./slowLog').SlowLogApi & {
    activity: (req:import('./sqlActivity').SqlActivityRequest) => Promise<import('./sqlActivity').ActivityReading>;
    activityArchive: (req:import('./sqlActivity').ActivityArchiveRequest) => Promise<import('./sqlActivity').ActivityArchiveView>;
    previewDml: (req:import('./dmlPreview').DmlPreviewRequest) => Promise<import('./dmlPreview').DmlPreview>;
    prepareQueryEdit: (source:string,row:number) => Promise<import('./queryEdits').QueryEditPreview>;
    applyQueryEdit: (req:import('./queryEdits').QueryEditRequest) => Promise<void>;
    openScript: () => Promise<{file: SqlScriptFile; text:string} | null>;
    saveScript: (id:string|null, text:string) => Promise<SqlScriptFile | null>;
    releaseScript: (id:string) => Promise<void>;
    objectPins: (request: ObjectPinRequest) => Promise<LocalObjectPin[]>;
    getSchemaTree: (connectionId: string) => Promise<DatabaseTree>;
    catalog: (req:import('./catalog').CatalogRequest)=>Promise<import('./catalog').CatalogResult>;
    getTableStructure: (
      connectionId: string,
      database: string,
      table: string,
      schema?: string
    ) => Promise<TableStructure>;
    getTableData: (req: TableDataRequest) => Promise<TableDataResponse>;
    explainQuery: (connectionId: string, sql: string, database?: string, requestId?: string,
      params?:import('../utils/sqlParameters').SqlParameter[]) => Promise<QueryExecutionResponse>;
    executeQuery: (
      connectionId: string,
      sql: string,
      database?: string,
      requestId?: string,
      params?:import('../utils/sqlParameters').SqlParameter[]
    ) => Promise<QueryExecutionResponse>;
    cancelQuery: (requestId:string) => Promise<void>;
    executionOptions: (connectionId: string) => Promise<{cancel: boolean; manual: boolean; bound:boolean}>;
    openTemporaryWrite: (request:{tab:string;connectionId:string;database:string;minutes:1|5})=>Promise<{token:string;expires:number}>;
    revokeTemporaryWrite: (token:string)=>Promise<void>;
    executeTemporaryWrite: (request:{tab:string;connectionId:string;database:string;token:string;sql:string;
      params?:import('../utils/sqlParameters').SqlParameter[]; requestId:string})=>Promise<QueryExecutionResponse>;
    onTemporaryWriteCleared:(listener:()=>void)=>()=>void;
    beginTransaction: (tab: string, connectionId: string, database?: string) => Promise<string>;
    transactionActive: (token: string) => Promise<boolean>;
    finishTransaction: (token: string, commit: boolean) => Promise<void>;
    executeTransaction: (token: string, sql: string, requestId: string,
      params?:import('../utils/sqlParameters').SqlParameter[]) => Promise<QueryExecutionResponse>;
    applyMutations: (req: ApplyMutationsRequest) => Promise<ApplyMutationsResult>;
    schemaDeployment: (req: import('./schemaDeployment').SchemaDeploymentRequest) => Promise<import('./schemaDeployment').SchemaDeploymentResponse>;
    previewDDL: (req: DDLChangeRequest) => Promise<{token:string;statements:string[]}>;
    applyDDL: (token:string) => Promise<{ success: boolean; statements: string[]; error?: string }>;
  };

  // MongoDB Operations
  mongo: {
    getDatabases: (connectionId: string) => Promise<MongoDatabaseMeta[]>;
    findDocuments: (req: MongoFindRequest) => Promise<MongoFindResponse>;
    insertDocument: (
      connectionId: string,
      database: string,
      collection: string,
      docJson: string
    ) => Promise<{ success: boolean; insertedId?: string; error?: string }>;
    updateDocument: (
      connectionId: string,
      database: string,
      collection: string,
      idValue: unknown,
      docJson: string
    ) => Promise<{ success: boolean; modifiedCount?: number; error?: string }>;
    deleteDocument: (
      connectionId: string,
      database: string,
      collection: string,
      idValue: unknown
    ) => Promise<{ success: boolean; deletedCount?: number; error?: string }>;
    executeCommand: (req: MongoCommandRequest) => Promise<MongoCommandResponse>;
  };

  // Redis Operations
  redis: {
    getDatabases: (connectionId: string) => Promise<RedisDbMeta[]>;
    scanKeys: (req: RedisScanRequest) => Promise<RedisScanResponse>;
    getKeyDetail: (connectionId: string, db: number, key: string) => Promise<RedisKeyDetail>;
    mutateKey: (
      connectionId: string,
      mutation: RedisMutationRequest
    ) => Promise<{ success: boolean; message?: string; error?: string }>;
    executeCommand: (
      connectionId: string,
      db: number,
      commandLine: string
    ) => Promise<RedisCliResult>;
    deleteByPattern: (
      connectionId: string,
      db: number,
      pattern: string
    ) => Promise<{ success: boolean; deletedCount: number; error?: string }>;
  };

  // Elasticsearch Operations
  es: {
    getIndices: (connectionId: string) => Promise<EsIndexMeta[]>;
    search: (req: EsSearchRequest) => Promise<EsSearchResponse>;
    indexDocument: (
      connectionId: string,
      index: string,
      docJson: string,
      id?: string
    ) => Promise<{ success: boolean; id?: string; error?: string }>;
    deleteDocument: (
      connectionId: string,
      index: string,
      id: string
    ) => Promise<{ success: boolean; error?: string }>;
    executeRest: (req: EsRestRequest) => Promise<EsRestResponse>;
  };

  // SSH Terminal Operations
  ssh: {
    openShell: (
      connectionId: string,
      cols: number,
      rows: number
    ) => Promise<{ sessionId: string }>;
    writeShell: (sessionId: string, data: string) => Promise<void>;
    resizeShell: (sessionId: string, cols: number, rows: number) => Promise<void>;
    closeShell: (sessionId: string) => Promise<void>;
    execCommand: (
      connectionId: string,
      command: string
    ) => Promise<{ stdout: string; stderr: string; code: number }>;
    getServerInfo: (connectionId: string) => Promise<ServerSystemInfo>;
    onShellData: (listener: (ev: SshShellDataEvent) => void) => () => void;
    onShellClosed: (listener: (ev: SshShellClosedEvent) => void) => () => void;
  };

  // SFTP File Operations
  virtualFiles: {
    open(scope:import('../utils/virtualFiles').FileViewScope):Promise<import('../utils/virtualFiles').FileViewAccess|null>;
    command(token:string,command:import('../utils/virtualFiles').FileViewCommand):Promise<import('../utils/virtualFiles').FileViewResponse>;
    cancel(token:string,requestId:string):Promise<void>;
    onProgress(listener:(token:string,event:import('../utils/virtualFiles').FileTransferProgress)=>void):()=>void;
    close(requestId:string):Promise<void>;
  };
  sftp: {
    listDir: (connectionId: string, remotePath?: string) => Promise<SftpListResponse>;
    readFile: (
      connectionId: string,
      remotePath: string
    ) => Promise<{ content: string; size: number }>;
    writeFile: (
      connectionId: string,
      remotePath: string,
      content: string
    ) => Promise<{ success: boolean; error?: string }>;
    mkdir: (
      connectionId: string,
      remotePath: string
    ) => Promise<{ success: boolean; error?: string }>;
    createFile: (
      connectionId: string,
      remotePath: string
    ) => Promise<{ success: boolean; error?: string }>;
    rename: (
      connectionId: string,
      oldPath: string,
      newPath: string
    ) => Promise<{ success: boolean; error?: string }>;
    deleteEntry: (
      connectionId: string,
      remotePath: string,
      isDirectory: boolean
    ) => Promise<{ success: boolean; error?: string }>;
    chmod: (
      connectionId: string,
      remotePath: string,
      modeOctal: string
    ) => Promise<{ success: boolean; error?: string }>;
    uploadFiles: (
      connectionId: string,
      remoteDir: string,
      localPaths?: string[]
    ) => Promise<{ success: boolean; canceled?: boolean; uploaded: number; error?: string }>;
    downloadFile: (
      connectionId: string,
      remotePath: string
    ) => Promise<{ success: boolean; canceled?: boolean; localPath?: string; error?: string }>;
    onProgress: (listener: (ev: SftpTransferProgress) => void) => () => void;
  };

  // History, Snippets, Settings
  workspace: {
    syncCatalog: ()=>Promise<import('./sync').SyncCatalog>;
    syncPreview: (request:import('./sync').SyncRequest,reviewId?:string)=>Promise<import('./sync').SyncPreview|null>;
    syncApply: (request:import('./sync').SyncRequest,id:string)=>Promise<import('./sync').SnippetRef|void>;
    syncDavProfiles: ()=>Promise<import('./sync').DavProfile[]>;
    syncSaveDav: (destination:import('./sync').WebDavDestination)=>Promise<import('./sync').DavProfile>;
    syncForgetDav: (id:string)=>Promise<void>;
    syncS3Profiles: ()=>Promise<import('./sync').S3Profile[]>;
    syncTestS3: (destination:import('./sync').S3Destination,save:boolean)=>Promise<import('./sync').S3Profile|void>;
    syncForgetS3: (id:string)=>Promise<void>;
    syncProfiles: ()=>Promise<import('./sync').SnippetProfile[]>;
    syncForget: (ref:import('./sync').SnippetRef)=>Promise<void>;
    syncCancel: ()=>Promise<void>;
    syncStatus: ()=>Promise<import('./sync').SyncScheduleStatus|null>;
    syncCheck: (id:string)=>Promise<import('./sync').ScheduleResult>;
    syncRemove: (id:string)=>Promise<void>;
    onSyncChanged: (listener:()=>void)=>()=>void;
    getHistory: () => Promise<HistoryEntry[]>;
    addHistory: (entry: Omit<HistoryEntry, 'id' | 'executedAt'>) => Promise<HistoryEntry>;
    clearHistory: () => Promise<void>;
    getSnippets: () => Promise<SavedSnippet[]>;
    saveSnippet: (snippet: SavedSnippet) => Promise<SavedSnippet>;
    deleteSnippet: (id: string) => Promise<void>;
    getSettings: () => Promise<AppSettings>;
    saveSettings: (settings: Partial<AppSettings>) => Promise<AppSettings>;
  };

  // Data Import / Export
  io: {
    transferData: (req: import('./transfer').TransferRequest) => Promise<import('./transfer').TransferResult>;
    transferBatch: (req: import('./transfer').TransferBatchRequest) => Promise<import('./transfer').TransferBatchResult>;
    transferRecovery: (req: import('./transfer').TransferRecoveryRequest) => Promise<import('./transfer').TransferRecovery[]>;
    replaceTable: (req: import('./transfer').ReplaceRequest) => Promise<import('./transfer').ReplaceResult>;
    compareRows: (req: import('./rowComparison').LargeComparisonRequest) => Promise<import('./rowComparison').LargeComparisonResult>;
    exportTransferReport: (token:string) => Promise<boolean>;
    cancelJob: (requestId: string) => Promise<void>;
    onProgress: (listener: (event: import('./transfer').IoProgress) => void) => () => void;
    exportData: (req: ExportRequest, requestId: string) => Promise<ExportResult>;
    importData: (req: ImportRequest) => Promise<ImportResult>;
    importCsvStream: (req: import('./workspace').CsvStreamRequest) => Promise<ImportResult>;
  };

  // AI Agent & Model Hub
  agent: {
    getConfig: () => Promise<AgentConfig>;
    saveConfig: (patch: Partial<AgentConfig>) => Promise<AgentConfig>;
    saveProfile: (profile: ModelProfile) => Promise<AgentConfig>;
    deleteProfile: (profileId: string) => Promise<AgentConfig>;
    testProfile: (
      profile: ModelProfile
    ) => Promise<{ success: boolean; latencyMs: number; message: string }>;
    authorizeTargets: (scope: AgentReadScope) => Promise<string>;
    releaseTargets: (grant: string) => Promise<void>;
    run: (req: AgentRunRequest) => Promise<void>;
    abort: (runId: string) => Promise<void>;
    resolveApproval: (
      approvalId: string,
      approved: boolean,
      editedArgs?: Record<string, unknown>
    ) => Promise<void>;
    getAuditLogs: () => Promise<AgentAuditEntry[]>;
    clearAuditLogs: () => Promise<void>;
    onStream: (listener: (ev: AgentStreamEvent) => void) => () => void;
  };

  // Local MCP Server & CLI Bridge
  mcp: {
    getStatus: () => Promise<McpBridgeStatus>;
    updateConfig: (patch: Partial<McpBridgeSettings>) => Promise<McpBridgeStatus>;
    changeClient: (change:McpClientChange) => Promise<McpClientReceipt>;
    regenerateCliToken: () => Promise<McpBridgeStatus>;
  };
}

declare global {
  interface Window {
    nexusApi?: NexusApi;
  }
}
