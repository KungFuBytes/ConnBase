/** Desktop-only view. Never included in the plugin SDK, agent evidence or history. */
export interface RowColumn {
  type: string;
  name?: string;
  primary?: boolean;
}

// undefined = not logged, null = SQL NULL, strings = display literals (text includes quotes).
export type RowImage = (string | null | undefined)[];
export interface LocalBinlogRow {
  database: string;
  table: string;
  columns: RowColumn[];
  operation: 'INSERT' | 'UPDATE' | 'DELETE';
  position: number;
  endPosition: number;
  timestamp: number;
  serverId: number;
  ordinal: number;
  /** Index into transactions, independent of the returned row window. */
  transaction: number;
  xid?: string;
  before?: RowImage;
  after?: RowImage;
}

export interface LocalBinlogPreview {
  file: string;
  size: number;
  version: string;
  events: number;
  rowEvents: number;
  missing: number;
  otherQueries: number;
  totalRows: number;
  firstRow: number;
  transactions: LocalTransaction[];
  rows: LocalBinlogRow[];
}

export interface LocalTransaction {
  start: number;
  end: number;
  firstRow: number;
  rows: number;
  rowEvents: number;
  missing: number;
  counts: Record<LocalBinlogRow['operation'], number>;
  xid: string;
}

export type LocalBinlogView = LocalBinlogPreview & { token: string };
