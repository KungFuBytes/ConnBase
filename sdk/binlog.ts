/** Server-side binary log coordinates, in bytes. The first event starts at 4. */
export interface BinlogFile {
  name: string;
  size: number;
}

export interface BinlogRequest {
  connectionId: string;
  file: string;
  position: number;
  limit: number;
}

/** SHOW BINLOG EVENTS returns event metadata. One event can represent many rows. */
export interface BinlogEvent {
  position: number;
  endPosition: number;
  serverId: number;
  eventType: string;
  info: string;
  operation?: 'INSERT' | 'UPDATE' | 'DELETE';
  database?: string;
  table?: string;
}

export interface BinlogPage {
  events: BinlogEvent[];
  nextPosition: number | null;
  /** Full page coverage, even when a filter hides the last event. */
  coveredUntil?: number;
}

export const BINLOG_SCAN_MAX_EVENTS = 50_000;
export type BinlogOperation = NonNullable<BinlogEvent['operation']>;

export interface BinlogScanRequest extends BinlogRequest {
  requestId: string;
  /** Select events starting in [position, endPosition) within one file. */
  endPosition: number;
  maxEvents: number;
}

export interface BinlogScanProgress {
  requestId: string;
  scanned: number;
  matched: number;
  coveredUntil: number;
}

export interface BinlogGroup {
  database?: string;
  table?: string;
  operation: BinlogOperation;
  count: number;
  firstPosition: number;
  lastPosition: number;
  /** Table_map for the first event, if observed during this scan. */
  sourcePosition: number;
}

export interface BinlogReport extends BinlogScanProgress {
  position: number;
  endPosition: number;
  status: 'complete' | 'limit' | 'cancelled' | 'expired' | 'error';
  error?: string;
  groups: BinlogGroup[];
  counts: Record<BinlogOperation, number>;
}

/** Session-scoped capability. Requests contain no SQL, credentials or connection handles.
 * A returned page can contain sensitive Info text. Only the host may pass sanitized events to scripts. */
export const BINLOG_READER = 'mysql.binlog.read';
export type BinlogPageInput = Omit<BinlogRequest, 'connectionId'>;
export type BinlogScanInput = Omit<BinlogScanRequest, 'connectionId'>;

export interface BinlogAccess {
  /** Assert the exact session and capability are still active after awaiting I/O. */
  assertCurrent(): void;
  /** Recheck the tool's run permission before and after every page of a scan. */
  authorize(): Promise<void>;
}

export interface BinlogScanAccess extends BinlogAccess {
  signal: AbortSignal;
  matches(event: BinlogEvent): boolean;
  progress(value: BinlogScanProgress): void;
}

/** No event, driver error text or SQL may be returned by a readiness probe. */
export type BinlogProbeError =
  | 'disabled' | 'empty' | 'expired' | 'list-denied' | 'read-denied'
  | 'connection' | 'authentication' | 'timeout' | 'list-failed' | 'read-failed';
export type BinlogProbe = { ok: true; files: BinlogFile[] } | { ok: false; code: BinlogProbeError };

export interface BinlogReader {
  /** List files, reauthorize, and check access with a single event at byte 4. */
  probe(access: BinlogAccess): Promise<BinlogProbe>;
  list(access: BinlogAccess): Promise<BinlogFile[]>;
  read(input: BinlogPageInput, access: BinlogAccess): Promise<BinlogPage>;
  scan(input: BinlogScanInput, access: BinlogScanAccess): Promise<BinlogReport>;
}
