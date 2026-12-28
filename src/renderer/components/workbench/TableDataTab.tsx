import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Download,
  Filter,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react';
import type { ColumnMeta, RowMutation, TableDataResponse } from '../../../shared/types/database';
import type { WorkspaceTab } from '../../../shared/types/workspace';
import { formatCellValue, formatDuration, formatError } from '../../../shared/utils/formatters';
import { buildMutationSql, isSqlDb, type SqlDialect } from '../../../shared/utils/sqlUtils';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { ExportModal } from '../modals/ExportModal';
import { ImportModal } from '../modals/ImportModal';
import { SqlPreviewModal } from '../modals/SqlPreviewModal';

interface TableDataTabProps {
  tab: WorkspaceTab;
}

export const TableDataTab: React.FC<TableDataTabProps> = ({ tab }) => {
  const settings = useAppStore((s) => s.settings);
  const openTab = useAppStore((s) => s.openTab);
  const updateTab = useAppStore((s) => s.updateTab);
  const refreshSchema = useAppStore((s) => s.refreshSchema);
  const pushToast = useAppStore((s) => s.pushToast);

  const dialect: SqlDialect = isSqlDb(tab.dbType) ? tab.dbType : 'sqlite';
  const database = tab.database || '';
  const table = tab.table || '';

  const [data, setData] = useState<TableDataResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(settings.defaultPageSize || 100);
  const [sortCol, setSortCol] = useState<string | undefined>(undefined);
  const [sortDir, setSortDir] = useState<'ASC' | 'DESC'>('ASC');
  const [whereInput, setWhereInput] = useState('');
  const [appliedWhere, setAppliedWhere] = useState('');

  // Staging state for inline edits, inserts, deletes
  const [editedCells, setEditedCells] = useState<Record<number, Record<string, unknown>>>({});
  const [newRows, setNewRows] = useState<Record<string, unknown>[]>([]);
  const [deletedRowIdxs, setDeletedRowIdxs] = useState<Set<number>>(new Set());
  const [selectedRowIdxs, setSelectedRowIdxs] = useState<Set<number>>(new Set());

  // Inline active cell editor
  const [editingCell, setEditingCell] = useState<{
    isNew: boolean;
    rowIdx: number;
    colName: string;
    draft: string;
  } | null>(null);

  const [previewOpen, setPreviewOpen] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getApi().sql.getTableData({
        connectionId: tab.connectionId,
        database,
        schema: tab.schema,
        table,
        page,
        pageSize,
        sortColumn: sortCol,
        sortDirection: sortDir,
        whereClause: appliedWhere || undefined,
      });
      setData(res);
      setEditedCells({});
      setNewRows([]);
      setDeletedRowIdxs(new Set());
      setSelectedRowIdxs(new Set());
      setEditingCell(null);
    } catch (err) {
      pushToast({ level: 'error', title: `加载表 ${table} 失败`, detail: formatError(err) });
    } finally {
      setLoading(false);
    }
  }, [tab.connectionId, database, tab.schema, table, page, pageSize, sortCol, sortDir, appliedWhere]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const pkColumns = useMemo(() => {
    if (!data) return [];
    const pks = data.columns.filter((c) => c.primaryKey).map((c) => c.name);
    return pks.length > 0 ? pks : data.columns.map((c) => c.name);
  }, [data]);

  const stagedMutations = useMemo<RowMutation[]>(() => {
    if (!data) return [];
    const muts: RowMutation[] = [];

    for (const rowIdx of deletedRowIdxs) {
      const row = data.rows[rowIdx];
      if (!row) continue;
      const pkObj: Record<string, unknown> = {};
      for (const pk of pkColumns) pkObj[pk] = row[pk];
      muts.push({ type: 'delete', primaryKeys: pkObj });
    }

    for (const [idxStr, changes] of Object.entries(editedCells)) {
      const rowIdx = Number(idxStr);
      if (deletedRowIdxs.has(rowIdx)) continue;
      if (Object.keys(changes).length === 0) continue;
      const row = data.rows[rowIdx];
      if (!row) continue;
      const pkObj: Record<string, unknown> = {};
      for (const pk of pkColumns) pkObj[pk] = row[pk];
      muts.push({ type: 'update', primaryKeys: pkObj, changes });
    }

    for (const nr of newRows) {
      muts.push({ type: 'insert', values: nr });
    }

    return muts;
  }, [data, deletedRowIdxs, editedCells, newRows, pkColumns]);

  const stagedSqlPreview = useMemo(() => {
    return stagedMutations.map((m) =>
      buildMutationSql(m, table, dialect, database, tab.schema)
    );
  }, [stagedMutations, table, dialect, database, tab.schema]);

  const hasPending = stagedMutations.length > 0;

  useEffect(() => {
    updateTab(tab.id, { dirty: hasPending });
  }, [hasPending, tab.id]);

  const handleSort = (colName: string) => {
    if (sortCol !== colName) {
      setSortCol(colName);
      setSortDir('ASC');
    } else if (sortDir === 'ASC') {
      setSortDir('DESC');
    } else {
      setSortCol(undefined);
    }
    setPage(1);
  };

  const handleAddRow = () => {
    if (!data) return;
    const blank: Record<string, unknown> = {};
    for (const c of data.columns) {
      if (!c.autoIncrement) {
        blank[c.name] = c.nullable ? null : '';
      }
    }
    setNewRows((prev) => [...prev, blank]);
  };

  const handleMarkDeleteSelected = () => {
    if (selectedRowIdxs.size === 0) return;
    setDeletedRowIdxs((prev) => {
      const next = new Set(prev);
      for (const idx of selectedRowIdxs) {
        if (next.has(idx)) next.delete(idx);
        else next.add(idx);
      }
      return next;
    });
    setSelectedRowIdxs(new Set());
  };

  const parseDraftValue = (raw: string, col?: ColumnMeta): unknown => {
    if (raw === '' || raw.toUpperCase() === 'NULL') {
      if (raw.toUpperCase() === 'NULL' && col?.nullable) return null;
      if (raw === '' && col?.nullable) return null;
    }
    if (col && /INT|REAL|FLOAT|DOUBLE|NUMERIC|DECIMAL/i.test(col.type) && raw.trim() !== '') {
      const n = Number(raw);
      if (Number.isFinite(n)) return n;
    }
    return raw;
  };

  const commitInlineEdit = () => {
    if (!editingCell || !data) return;
    const colMeta = data.columns.find((c) => c.name === editingCell.colName);
    const parsed = parseDraftValue(editingCell.draft, colMeta);

    if (editingCell.isNew) {
      setNewRows((prev) =>
        prev.map((row, idx) =>
          idx === editingCell.rowIdx ? { ...row, [editingCell.colName]: parsed } : row
        )
      );
    } else {
      const origVal = data.rows[editingCell.rowIdx]?.[editingCell.colName];
      setEditedCells((prev) => {
        const rowEdits = { ...(prev[editingCell.rowIdx] || {}) };
        if (parsed === origVal) {
          delete rowEdits[editingCell.colName];
        } else {
          rowEdits[editingCell.colName] = parsed;
        }
        return { ...prev, [editingCell.rowIdx]: rowEdits };
      });
    }
    setEditingCell(null);
  };

  const handleCommitChanges = async () => {
    if (stagedMutations.length === 0) return;
    setCommitting(true);
    try {
      const res = await getApi().sql.applyMutations({
        connectionId: tab.connectionId,
        database,
        schema: tab.schema,
        table,
        mutations: stagedMutations,
      });
      if (res.success) {
        pushToast({
          level: 'success',
          title: `已提交 ${stagedMutations.length} 项变更`,
          detail: `影响 ${res.affectedRows} 行`,
        });
        setPreviewOpen(false);
        await loadData();
        refreshSchema(tab.connectionId);
      } else {
        pushToast({ level: 'error', title: '提交变更失败（已回滚）', detail: res.error });
      }
    } finally {
      setCommitting(false);
    }
  };

  const handleDiscard = () => {
    setEditedCells({});
    setNewRows([]);
    setDeletedRowIdxs(new Set());
    setEditingCell(null);
  };

  const totalPages = data ? Math.max(1, Math.ceil(data.totalRows / pageSize)) : 1;

  return (
    <div className="h-full flex flex-col bg-[var(--cb-canvas)]">
      {/* Toolbar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-[var(--cb-border)] bg-[var(--cb-panel)]">
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            onClick={loadData}
            disabled={loading}
            className="p-1.5 rounded-md border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)] hover:text-[var(--cb-text)]"
            title="刷新数据"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-[var(--cb-accent)]' : ''}`} />
          </button>

          {/* WHERE Filter Bar */}
          <div className="flex items-center rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus-within:border-brand-500 overflow-hidden">
            <span className="px-2 text-[11px] font-mono-code text-[var(--cb-accent)] select-none flex items-center gap-1 border-r border-[var(--cb-border)]">
              <Filter className="w-3 h-3" />
              WHERE
            </span>
            <input
              value={whereInput}
              onChange={(e) => setWhereInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setPage(1);
                  setAppliedWhere(whereInput);
                }
              }}
              placeholder="例如: status = 'completed' AND total_amount > 1000"
              className="w-64 px-2.5 py-1 text-xs font-mono-code bg-transparent outline-none text-[var(--cb-text)] placeholder:text-[var(--cb-muted)]"
            />
            <button
              onClick={() => {
                setPage(1);
                setAppliedWhere(whereInput);
              }}
              className="px-2.5 py-1 text-[11px] font-medium bg-[var(--cb-surface)] hover:bg-[var(--cb-primary)] hover:text-white text-[var(--cb-secondary)] border-l border-[var(--cb-border)] transition-colors"
            >
              筛选
            </button>
          </div>

          <button
            onClick={handleAddRow}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium border border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20"
          >
            <Plus className="w-3.5 h-3.5" />
            新增行
          </button>

          <button
            onClick={handleMarkDeleteSelected}
            disabled={selectedRowIdxs.size === 0}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium border border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 disabled:opacity-40"
          >
            <Trash2 className="w-3.5 h-3.5" />
            标记删除 ({selectedRowIdxs.size})
          </button>

          {hasPending && (
            <>
              <button
                onClick={() => setPreviewOpen(true)}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium border border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300 hover:bg-sky-500/25"
              >
                <Code2 className="w-3.5 h-3.5" />
                预览 SQL ({stagedMutations.length})
              </button>
              <button
                onClick={handleCommitChanges}
                disabled={committing}
                className="flex items-center gap-1 px-3 py-1 rounded-md text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white"
              >
                <Check className="w-3.5 h-3.5" />
                提交变更
              </button>
              <button
                onClick={handleDiscard}
                className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
                title="放弃所有未提交的更改"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={() =>
              openTab(
                {
                  kind: 'sql-designer',
                  title: `设计 · ${table}`,
                  connectionId: tab.connectionId,
                  dbType: tab.dbType,
                  database,
                  schema: tab.schema,
                  table,
                },
                true
              )
            }
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-amber-300 hover:bg-[var(--cb-hover)]"
          >
            <Wrench className="w-3.5 h-3.5" />
            表结构 / DDL
          </button>
          <button
            onClick={() => setImportOpen(true)}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-emerald-300 hover:bg-[var(--cb-hover)]"
          >
            <Upload className="w-3.5 h-3.5" />
            导入
          </button>
          <button
            onClick={() => setExportOpen(true)}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-sky-300 hover:bg-[var(--cb-hover)]"
          >
            <Download className="w-3.5 h-3.5" />
            导出
          </button>
        </div>
      </div>

      {/* Data Grid */}
      <div className="flex-1 min-h-0 overflow-auto relative">
        {loading && !data ? (
          <div className="h-full flex items-center justify-center gap-2 text-xs text-[var(--cb-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-[var(--cb-accent)]" />
            读取表数据中...
          </div>
        ) : data ? (
          <table className="w-full border-collapse text-xs font-mono-code">
            <thead className="sticky top-0 z-10 bg-[var(--cb-surface)]">
              <tr>
                <th className="w-9 px-2 py-2 border-b border-r border-[var(--cb-border)] text-center">
                  <input
                    type="checkbox"
                    checked={
                      data.rows.length > 0 && selectedRowIdxs.size === data.rows.length
                    }
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelectedRowIdxs(new Set(data.rows.map((_, i) => i)));
                      } else {
                        setSelectedRowIdxs(new Set());
                      }
                    }}
                    className="accent-brand-500"
                  />
                </th>
                <th className="w-10 px-2 py-2 text-right text-[10px] font-medium text-[var(--cb-muted)] border-b border-r border-[var(--cb-border)]">
                  #
                </th>
                {data.columns.map((col) => (
                  <th
                    key={col.name}
                    onClick={() => handleSort(col.name)}
                    className="px-3 py-1.5 text-left border-b border-r border-[var(--cb-border)] cursor-pointer hover:bg-[var(--cb-hover)] select-none whitespace-nowrap"
                  >
                    <div className="flex items-center gap-1.5">
                      {col.primaryKey && <KeyRound className="w-3 h-3 text-amber-400 shrink-0" />}
                      <span className="font-semibold text-[var(--cb-text)]">{col.name}</span>
                      <span className="text-[10px] font-normal text-[var(--cb-muted)]">
                        {col.type}
                      </span>
                      {sortCol === col.name &&
                        (sortDir === 'ASC' ? (
                          <ArrowUp className="w-3 h-3 text-[var(--cb-accent)] ml-auto" />
                        ) : (
                          <ArrowDown className="w-3 h-3 text-[var(--cb-accent)] ml-auto" />
                        ))}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>

            <tbody>
              {/* Newly Added Uncommitted Rows */}
              {newRows.map((nr, nrIdx) => (
                <tr key={`new-${nrIdx}`} className="bg-emerald-500/12">
                  <td className="px-2 py-1 border-b border-r border-[var(--cb-border)] text-center">
                    <button
                      onClick={() => setNewRows((p) => p.filter((_, i) => i !== nrIdx))}
                      title="移除新增行"
                      className="text-rose-400 hover:text-rose-300"
                    >
                      <Trash2 className="w-3 h-3 mx-auto" />
                    </button>
                  </td>
                  <td className="px-2 py-1 text-right text-[10px] text-emerald-400 font-semibold border-b border-r border-[var(--cb-border)]">
                    NEW
                  </td>
                  {data.columns.map((col) => {
                    const isEditing =
                      editingCell?.isNew &&
                      editingCell.rowIdx === nrIdx &&
                      editingCell.colName === col.name;
                    const cell = formatCellValue(nr[col.name]);
                    return (
                      <td
                        key={col.name}
                        onDoubleClick={() =>
                          setEditingCell({
                            isNew: true,
                            rowIdx: nrIdx,
                            colName: col.name,
                            draft: cell.isNull ? '' : cell.text,
                          })
                        }
                        className="px-3 py-1 border-b border-r border-[var(--cb-border)] max-w-[300px] truncate cursor-text"
                      >
                        {isEditing ? (
                          <input
                            autoFocus
                            value={editingCell.draft}
                            onChange={(e) =>
                              setEditingCell({ ...editingCell, draft: e.target.value })
                            }
                            onBlur={commitInlineEdit}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitInlineEdit();
                              if (e.key === 'Escape') setEditingCell(null);
                            }}
                            className="w-full px-1.5 py-0.5 rounded bg-[var(--cb-input)] border border-brand-500 text-xs outline-none"
                          />
                        ) : col.autoIncrement && nr[col.name] === undefined ? (
                          <span className="text-[10px] italic text-emerald-400/80">(AUTO)</span>
                        ) : cell.isNull ? (
                          <span className="text-[10px] italic text-[var(--cb-muted)]">NULL</span>
                        ) : (
                          cell.text
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}

              {/* Existing Rows */}
              {data.rows.map((row, rIdx) => {
                const isDeleted = deletedRowIdxs.has(rIdx);
                const rowEdits = editedCells[rIdx] || {};
                const isSelected = selectedRowIdxs.has(rIdx);

                return (
                  <tr
                    key={rIdx}
                    className={`transition-colors ${
                      isDeleted
                        ? 'bg-rose-500/15 line-through opacity-65'
                        : isSelected
                          ? 'bg-[var(--cb-active)]'
                          : 'hover:bg-[var(--cb-hover)]/70 even:bg-[var(--cb-stripe)]'
                    }`}
                  >
                    <td className="px-2 py-1 border-b border-r border-[var(--cb-border)] text-center">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={(e) => {
                          setSelectedRowIdxs((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(rIdx);
                            else next.delete(rIdx);
                            return next;
                          });
                        }}
                        className="accent-brand-500"
                      />
                    </td>
                    <td className="px-2 py-1 text-right text-[10px] text-[var(--cb-muted)] border-b border-r border-[var(--cb-border)] select-none">
                      {(page - 1) * pageSize + rIdx + 1}
                    </td>

                    {data.columns.map((col) => {
                      const isEdited = Object.prototype.hasOwnProperty.call(rowEdits, col.name);
                      const val = isEdited ? rowEdits[col.name] : row[col.name];
                      const cell = formatCellValue(val);
                      const isEditing =
                        editingCell &&
                        !editingCell.isNew &&
                        editingCell.rowIdx === rIdx &&
                        editingCell.colName === col.name;

                      return (
                        <td
                          key={col.name}
                          onDoubleClick={() => {
                            if (isDeleted) return;
                            setEditingCell({
                              isNew: false,
                              rowIdx: rIdx,
                              colName: col.name,
                              draft: cell.isNull ? '' : cell.text,
                            });
                          }}
                          title="双击行内编辑"
                          className={`px-3 py-1 border-b border-r border-[var(--cb-border)] max-w-[320px] truncate whitespace-nowrap cursor-text ${
                            isEdited ? 'bg-amber-500/20 text-amber-200' : ''
                          }`}
                        >
                          {isEditing ? (
                            <input
                              autoFocus
                              value={editingCell.draft}
                              onChange={(e) =>
                                setEditingCell({ ...editingCell, draft: e.target.value })
                              }
                              onBlur={commitInlineEdit}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') commitInlineEdit();
                                if (e.key === 'Escape') setEditingCell(null);
                              }}
                              className="w-full px-1.5 py-0.5 rounded bg-[var(--cb-input)] border border-brand-500 text-xs outline-none text-[var(--cb-text)]"
                            />
                          ) : cell.isNull ? (
                            <span className="text-[10px] italic px-1 py-0.2 rounded bg-slate-500/15 text-[var(--cb-muted)]">
                              NULL
                            </span>
                          ) : (
                            <span className={cell.isJson ? 'text-cyan-300' : ''}>{cell.text}</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}

              {data.rows.length === 0 && newRows.length === 0 && (
                <tr>
                  <td
                    colSpan={data.columns.length + 2}
                    className="py-12 text-center text-xs text-[var(--cb-muted)]"
                  >
                    暂无数据记录
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        ) : null}
      </div>

      {/* Pagination Footer */}
      <div className="h-9 shrink-0 flex items-center justify-between px-3 border-t border-[var(--cb-border)] bg-[var(--cb-panel)] text-[11px] text-[var(--cb-secondary)]">
        <div className="flex items-center gap-3">
          <span>共 {data?.totalRows ?? 0} 行</span>
          {data && <span className="text-[var(--cb-muted)]">耗时 {formatDuration(data.durationMs)}</span>}
          <span className="text-[var(--cb-muted)] hidden md:inline">提示：双击单元格即可行内编辑</span>
        </div>

        <div className="flex items-center gap-2">
          <select
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPage(1);
            }}
            className="px-2 py-0.5 rounded bg-[var(--cb-input)] border border-[var(--cb-border)] text-[11px] outline-none"
          >
            {[50, 100, 200, 500].map((n) => (
              <option key={n} value={n}>
                {n} 行/页
              </option>
            ))}
          </select>

          <button
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="p-1 rounded hover:bg-[var(--cb-hover)] disabled:opacity-35"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span>
            {page} / {totalPages}
          </span>
          <button
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="p-1 rounded hover:bg-[var(--cb-hover)] disabled:opacity-35"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      <SqlPreviewModal
        open={previewOpen}
        title={`待提交变更 · ${table}`}
        statements={stagedSqlPreview}
        onClose={() => setPreviewOpen(false)}
        onConfirm={handleCommitChanges}
        confirmLabel="事务提交执行"
        executing={committing}
      />

      <ExportModal
        open={exportOpen}
        connectionId={tab.connectionId}
        dbType={tab.dbType}
        database={database}
        schema={tab.schema}
        tableOrCollection={table}
        currentRows={data?.rows}
        onClose={() => setExportOpen(false)}
      />

      <ImportModal
        open={importOpen}
        connectionId={tab.connectionId}
        dbType={tab.dbType}
        database={database}
        schema={tab.schema}
        tableOrCollection={table}
        onImported={loadData}
        onClose={() => setImportOpen(false)}
      />
    </div>
  );
};
