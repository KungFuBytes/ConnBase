import { randomUUID } from 'node:crypto';
import type { TransferTable } from '../../shared/types/transfer';
import type { ColumnMeta, QueryExecutionResponse, QueryResultSet, TableDataRequest, TableDataResponse } from '../../shared/types/database';
import { snapshotLimits as limits, type SnapshotRequest } from '../../shared/types/pluginSnapshot';
import { splitSqlStatements } from '../../shared/utils/sqlUtils';
import type { ConnectionRegistry } from '../drivers/registry';
import { simpleSelection, type QueryTable } from '../ipc/querySelection';
import { isRecord, requireValid } from '../tools/localToolPackage';

type Session = ReturnType<ConnectionRegistry['getSession']>;
// ENUM literals, expressions and vendor-specific parameters can contain private data.
export function pluginColumnType(raw:string) {
  return /^[a-zA-Z][a-zA-Z0-9_]{0,63}\b/.exec(raw)?.[0] ?? 'OTHER';
}
type Cell = string | number | boolean | null | undefined;
interface Source {
  session: Session;
  target: string;
  expires: number;
  active?: () => boolean;
  names: string[];
  editable?: QueryTable;
  live?: TransferTable;
  stamp?:string;
  schema?: Pick<ColumnMeta, 'type' | 'nullable' | 'primaryKey'>[];
  rows?: Cell[][];
  size: number;
  timer?: ReturnType<typeof setTimeout>;
}

const expired = '快照来源已失效，请刷新表格或重新查询。';
const invalid = '请选择当前结果中的有效行和列。';
const oversized = '快照超过 64 KiB，请减少选中的行列或掩码处理。';
const maxSize = 16 * 1024 * 1024;

function scalar(value: unknown): Cell {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length <= limits.bytes ? value : undefined;
  if (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
}

function allowedIndex(index: number, length: number) {
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

/** No SQL, defaults, comments, object references or credentials are copied into the preview. */
function render(source: Source, request: SnapshotRequest) {
  const { rows, columns, includeNames, kind } = request;
  requireValid(isRecord(request) && Object.keys(request).length === 6 && (kind === 'rows' || kind === 'schema')
    && typeof includeNames === 'boolean' && Array.isArray(rows) && Array.isArray(columns), invalid);
  requireValid(columns.length > 0 && columns.length <= limits.columns, '请选择 1 至 32 列。');
  for (const column of columns) {
    requireValid(isRecord(column) && Object.keys(column).length === 2 &&
      allowedIndex(column.index, source.names.length) && (column.rule === 'mask' || column.rule === 'plain'), invalid);
  }
  requireValid(new Set(columns.map(c => c.index)).size === columns.length, invalid);
  const names = columns.map(({index, rule}, i) =>
    (kind === 'schema' ? rule === 'plain' : includeNames) ? source.names[index] : 'c' + (i + 1));
  requireValid(new Set(names).size === names.length, '别名冲突，请调整选列或脱敏规则。');
  let text: string;
  if (kind === 'schema') {
    const schema = source.schema;
    requireValid(schema && !rows.length && !includeNames, '表结构快照仅接受表格列定义。');
    text = JSON.stringify({ kind, columns: columns.map(({ index }, i) => ({ name: names[i], ...schema[index] })) });
  } else {
    const data = source.rows;
    requireValid(data, '结果过大，无法保留行快照。请缩小查询范围后重试。');
    requireValid(rows.length > 0 && rows.length <= limits.rows, '请选择 1 至 200 行。');
    requireValid(new Set(rows).size === rows.length, invalid);
    let size = 0;
    const values = Array.from(rows, row => {
      requireValid(allowedIndex(row, data.length), invalid);
      return columns.map(({index, rule}) => {
        if (rule === 'mask') return '***';
        const value = data[row][index];
        requireValid(value !== undefined, '复杂值、超长值或无法精确表示的值只能掩码或排除。');
        if (typeof value === 'string') size += value.length;
        requireValid(size <= limits.bytes, oversized);
        return value;
      });
    });
    text = JSON.stringify({ kind, columns: names, rows: values });
  }
  const bytes = Buffer.byteLength(text);
  requireValid(bytes <= limits.bytes, oversized);
  return { text, bytes, target: source.target, rowCount: rows.length, columnCount: columns.length,
    plainCount: columns.filter(c => c.rule === 'plain').length, includeNames };
}

/** Only the host issues source IDs. IPC accepts row and column positions, never values, paths, SQL or a connection ID. */
export class SnapshotSources {
  private entries = new Map<string, Source>();
  private size = 0;

  constructor(private registry: Pick<ConnectionRegistry, 'getSession'>, private schemaOnly: () => boolean) {}

  private remove(id: string) {
    const source = this.entries.get(id);
    if (!source) return;
    if (source.timer) clearTimeout(source.timer);
    this.size -= source.size;
    this.entries.delete(id);
  }

  clear(connectionId?: string) {
    for (const [id, source] of this.entries) {
      if (!connectionId || source.session.config.id === connectionId) this.remove(id);
    }
  }

  private remember(session: Session, target: string, data: QueryResultSet | TableDataResponse,
    schema?: ColumnMeta[], active?: () => boolean) {
    const names = data.columns.map(c => c.name);
    if (!names.length || names.length > 4096 || new Set(names).size !== names.length ||
        names.some(name => typeof name !== 'string' || !name || name.length > 1024)) return;
    const source: Source = { session, target, active, names, expires: Date.now() + 600_000,
      size: names.reduce((n, name) => n + 128 + 2 * name.length, 0),
      schema: schema?.map(c => ({
        type: pluginColumnType(c.type),
        nullable: c.nullable === true, primaryKey: c.primaryKey === true,
      })) };
    // Keep only bounded scalar values from the returned page. Never hold a full response or rerun its query.
    if (!this.schemaOnly() && data.rows.length * names.length <= 500_000) {
      let size = source.size;
      const rows: Cell[][] = [];
      for (const row of data.rows) {
        size += 64;
        const cells = names.map(name => {
          const value = Object.hasOwn(row, name) ? scalar(row[name]) : undefined;
          size += 16 + (typeof value === 'string' ? 2 * value.length : 0);
          return value;
        });
        if (size > maxSize) break;
        rows.push(cells);
      }
      if (rows.length === data.rows.length) {
        source.rows = rows;
        source.size = size;
      }
    }
    while (this.entries.size >= 32 || this.size + source.size > maxSize) this.remove(this.entries.keys().next().value!);
    const id = randomUUID();
    this.entries.set(id, source);
    this.size += source.size;
    source.timer = setTimeout(() => this.remove(id), 600_000);
    source.timer.unref();
    return id;
  }

  grid(req: TableDataRequest, data: TableDataResponse): TableDataResponse {
    const session = this.registry.getSession(req.connectionId);
    const target = [session.config.name, session.config.env, req.database, req.schema, req.table, '第 ' + req.page + ' 页']
      .filter(Boolean).join(' / ');
    const id=this.remember(session,target,data,data.columns);
    // Only a full table tab can establish a live scope. Never widen a filtered
    // tab, or derive a target from arbitrary SQL result metadata.
    if (id && !req.whereClause?.trim()) {
      const {connectionId,database,schema,table}=req;
      this.entries.get(id)!.live={connectionId,database,schema,table};
    }
    return { ...data, snapshotSource:id };
  }

  liveTable(id:string,columns:number[]) {
    const entry=this.entries.get(id);
    requireValid(entry?.live && entry.schema && entry.live.connectionId===entry.session.config.id,
      '请从未筛选的表格发起实时查询，刷新后重试。');
    const {session,names,live}=entry;
    const {config,adapter}=session;
    const engine=config.type;
    requireValid((engine==='mysql' || engine==='postgresql' || engine==='sqlite') && adapter.kind==='sql' &&
      adapter.capabilities?.['sql.schema-session'] && adapter.capabilities?.['sql.stream-rows'],
      '当前连接器无法核对表结构或流式读取。');
    requireValid(Array.isArray(columns) && columns.length>0 && columns.length<=limits.columns &&
      Object.keys(columns).length===columns.length && Array.from(columns).every((index,i)=>
        allowedIndex(index,names.length) && (!i || index>columns[i-1])),invalid);
    const table={...live,schema:engine==='postgresql'?live.schema??'public':live.schema};
    const selected=columns.map(i=>names[i]);
    requireValid([table.database,table.table,...(table.schema?[table.schema]:[]),...selected].every(name=>
      typeof name==='string' && !!name.trim() && name.length<=255 &&
      !/[;\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ufffd]|--|\/\*/.test(name)),invalid);
    const label=()=>[config.name,config.env,table.database,table.schema,table.table].filter(Boolean).join(' / ');
    const target=label();
    const check=()=>{
      requireValid(!this.schemaOnly(),'结构保护已开启，不能授权工具读取表数据。');
      requireValid(this.entries.get(id)===entry && entry.expires>Date.now() &&
        this.registry.getSession(table.connectionId)===session && session.adapter===adapter &&
        session.config===config && config.type===engine && label()===target,expired);
    };
    check();
    return {engine,adapter,table,target,names,selected,check} as const;
  }

  query(session: Session, database: string | undefined, response: QueryExecutionResponse, active?: () => boolean,
    proof?: {sql:string;stamp:string;boundCount?:number}) {
    requireValid(this.registry.getSession(session.config.id) === session, expired);
    // Plain queries echo one split statement. Bound queries echo the exact prepared SQL.
    const statements = proof && (proof.boundCount === undefined ? splitSqlStatements(proof.sql) : [proof.sql]);
    return { ...response, results: response.results.map((result, i) => {
      const target = [session.config.name, session.config.env, database || '默认库', '查询结果 ' + (i + 1)].join(' / ');
      const id = result.cancelled || result.error || !result.rows.length
        ? undefined : this.remember(session, target, result, undefined, active);
      if (id && proof && !active && !response.hasError && response.results.length===1 && !session.config.readOnly &&
          statements?.length===1 && result.sql===statements[0]) {
        const source=this.entries.get(id)!;
        source.editable=simpleSelection(proof.sql,session.config.type,database,source.names,proof.boundCount);
        source.stamp=proof.stamp;
      }
      return { ...result, snapshotSource:id };
    }) };
  }

  /** Host-only access. The plugin snapshot API cannot request or supply an edit target. */
  editSource(id:string) {
    const source=this.entries.get(id);
    requireValid(source && !source.active && source.expires>Date.now() &&
      this.registry.getSession(source.session.config.id)===source.session,expired);
    requireValid(!this.schemaOnly(),'结构保护已开启，请在表格中修改。');
    requireValid(!source.session.config.readOnly,'当前连接为只读。');
    requireValid(source.rows,'查询结果过大，请缩小查询范围后重试。');
    requireValid(source.editable,'仅可编辑直接选取原始列的单表查询。可使用表别名，请包含完整主键，去掉列别名、函数和联表，PostgreSQL 请写明 Schema。');
    return {session:source.session,table:source.editable,names:source.names,rows:source.rows,stamp:source.stamp};
  }

  prepare(request: SnapshotRequest) {
    requireValid(isRecord(request) && typeof request.source === 'string', invalid);
    const { source: id, kind } = request;
    const check = () => {
      const current = this.entries.get(id);
      requireValid(current && current.expires > Date.now() && current.active?.() !== false &&
        this.registry.getSession(current.session.config.id) === current.session, expired);
      requireValid(kind === 'schema' || !this.schemaOnly(), '已开启结构保护，仅可传递表结构。');
      return current;
    };
    return { check, preview: render(check(), request) };
  }
}
