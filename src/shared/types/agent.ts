import type { DbType, EnvTag } from './connection';

// ─── AI Model Providers ──────────────────────────────────────

export type ModelProviderKind =
  | 'deepseek-builtin'
  | 'openai-compatible'
  | 'anthropic';

export interface ModelProfile {
  id: string;
  name: string;
  kind: ModelProviderKind;
  baseUrl: string;
  /** Only a new value is accepted from the editor. Stored keys stay in the main process. */
  apiKey?: string;
  /** True keeps the existing key for this endpoint. False explicitly discards it. */
  savedApiKey?: boolean;
  model: string;
  temperature?: number;
  maxTokens?: number;
  isBuiltin?: boolean;
}

export type McpDiscovery = 'flat'|'lazy'|'both'|'auto';
export interface McpClientPolicy {
  name:string;
  /** Empty means no access. Only an explicit "*" grants the whole global connection scope. */
  connections:string[];
  tools:string[];
  discovery:McpDiscovery;
}
export interface McpClient extends McpClientPolicy {
  id:string;
  fingerprint:string;
}
export type McpClientChange =
  | {kind:'create';policy:McpClientPolicy}
  | {kind:'update';id:string;policy:McpClientPolicy}
  | {kind:'remove'|'rotate';id:string};
export interface McpClientReceipt {id:string;token?:string}
export interface McpBridgeSettings {
  enabled:boolean;
  port:number;
  excludeProd:boolean;
  allowedConnectionIds:string[];
}
export interface McpBridgeConfig extends McpBridgeSettings {
  cliToken:string;
  clients:McpClient[];
}
export interface McpToolOption {name:string;label:string;pluginId?:string}

export interface McpBridgeStatus {
  running: boolean;
  port: number;
  url: string;
  mcpEndpoint: string;
  cliToken:string;
  tools:McpToolOption[];
  cliScriptPath: string;
  bridgeFilePath: string;
  exposedToolCount: number;
  error?: string;
}

export interface AgentConfig {
  activeProfileId: string;
  profiles: ModelProfile[];
  permissionMode: AgentPermissionMode;
  schemaOnlyPrivacy: boolean;
  offlineMode: boolean;
  mcpBridge: McpBridgeConfig;
}

export interface SystemEnvInfo {
  platform: string;
  arch: string;
  osRelease: string;
  isXinchuangLinux: boolean;
  encryptionBackend: string;
  nodeVersion: string;
  electronVersion: string;
}

export type AgentPermissionMode = 'ask' | 'agent' | 'auto';

// ─── Agent Conversation, Tool Calls, Approvals, Charts ───────

export type ToolRiskLevel = 'read' | 'write';

export interface AgentChartSpec {
  title: string;
  type: 'bar' | 'line' | 'pie';
  xKey: string;
  yKey: string;
  data: Array<Record<string, unknown>>;
}

export interface AgentFileDiff {
  remotePath: string;
  oldContent: string;
  newContent: string;
}

export interface AgentToolCallRecord {
  id: string;
  name: string;
  label: string;
  risk: ToolRiskLevel;
  args: Record<string, unknown>;
  status: 'running' | 'awaiting-approval' | 'approved' | 'rejected' | 'completed' | 'error';
  resultSummary?: string;
  resultData?: unknown;
  error?: string;
  durationMs?: number;
  /** Local coordinates of a completed database read. Never accepted from the model. */
  evidence?: {
    number: number;
    connectionRevision: string;
    connectedAt: string;
    database?: string;
    sql?: string;
  };
  approvalId?: string;
  connectionId?: string;
  connectionName?: string;
  connectionEnv?: EnvTag;
  previewText?: string;
  fileDiff?: AgentFileDiff;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  reasoning?: string;
  toolCalls?: AgentToolCallRecord[];
  charts?: AgentChartSpec[];
  sqlBlocks?: Array<{ sql: string; connectionId?: string; database?: string; dbType?: DbType }>;
  createdAt: string;
  streaming?: boolean;
  error?: string;
}

export interface AgentContextHint {
  connectionId?: string;
  /** Local revision for stale target checks. Never sent to the model. */
  connectionRevision?: string;
  connectionName?: string;
  dbType?: DbType;
  database?: string;
  schema?: string;
  table?: string;
  collection?: string;
  esIndex?: string;
  redisDb?: number;
  sftpPath?: string;
  selectedSql?: string;
}

export interface AgentAuditEntry {
  mcpClientId?:string;
  id: string;
  timestamp: string;
  toolName: string;
  risk: ToolRiskLevel;
  connectionId?: string;
  connectionName?: string;
  summary: string;
  decision: 'auto' | 'approved' | 'rejected' | 'blocked';
  success: boolean;
  durationMs: number;
}

/** The model receives only these explicitly selected aggregate values. */
export interface BinlogStats {
  scope: 'page' | 'range';
  scanned: number;
  matched: number;
  counts: Record<'INSERT' | 'UPDATE' | 'DELETE', number>;
  partial: boolean;
}

/** Source coordinates and identity are exclusively for desktop navigation. */
export interface BinlogEvidence extends BinlogStats {
  connectionId: string;
  toolId: string;
  file: string;
  position: number;
  endPosition: number;
}

export interface BinlogSnapshot extends BinlogEvidence {
  connectionRevision: string;
  toolRevision: string;
}

/** Explicitly selected live database sessions. Local only, scoped to one conversation. */
export interface AgentReadScope {
  targets: Array<{ connectionId: string; connectionRevision: string; connectedAt: string }>;
  productionConfirmed: boolean;
  recipient: Pick<ModelProfile, 'id' | 'baseUrl' | 'model' | 'kind'>;
  schemaOnlyPrivacy: boolean;
  offlineMode: boolean;
}

export interface AgentRunRequest {
  runId: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  /** Exclusive with context, overrides, and binlogAnalysis. */
  readGrant?: string;
  /** Host-side snapshot id, with the recipient reviewed for this turn. */
  panel?: Pick<AgentReadScope,'recipient'|'schemaOnlyPrivacy'|'offlineMode'> & {id:string};
  context?: AgentContextHint;
  profileId?: string;
  permissionMode?: AgentPermissionMode;
  schemaOnlyPrivacy?: boolean;
  binlogAnalysis?: {
    stats: BinlogStats;
    recipient: Pick<ModelProfile, 'baseUrl' | 'model' | 'kind'>;
  };
}

export type AgentStreamEvent =
  | { runId: string; type: 'token'; delta: string }
  | { runId: string; type: 'reasoning'; delta: string }
  | { runId: string; type: 'tool-start'; toolCall: AgentToolCallRecord }
  | { runId: string; type: 'tool-approval'; toolCall: AgentToolCallRecord }
  | { runId: string; type: 'tool-end'; toolCall: AgentToolCallRecord }
  | { runId: string; type: 'chart'; chart: AgentChartSpec }
  | { runId: string; type: 'done'; finalText: string }
  | { runId: string; type: 'error'; message: string };
