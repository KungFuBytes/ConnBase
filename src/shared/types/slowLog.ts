export type SlowLogFormat = 'mysql' | 'postgresql';
export interface SlowLogRequest { requestId: string; format: SlowLogFormat }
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
  lockMs?: number;
  sent?: number;
  examined?: number;
}
export type SlowLogIssue = 'encoding' | 'large' | 'metrics' | 'statement' | 'timing' | 'json';
export interface SlowLogReport {
  format: SlowLogFormat;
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
