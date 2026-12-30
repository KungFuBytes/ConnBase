import type { BinlogFile, BinlogReport as DriverReport, BinlogGroup } from '../../../sdk/binlog';

export * from '../../../sdk/binlog';

/** Desktop-only assessment of observed event boundaries. Counts are events, never rows. */
export interface BinlogReport extends DriverReport {
  groups: (BinlogGroup & {
    confirmedEvents: number;
    pendingEvents: number;
    pendingFrom?: number;
  })[];
}

/** Only file metadata or host-generated guidance may cross the preflight IPC boundary. */
export type BinlogCheck =
  | { ok: true; files: BinlogFile[] }
  | { ok: false; stage: 'connection' | 'capability' | 'logging' | 'access'; reason: string; hint: string };
