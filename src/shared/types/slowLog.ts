export type SlowLogFormat = 'mysql' | 'postgresql';
/** Milliseconds since the Unix epoch. The end is exclusive. */
export interface SlowLogWindow { from: number; to: number }
export interface SlowLogRequest { requestId: string; format: SlowLogFormat; window: SlowLogWindow | null }
export interface SlowLogProgress { requestId: string; read: number; size: number }
export interface SlowLogGroup {
  fingerprint: string;
  operation: string;
  pattern: string;
  count: number;
  totalMs: number;
  maxMs: number;
  firstLine: number;
  slowestLine: number;
  firstAt: number | null;
  slowestAt: number | null;
  lockMs?: number;
  sent?: number;
  examined?: number;
}
export type SlowLogIssue = 'encoding' | 'large' | 'metrics' | 'statement' | 'timing' | 'json';
export interface SlowLogReport {
  format: SlowLogFormat;
  window: SlowLogWindow | null;
  outsideWindow: number;
  unknownTime: number;
  size: number;
  lines: number;
  count: number;
  totalMs: number;
  ignoredLines: number;
  timingOnlyMs: number;
  issues: Record<SlowLogIssue, number>;
  examples: { line: number; issue: SlowLogIssue }[];
  groups: SlowLogGroup[];
}
export interface SlowLogApi {
  slowLog(request: SlowLogRequest): Promise<SlowLogReport | null>;
  onSlowLogProgress(listener: (value: SlowLogProgress) => void): () => void;
}
