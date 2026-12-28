import { Button } from '../../design-system';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  Bot,
  CheckCircle2,
  Copy,
  Download,
  Gauge,
  Loader2,
  Minimize2,
  Play,
  AlignLeft,
} from 'lucide-react';
import type { QueryExecutionResponse } from '../../../shared/types/database';
import type { WorkspaceTab } from '../../../shared/types/workspace';
import { formatCellValue, formatDuration, formatError } from '../../../shared/utils/formatters';
import { buildExplainStatement, formatSqlPro, minifySql } from '../../../shared/utils/sqlFormatter';
import { isDestructiveSql, isSqlDb, type SqlDialect } from '../../../shared/utils/sqlUtils';
import { getApi } from '../../services/api';
import { structureCacheKey, useAppStore } from '../../store/useAppStore';
import { CodeEditor, type CodeEditorHandle } from '../common/CodeEditor';
import { ExportModal } from '../modals/ExportModal';
import { SaveSnippetModal } from '../modals/SaveSnippetModal';

interface SqlQueryTabProps {
  tab: WorkspaceTab;
}

export const SqlQueryTab: React.FC<SqlQueryTabProps> = ({ tab }) => {
  const connections = useAppStore((s) => s.connections);
  const sqlTree = useAppStore((s) => s.sqlTrees[tab.connectionId]);
  const tableStructures = useAppStore((s) => s.tableStructures);
  const settings = useAppStore((s) => s.settings);
  const recordHistory = useAppStore((s) => s.recordHistory);
  const refreshSchema = useAppStore((s) => s.refreshSchema);
  const openAgentWithPrompt = useAppStore((s) => s.openAgentWithPrompt);
  const pushToast = useAppStore((s) => s.pushToast);

  const conn = connections.find((c) => c.id === tab.connectionId);
  const dialect: SqlDialect = isSqlDb(tab.dbType) ? tab.dbType : 'sqlite';

  const editorRef = useRef<CodeEditorHandle | null>(null);
  const [sqlText, setSqlText] = useState(tab.initialSql ?? '');
  const [database, setDatabase] = useState(tab.database || sqlTree?.databases[0]?.name || '');
  const [running, setRunning] = useState(false);
  const queryId=useRef<string | undefined>(undefined);
  const supportsCancel=tab.dbType==='mysql' || tab.dbType==='oceanbase';
  const cancelQuery=()=>{
    if(queryId.current)void getApi().sql.cancelQuery(queryId.current).catch(()=>{});
  };
  useEffect(()=>()=>{cancelQuery();},[]);
  const [response, setResponse] = useState<QueryExecutionResponse | null>(null);
  const [activeResultIdx, setActiveResultIdx] = useState(0);
  const [editorHeightPct, setEditorHeightPct] = useState(44);
  const [saveSnippetOpen, setSaveSnippetOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);

  const splitContainerRef = useRef<HTMLDivElement | null>(null);

  // Build CodeMirror SQL schema completion map from known tables & cached columns
  const completionSchema = useMemo(() => {
    const map: Record<string, string[]> = {};
    if (!sqlTree) return map;
    for (const db of sqlTree.databases) {
      const allTables = [
        ...(db.tables || []),
        ...(db.views || []),
        ...(db.schemas || []).flatMap((s) => [...s.tables, ...s.views]),
      ];
      for (const tbl of allTables) {
        const st = tableStructures[structureCacheKey(tab.connectionId, db.name, tbl.name, tbl.schema)];
        map[tbl.name] = st ? st.columns.map((c) => c.name) : [];
      }
    }
    return map;
  }, [sqlTree, tableStructures, tab.connectionId]);

  const runSql = async (targetSql?: string) => {
    const toRun = (targetSql ?? editorRef.current?.getSelectedOrAllText() ?? sqlText).trim();
    if (!toRun || queryId.current) return;

    if (
      settings.confirmBeforeDestructive &&
      conn?.env === 'prod' &&
      isDestructiveSql(toRun) &&
      !confirm('检测到生产环境 (PROD) 包含高危语句 (DROP/DELETE/TRUNCATE/ALTER)，确认执行？')
    ) {
      return;
    }

    queryId.current=crypto.randomUUID();
    setRunning(true);
    try {
      const res = await getApi().sql.executeQuery(tab.connectionId, toRun, database || undefined, supportsCancel?queryId.current:undefined);
      setResponse(res);
      const firstTableIdx = res.results.findIndex((r) => r.columns.length > 0);
      const stopped=res.results.findIndex(r=>r.cancelled);
      setActiveResultIdx(stopped>=0 ? stopped : Math.max(0,firstTableIdx));

      const firstErr = res.results.find((r) => r.error)?.error;
      await recordHistory({
        connectionId: tab.connectionId,
        connectionName: conn?.name || tab.connectionId,
        dbType: tab.dbType,
        database,
        statement: toRun,
        durationMs: res.totalDurationMs,
        status: stopped>=0 ? 'cancelled' : res.hasError ? 'error' : 'success',
        rowCount: res.results.reduce((acc, r) => acc + r.rowCount, 0),
        errorMessage: firstErr,
      });

      if (!res.hasError && /\b(CREATE|ALTER|DROP)\b/i.test(toRun)) {
        refreshSchema(tab.connectionId);
      }
    } catch (err) {
      pushToast({ level: 'error', title: '执行 SQL 异常', detail: formatError(err) });
    } finally {
      queryId.current=undefined;
      setRunning(false);
    }
  };

  const handleQuickFormat = () => {
    const formatted = formatSqlPro(sqlText, dialect);
    setSqlText(formatted);
  };

  const handleMinify = () => {
    setSqlText(minifySql(sqlText));
  };

  const handleExplain = () => {
    const target = (editorRef.current?.getSelectedOrAllText() ?? sqlText).trim();
    if (!target) return;
    const explainSql = buildExplainStatement(target, dialect);
    if (explainSql) runSql(explainSql);
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();

    const onMove = (ev: MouseEvent) => {
      const pct = ((ev.clientY - rect.top) / rect.height) * 100;
      setEditorHeightPct(Math.max(20, Math.min(78, pct)));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const activeResult = response?.results[activeResultIdx];

  return (
    <div className="h-full flex flex-col bg-[var(--cb-canvas)]">
      {/* Toolbar */}
      <div className="h-10 shrink-0 flex items-center justify-between px-3 border-b border-[var(--cb-border)] bg-[var(--cb-panel)] gap-2">
        <div className="flex items-center gap-2">
          <button
            onClick={() => runSql()}
            disabled={running}
            className="flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors"
            title="执行全部或选中语句 (Ctrl+Enter)"
          >
            {running ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current" />
            )}
            运行
          </button>
          {running && supportsCancel && <Button type="button" onClick={cancelQuery}
            title="停止当前查询，已提交的写入不会自动回滚">取消查询</Button>}

          <button
            onClick={() => {
              const sel = editorRef.current?.getSelectedText();
              if (!sel) {
                pushToast({ level: 'info', title: '请先在编辑器中选中一段 SQL' });
                return;
              }
              runSql(sel);
            }}
            disabled={running}
            className="px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-[var(--cb-text)] hover:bg-[var(--cb-hover)] border border-[var(--cb-border)]"
          >
            执行选中
          </button>

          {sqlTree && sqlTree.databases.length > 0 && (
            <select
              value={database}
              onChange={(e) => setDatabase(e.target.value)}
              className="px-2 py-1 text-xs rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] text-[var(--cb-text)] outline-none"
            >
              {sqlTree.databases.map((d) => (
                <option key={d.name} value={d.name}>
                  DB: {d.name}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={() => {
              const target = (editorRef.current?.getSelectedOrAllText() ?? sqlText).trim();
              if (!target) {
                openAgentWithPrompt(
                  `请结合当前数据库 ${database || ''} 的表结构，帮我生成常用业务查询 SQL。`,
                  { connectionId: tab.connectionId, connectionName: conn?.name, dbType: tab.dbType, database },
                  false
                );
              } else {
                openAgentWithPrompt(
                  `请先查看相关表结构并执行 EXPLAIN，然后分析并优化下面这段 ${dialect} SQL，给出改写后的 SQL 和索引建议：\n\`\`\`sql\n${target}\n\`\`\``,
                  { connectionId: tab.connectionId, connectionName: conn?.name, dbType: tab.dbType, database },
                  true
                );
              }
            }}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-brand-500/15 text-[var(--cb-accent)] border border-brand-500/35 hover:bg-brand-500/25"
            title="调用 AI Agent 分析、执行 EXPLAIN 并优化当前 SQL"
          >
            <Bot className="w-3.5 h-3.5" />
            AI 优化
          </button>

          <button
            onClick={handleExplain}
            disabled={running || !sqlText.trim()}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-cyan-400 hover:bg-[var(--cb-hover)] disabled:opacity-40"
            title="运行 EXPLAIN 执行计划分析"
          >
            <Gauge className="w-3.5 h-3.5 text-cyan-400" />
            执行计划
          </button>

          <button
            onClick={handleQuickFormat}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-[var(--cb-text)] hover:bg-[var(--cb-hover)]"
            title="按当前方言专业格式化 SQL"
          >
            <AlignLeft className="w-3.5 h-3.5" />
            格式化
          </button>

          <button
            onClick={handleMinify}
            className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-[var(--cb-text)] hover:bg-[var(--cb-hover)]"
            title="压缩为单行 SQL"
          >
            <Minimize2 className="w-3.5 h-3.5" />
            压缩
          </button>

          <button
            onClick={() => setSaveSnippetOpen(true)}
            disabled={!sqlText.trim()}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-[var(--cb-text)] hover:bg-[var(--cb-hover)] disabled:opacity-40"
          >
            <Bookmark className="w-3.5 h-3.5 text-[var(--cb-accent)]" />
            收藏
          </button>

          <button
            onClick={() => setExportOpen(true)}
            disabled={!activeResult || activeResult.rows.length === 0}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-[var(--cb-text)] hover:bg-[var(--cb-hover)] disabled:opacity-40"
          >
            <Download className="w-3.5 h-3.5 text-sky-400" />
            导出结果
          </button>
        </div>
      </div>

      {/* Resizable Split Pane */}
      <div ref={splitContainerRef} className="flex-1 flex flex-col min-h-0">
        {/* Top Editor */}
        <div style={{ height: `${editorHeightPct}%` }} className="min-h-0">
          <CodeEditor
            ref={editorRef}
            value={sqlText}
            onChange={setSqlText}
            language="sql"
            dialect={dialect}
            schema={completionSchema}
            theme={settings.theme}
            placeholder="-- 输入 SQL 语句，支持多语句分号分隔，按 Ctrl+Enter 执行..."
            onExecute={(txt) => runSql(txt)}
          />
        </div>

        {/* Splitter */}
        <div
          onMouseDown={startResize}
          className="h-1.5 shrink-0 cursor-row-resize bg-[var(--cb-border)] hover:bg-brand-500/60 transition-colors"
        />

        {/* Bottom Result Pane */}
        <div className="flex-1 min-h-0 flex flex-col bg-[var(--cb-panel)]">
          {!response ? (
            <div className="h-full flex items-center justify-center text-xs text-[var(--cb-muted)]">
              按 <kbd className="mx-1 px-1.5 py-0.5 rounded bg-[var(--cb-canvas)] border border-[var(--cb-border-strong)] font-mono-code">Ctrl+Enter</kbd> 运行 SQL 并在此查看结果集
            </div>
          ) : (
            <>
              {/* Result Tabs Header */}
              <div className="h-8 shrink-0 flex items-center justify-between px-2 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)] text-xs">
                <div className="flex items-center gap-1 overflow-x-auto">
                  {response.results.map((r, idx) => (
                    <button
                      key={idx}
                      onClick={() => setActiveResultIdx(idx)}
                      className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-medium transition-colors ${
                        activeResultIdx === idx
                          ? 'bg-[var(--cb-active)] text-[var(--cb-text)]'
                          : 'text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]'
                      }`}
                    >
                      {r.cancelled ? <span>已取消</span> : r.error ? (
                        <AlertCircle className="w-3 h-3 text-rose-400" />
                      ) : (
                        <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                      )}
                      {r.columns.length > 0 ? `结果 ${idx + 1} (${r.rowCount})` : `语句 ${idx + 1}`}
                    </button>
                  ))}
                </div>

                <div className="text-[11px] text-[var(--cb-muted)] shrink-0 pr-2">
                  总耗时 {formatDuration(response.totalDurationMs)}
                </div>
              </div>

              {/* Result Body */}
              <div className="flex-1 min-h-0 overflow-auto">
                {activeResult?.cancelled ? (
                  <p role="status" className="p-5 text-xs text-[var(--cb-secondary)]">{activeResult.error}</p>
                ) : activeResult?.error ? (
                  <div className="p-4">
                    <div className="p-3.5 rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-500 dark:text-rose-300 text-xs space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold flex items-center gap-1.5">
                          <AlertCircle className="w-4 h-4" />
                          执行出错
                        </span>
                        <button
                          onClick={() =>
                            openAgentWithPrompt(
                              `下面这条 ${dialect} SQL 执行报错，请先查询相关表结构定位原因并给出修复后的 SQL：\n\nSQL:\n\`\`\`sql\n${activeResult.sql}\n\`\`\`\n\n错误信息:\n${activeResult.error}`,
                              {
                                connectionId: tab.connectionId,
                                connectionName: conn?.name,
                                dbType: tab.dbType,
                                database,
                              },
                              true
                            )
                          }
                          className="flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-[var(--cb-primary)] hover:bg-[var(--cb-primary-hover)] text-white"
                        >
                          <Bot className="w-3.5 h-3.5" />
                          AI 一键修复此 SQL
                        </button>
                      </div>
                      <pre className="font-mono-code text-[11px] whitespace-pre-wrap break-all">
                        {activeResult.error}
                      </pre>
                    </div>
                  </div>
                ) : activeResult && activeResult.columns.length > 0 ? (
                  <table className="w-full border-collapse text-xs font-mono-code">
                    <thead className="sticky top-0 z-10 bg-[var(--cb-surface)]">
                      <tr>
                        <th className="w-10 px-2 py-1.5 text-right text-[10px] font-medium text-[var(--cb-muted)] border-b border-r border-[var(--cb-border)]">
                          #
                        </th>
                        {activeResult.columns.map((col, ci) => (
                          <th
                            key={`${col.name}-${ci}`}
                            className="px-3 py-1.5 text-left font-semibold text-[var(--cb-text)] border-b border-r border-[var(--cb-border)] whitespace-nowrap"
                          >
                            {col.name}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {activeResult.rows.map((row, rIdx) => (
                        <tr
                          key={rIdx}
                          className="hover:bg-[var(--cb-hover)]/70 even:bg-[var(--cb-stripe)]"
                        >
                          <td className="px-2 py-1 text-right text-[10px] text-[var(--cb-muted)] border-b border-r border-[var(--cb-border)] select-none">
                            {rIdx + 1}
                          </td>
                          {activeResult.columns.map((col, ci) => {
                            const cell = formatCellValue(row[col.name]);
                            return (
                              <td
                                key={`${col.name}-${ci}`}
                                onDoubleClick={() => {
                                  navigator.clipboard.writeText(cell.isNull ? '' : cell.text);
                                  pushToast({ level: 'info', title: '已复制单元格内容' });
                                }}
                                title="双击复制值"
                                className="px-3 py-1 border-b border-r border-[var(--cb-border)] max-w-[340px] truncate whitespace-nowrap"
                              >
                                {cell.isNull ? (
                                  <span className="text-[10px] italic px-1 py-0.2 rounded bg-slate-500/15 text-[var(--cb-muted)]">
                                    NULL
                                  </span>
                                ) : (
                                  <span className={cell.isJson ? 'text-cyan-300' : ''}>
                                    {cell.text}
                                  </span>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : activeResult ? (
                  <div className="p-4 text-xs text-emerald-400 flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>
                      {activeResult.message || '执行成功'} · {formatDuration(activeResult.durationMs)}
                    </span>
                    <button
                      onClick={() => navigator.clipboard.writeText(activeResult.sql)}
                      className="ml-auto flex items-center gap-1 text-[11px] text-[var(--cb-muted)] hover:text-[var(--cb-text)]"
                    >
                      <Copy className="w-3 h-3" />
                      复制语句
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>

      <SaveSnippetModal
        open={saveSnippetOpen}
        dbType={tab.dbType}
        connectionId={tab.connectionId}
        database={database}
        content={sqlText}
        onClose={() => setSaveSnippetOpen(false)}
      />

      <ExportModal
        open={exportOpen}
        connectionId={tab.connectionId}
        dbType={tab.dbType}
        database={database}
        tableOrCollection="query_result"
        currentRows={activeResult?.rows}
        allowWholeTable={false}
        onClose={() => setExportOpen(false)}
      />
    </div>
  );
};
