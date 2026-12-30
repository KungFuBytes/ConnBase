export interface SqlActivityRequest {
  connectionId: string;
  database: string;
  requestId: string;
  /** Start a new series with null. Continue only with the first sample's token. */
  sessionToken: string | null;
}

export type ActivityKind = 'queries' | 'transactions' | 'locks';

export interface ActivityRow {
  session: number;
  seconds: number | null;
  operation: string;
  state: string;
  blocker?: number;
}

export interface ActivitySample {
  sampledAt: number;
  rows: ActivityRow[];
  truncated: boolean;
  error?: string;
}

export interface SqlActivitySnapshot extends Record<ActivityKind, ActivitySample> {
  engine: 'mysql' | 'postgresql';
  database: string;
  sessionToken: string;
  notice?: string;
}

export const activityPointLimit = 1440;
export const activityScopeLimit = 8;
export interface ActivityPoint extends Record<ActivityKind, number | null> {
  at: number;
  truncated: ActivityKind[];
  maxWait: number | null;
  lowerBound: boolean;
  limited: boolean;
}
export interface ActivityArchiveState {
  enabled: boolean;
  count: number;
  stale: boolean;
  version: string | null;
}
export interface ActivityArchiveView extends ActivityArchiveState {
  points: ActivityPoint[];
}
export interface ActivityReading extends SqlActivitySnapshot {
  archive: ActivityArchiveState | null;
}
export interface ActivityArchiveRequest {
  connectionId: string;
  database: string;
  sessionToken: string;
  action: 'list' | 'enable' | 'disable' | 'clear';
  version: string | null;
}
