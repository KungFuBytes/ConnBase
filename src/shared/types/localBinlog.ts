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
  rows: LocalBinlogRow[];
}
