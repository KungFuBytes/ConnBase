import type { DriverActionResponse, DriverLogin, SSHConfig } from '../src/shared/types/connection';
import type { AnyDatabaseAdapter } from './adapter';

export * from './adapter';
export * from './readOnlySql';
export type * from '../src/shared/types/connection';
export type * from '../src/shared/types/database';
export type * from '../src/shared/types/nosql';
export type * from '../src/shared/types/ssh';
export * from '../src/shared/utils/sqlUtils';
export * from '../src/shared/utils/formatters';
export * from '../src/shared/utils/redisTree';

export interface ActiveSshTunnel {
  localHost: string;
  localPort: number;
  close: () => Promise<void>;
  failure?: Error;
}

export type CreateSshTunnel = (ssh: SSHConfig, remoteHost: string, remotePort: number,
  timeoutMs?: number, signal?: AbortSignal, onLost?: () => void) => Promise<ActiveSshTunnel>;

export interface SshHub {
  readonly failure?: Error;
  close(): void;
  forward(remoteHost: string, remotePort: number, timeoutMs: number, signal?: AbortSignal,
    onLost?: () => void): Promise<ActiveSshTunnel>;
}
export type CreateSshHub = (ssh: SSHConfig, timeoutMs: number, signal: AbortSignal) => Promise<SshHub>;

/** Created once per approved tab. Use the lifetime signal to release provider resources. */
export type FilesystemFactory = (identity:{providerId:string}, lifetime:AbortSignal) => import('./adapter').FilesystemProvider;
export interface StandaloneDriver {
  createFilesystem:FilesystemFactory;
}

export interface DriverModule {
  createFilesystem?:FilesystemFactory;
  /** Called only for a declared form action. This must not reuse a live workbench session. */
  runFormAction?(request:{
    id:string;mode:'create'|'edit';config:DriverLogin;host:string;port:number;tunneled:boolean;
  },signal:AbortSignal):Promise<DriverActionResponse>;
  createAdapter(config: DriverLogin, host: string, port: number, tunneled: boolean): AnyDatabaseAdapter;
  createSshTunnel?: CreateSshTunnel;
  createSshHub?: CreateSshHub;
}
