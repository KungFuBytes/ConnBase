import type { ConnectionConfig, SSHConfig } from '../src/shared/types/connection';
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

export interface DriverModule {
  createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean): AnyDatabaseAdapter;
  createSshTunnel?: CreateSshTunnel;
  createSshHub?: CreateSshHub;
}
