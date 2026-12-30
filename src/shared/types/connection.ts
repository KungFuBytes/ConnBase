import type { DriverValue } from '../../../sdk/index';
export type { DriverValue, DriverAction, DriverField, FieldCondition } from '../../../sdk/index';

/** Stable driver identifier from the installed connector. */
export type DbType = string;

export type DbCategory = 'sql' | 'nosql' | 'server';

export type EnvTag = 'local' | 'dev' | 'staging' | 'prod';

export interface NetworkRef {id:string;revision:string}
export type NetworkRoute = NetworkRef[] | 'unbound';

export interface SshForward {
  port?:number;
  lan?:{address:string;peer:string};
}

export interface SSHConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'privateKey';
  password?: string;
  /** OpenSSH SHA256 fingerprint verified for this jump host by the user. */
  hostFingerprint?: string;
  /** The owner opts in after host verification. A borrower pins the owner's public jump settings. */
  share?: boolean;
  sharedFrom?: string;
  /** Host-issued sharing grant. Disabling sharing invalidates outstanding references. */
  shareId?: string;
  privateKeyPath?: string;
  privateKey?: string;
  passphrase?: string;
}

export interface SSLConfig {
  enabled: boolean;
  rejectUnauthorized: boolean;
  caPath?: string;
  certPath?: string;
  keyPath?: string;
}

export interface ConnectionGroup {
  id: string;
  name: string;
  color: string;
  order: number;
}

export const CONNECTION_SECRETS = [
  'password', 'uri', 'apiKey', 'sshPrivateKey', 'sshPassphrase',
  'ssh.password', 'ssh.privateKey', 'ssh.passphrase',
] as const;

export type DriverSecret = `driver.${string}`;
export type ConnectionSecret = typeof CONNECTION_SECRETS[number] | DriverSecret;

export interface ConnectionConfig {
  id: string;
  /** Opaque presence flags. Keep a saved secret by retaining its name; omit the name to erase it. */
  savedSecrets?: ConnectionSecret[];
  /** Unbound records remain editable but cannot connect until a plugin is selected. */
  connectorId?: string;
  /** Pins an imported plugin to its original distribution channel. */
  connectorSource?: string;
  /** Declared non-secret fields of the selected driver. */
  driverOptions?: Record<string,DriverValue>;
  /** Only supplied on input and to the authorized driver. Never sent in saved records or to tools. */
  driverSecrets?: Record<string,string>;
  name: string;
  type: DbType;
  groupId?: string;
  /** User-defined labels, independent from the environment and its access rules. */
  tags?: string[];
  env: EnvTag;
  /** Exact database names. PROD protects the entire connection. */
  productionDatabases?:string[];
  /** Skip automatic full SQL catalog loads. The user can still explicitly request one. */
  deferCatalog?:boolean;
  color?: string;
  /** Local note, excluded from plugin logins and connection exports. */
  note?:string;
  // Network fields
  host: string;
  port: number;
  username?: string;
  password?: string;
  database?: string;
  // SQLite specific
  filePath?: string;
  // MongoDB / Elasticsearch specific
  uri?: string;
  authSource?: string;
  apiKey?: string;
  // Redis specific
  redisDb?: number;
  keySeparator?: string;
  // Standalone SSH / SFTP specific
  sshAuthMethod?: 'password' | 'privateKey';
  sshPrivateKeyPath?: string;
  sshPrivateKey?: string;
  sshPassphrase?: string;
  sftpHomePath?: string;
  // Security & Tunnel
  /** Ordered desktop-only network profiles. Exports require explicit rebinding. */
  route?:NetworkRoute;
  /** Host-only forwarding policy. Never supplied to a driver or another device. */
  sshForward?:SshForward;
  ssh: SSHConfig;
  ssl: SSLConfig;
  // Options
  readOnly?: boolean;
  connectionTimeoutMs?: number;
  createdAt: string;
  updatedAt: string;
}

/** Driver input has no authority to reference credentials kept by the desktop. */
export type DriverLogin = Omit<ConnectionConfig,'savedSecrets'|'route'|'sshForward'>;
export type DriverInputSpec={
  prompt:string;
  title?:string;
  timeoutMs?:number;
} & (
  | {kind:'secret'|'text'|'confirm';choices?:never}
  | {kind:'choice';choices:Array<{label:string;value:string}>}
);
export interface DriverInputHost {
  /** Available for the current connect call only. Cancellation stops the connection attempt. */
  requestInput(spec:DriverInputSpec):Promise<string>;
}
export interface ConnectionQuestion {
  connectorId:string;
  connectorName:string;
  version:string;
  connectionName:string;
  env:EnvTag;
  intent:'test'|'connect';
  spec:DriverInputSpec;
  expiresAt:number;
}
export interface PendingConnectionQuestion extends ConnectionQuestion {id:string}
export interface DriverActionRequest {
  id:string;
  version:string;
  mode:'create'|'edit';
  requestId:string;
}
export interface DriverActionResponse {
  success:boolean;
  message?:string;
  fieldValues?:Record<string,DriverValue>;
}
export type ConnectionStep = 'plugin' | 'ssh' | 'route' | 'connect' | 'ping';
export interface ConnectionDiagnostic {
  stage: ConnectionStep | 'dns' | 'tcp' | 'handshake' | 'tls' | 'auth' | 'database' | 'forward';
  code: string;
  hint: string;
  fingerprint?: string;
}

export interface ConnectionTestResult {
  diagnostic?: ConnectionDiagnostic;
  success: boolean;
  latencyMs: number;
  serverVersion?: string;
  message: string;
}

export interface ActiveConnectionState {
  diagnostic?: ConnectionDiagnostic;
  connectionId: string;
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  serverVersion?: string;
  latencyMs?: number;
  sshActive?: boolean;
  sshForward?:{port:number;lan?:SshForward['lan']};
  networkLayers?:number;
  sslActive?: boolean;
  error?: string;
  connectedAt?: string;
}

export const ENV_META: Record<EnvTag, { label: string; color: string; bg: string; border: string }> = {
  local: {
    label: 'LOCAL',
    color: '#38BDF8',
    bg: 'rgba(56, 189, 248, 0.14)',
    border: 'rgba(56, 189, 248, 0.35)',
  },
  dev: {
    label: 'DEV',
    color: '#34D399',
    bg: 'rgba(52, 211, 153, 0.14)',
    border: 'rgba(52, 211, 153, 0.35)',
  },
  staging: {
    label: 'STAGE',
    color: '#FBBF24',
    bg: 'rgba(251, 191, 36, 0.14)',
    border: 'rgba(251, 191, 36, 0.35)',
  },
  prod: {
    label: 'PROD',
    color: '#FB7185',
    bg: 'rgba(251, 113, 133, 0.16)',
    border: 'rgba(251, 113, 133, 0.42)',
  },
};
