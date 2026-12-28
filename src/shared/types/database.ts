export interface ColumnMeta {
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
  autoIncrement?: boolean;
  comment?: string;
}

export interface IndexMeta {
  name: string;
  columns: string[];
  unique: boolean;
  primary?: boolean;
  type?: string;
}

export interface ForeignKeyMeta {
  name: string;
  column: string;
  referencedTable: string;
  referencedColumn: string;
  onDelete?: string;
  onUpdate?: string;
}

export interface TableMeta {
  name: string;
  type: 'table' | 'view';
  schema?: string;
  rowCount?: number;
  comment?: string;
}

export interface TableStructure {
  database: string;
  schema?: string;
  table: string;
  columns: ColumnMeta[];
  indexes: IndexMeta[];
  foreignKeys: ForeignKeyMeta[];
  ddl: string;
}

export interface SchemaNode {
  name: string;
  tables: TableMeta[];
  views: TableMeta[];
}

export interface DatabaseTree {
  databases: Array<{
    name: string;
    schemas?: SchemaNode[];
    tables?: TableMeta[];
    views?: TableMeta[];
  }>;
}

export interface QueryColumn {
  name: string;
  type?: string;
}

export interface QueryResultSet {
  cancelled?: boolean;
  sql: string;
  columns: QueryColumn[];
  rows: Record<string, unknown>[];
  rowCount: number;
  affectedRows?: number;
  durationMs: number;
  message?: string;
  error?: string;
}

export interface QueryExecutionResponse {
  results: QueryResultSet[];
  totalDurationMs: number;
  hasError: boolean;
}

export interface TableDataRequest {
  connectionId: string;
  database: string;
  schema?: string;
  table: string;
  page: number;
  pageSize: number;
  sortColumn?: string;
  sortDirection?: 'ASC' | 'DESC';
  whereClause?: string;
}

export interface TableDataResponse {
  columns: ColumnMeta[];
  rows: Record<string, unknown>[];
  totalRows: number;
  page: number;
  pageSize: number;
  durationMs: number;
  executedSql: string;
}

export type RowMutation =
  | {
      type: 'insert';
      values: Record<string, unknown>;
    }
  | {
      type: 'update';
      primaryKeys: Record<string, unknown>;
      changes: Record<string, unknown>;
    }
  | {
      type: 'delete';
      primaryKeys: Record<string, unknown>;
    };

export interface ApplyMutationsRequest {
  connectionId: string;
  database: string;
  schema?: string;
  table: string;
  mutations: RowMutation[];
}

export interface ApplyMutationsResult {
  success: boolean;
  executedStatements: string[];
  affectedRows: number;
  error?: string;
}

export interface ColumnDraft {
  originalName?: string;
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
  autoIncrement?: boolean;
  comment?: string;
  status?: 'existing' | 'added' | 'modified' | 'deleted';
}

export interface IndexDraft {
  name: string;
  columns: string[];
  unique: boolean;
  status: 'existing' | 'added' | 'deleted';
}

export interface DDLChangeRequest {
  connectionId: string;
  database: string;
  schema?: string;
  table: string;
  isNewTable?: boolean;
  columns: ColumnDraft[];
  indexes?: IndexDraft[];
}

export interface ErTableNode {
  table: string;
  schema?: string;
  columns: ColumnMeta[];
}

export interface ErEdge {
  id: string;
  name: string;
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
}

export interface ErDiagramData {
  database: string;
  schema?: string;
  tables: ErTableNode[];
  edges: ErEdge[];
}
