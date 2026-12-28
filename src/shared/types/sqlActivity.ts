export interface SqlActivityRequest {
  connectionId: string;
  database: string;
  requestId: string;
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
  notice?: string;
}
