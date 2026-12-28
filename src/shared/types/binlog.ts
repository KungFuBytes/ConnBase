import type { BinlogFile } from '../../../sdk/binlog';

export * from '../../../sdk/binlog';

/** Only file metadata or host-generated guidance may cross the preflight IPC boundary. */
export type BinlogCheck =
  | { ok: true; files: BinlogFile[] }
  | { ok: false; stage: 'connection' | 'capability' | 'logging' | 'access'; reason: string; hint: string };
