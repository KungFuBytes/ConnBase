import React, { useState } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronRight, Code2, Copy, Loader2, Wrench, XCircle,
} from 'lucide-react';
import type { AgentMessage, AgentToolCallRecord, BinlogSnapshot } from '../../../shared/types/agent';
import { BinlogSource } from './BinlogReview';
import { ENV_META } from '../../../shared/types/connection';
import { formatError } from '../../../shared/utils/formatters';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { AgentChart } from './AgentChart';
import { SimpleDiffView } from './SimpleDiffView';

function extractSegments(text: string): Array<{ type: 'text' | 'code'; lang?: string; content: string }> {
  const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  const segments: Array<{ type: 'text' | 'code'; lang?: string; content: string }> = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      segments.push({ type: 'text', content: text.slice(lastIdx, match.index) });
    }
    segments.push({ type: 'code', lang: match[1] || 'text', content: match[2].trim() });
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < text.length) {
    segments.push({ type: 'text', content: text.slice(lastIdx) });
  }
  return segments;
}

interface Props {
  msg: AgentMessage;
  source?: BinlogSnapshot;
  openSqlInWorkbench?: (sql: string) => void;
  openEvidence: (call: AgentToolCallRecord) => void;
}

export function AgentTurn({ msg, source, openSqlInWorkbench, openEvidence }: Props) {
  const pushToast = useAppStore(s => s.pushToast);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [editedApprovals, setEditedApprovals] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState<string>();
  const traceButtons = React.useRef(new Map<string, HTMLButtonElement>());

  function withEvidence(text: string) {
    if (!msg.toolCalls?.length) return text;
    return text.split(/(\[证据 [1-9]\d*\])/g).map((part, i) => {
      if (i % 2 === 0) return part;
      const trace = msg.toolCalls?.find(c => c.status === 'completed' && c.evidence &&
        part === '[证据 ' + c.evidence.number + ']');
      if (!trace) return part;
      return <button type="button" key={i} className="cbai-link" title={trace.connectionId}
        onClick={() => {
          setExpandedTools(prev => ({ ...prev, [trace.id]: true }));
          const button = traceButtons.current.get(trace.id);
          button?.focus({ preventScroll: true });
          button?.scrollIntoView({ block: 'start' });
        }}>{part}</button>;
    });
  }

  const handleApproval = async (tc: AgentToolCallRecord, approved: boolean) => {
    if (!tc.approvalId) return;
    const editedText = editedApprovals[tc.approvalId];
    let editedArgs: Record<string, unknown> | undefined;
    if (approved && editedText !== undefined) {
      if (tc.name === 'sql_execute_write') editedArgs = { sql: editedText };
      else if (tc.name === 'ssh_exec_write') editedArgs = { command: editedText };
    }
    if (submitting) return;
    setSubmitting(tc.approvalId);
    try {
      await getApi().agent.resolveApproval(tc.approvalId, approved, editedArgs);
    } catch (error) {
      pushToast({ level: 'error', title: '审批未提交', detail: formatError(error) });
    } finally {
      setSubmitting(undefined);
    }
  };

  return (
    <div
      className={`space-y-2 ${
        msg.role === 'user' ? 'cbai-human' : source ? 'cbai-assistant cbai-interpretation' : 'cbai-assistant'
      }`}
    >
      {msg.role === 'user' ? (
        <div className="whitespace-pre-wrap break-words">
          {msg.content}
        </div>
      ) : (
        <div className="space-y-3">
          {source && <>
            <h3 className="cbai-inference">模型推断 · 请对照原始事件核实</h3>
            <BinlogSource source={source}/>
          </>}
          {/* Reasoning Chain (DeepSeek-R1) */}
          {msg.reasoning && (
            <details className="rounded-md bg-[var(--cb-canvas)] border border-[var(--cb-border)] px-2.5 py-1.5 text-[11px]">
              <summary className="cursor-pointer text-[var(--cb-muted)] font-medium select-none">
                深度思考过程 ({msg.reasoning.length} 字)
              </summary>
              <pre className="mt-1.5 font-mono-code text-[10px] text-[var(--cb-muted)] whitespace-pre-wrap break-words max-h-40 overflow-auto">
                {msg.reasoning}
              </pre>
            </details>
          )}

          {/* Tool Call Traces & Write Approval Cards */}
          {msg.toolCalls && msg.toolCalls.length > 0 && (
            <div className="space-y-1.5">
              {msg.toolCalls.map((tc) => {
                const isExpanded = Boolean(expandedTools[tc.id]);
                const needsApproval = tc.status === 'awaiting-approval';
                const isProd = tc.connectionEnv === 'prod';

                return (
                  <div
                    key={tc.id}
                    className={`rounded-lg border text-[11px] overflow-hidden ${
                      needsApproval
                        ? isProd
                          ? 'border-rose-500/60 bg-rose-500/10'
                          : 'border-amber-500/50 bg-amber-500/10'
                        : 'border-[var(--cb-border)] bg-[var(--cb-canvas)]'
                    }`}
                  >
                    <button type="button" aria-expanded={isExpanded}
                      ref={node => { if (node) traceButtons.current.set(tc.id, node); else traceButtons.current.delete(tc.id); }}
                      onClick={() =>
                        setExpandedTools((p) => ({ ...p, [tc.id]: !p[tc.id] }))
                      }
                      className="w-full flex items-center gap-1.5 px-2.5 py-1.5 cursor-pointer select-none"
                    >
                      {tc.status === 'running' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--cb-accent)] shrink-0" />
                      ) : tc.status === 'awaiting-approval' ? (
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      ) : tc.status === 'completed' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                      )}
                      <Wrench className="w-3 h-3 text-[var(--cb-muted)] shrink-0" />
                      <span className="font-medium text-[var(--cb-text)] truncate">
                        {tc.evidence && '证据 ' + tc.evidence.number + ' · '}{tc.label}
                      </span>
                      {tc.resultSummary && (
                        <span className="text-[10px] text-[var(--cb-muted)] truncate ml-auto">
                          {tc.resultSummary}
                        </span>
                      )}
                      {isExpanded ? (
                        <ChevronDown className="w-3 h-3 text-[var(--cb-muted)] shrink-0" />
                      ) : (
                        <ChevronRight className="w-3 h-3 text-[var(--cb-muted)] shrink-0" />
                      )}
                    </button>
                    {tc.connectionId && <div className="cbai-evidence">
                      {[tc.connectionName, tc.connectionEnv && ENV_META[tc.connectionEnv].label,
                        tc.evidence?.database, tc.connectionId].filter(Boolean).join(' · ')}
                      {tc.evidence?.sql && <button className="cbai-link" onClick={() => openEvidence(tc)}>
                        {tc.name === 'sql_explain' ? '打开计划语句' : '打开实际查询'}
                      </button>}
                    </div>}

                    {/* Approval Gate Body */}
                    {needsApproval && tc.approvalId && (
                      <div className="px-2.5 pb-2.5 pt-1 border-t border-[var(--cb-border)] space-y-2">
                        {tc.connectionName && tc.connectionEnv && (
                          <div className="flex items-center gap-2 text-[10px]">
                            <span className="text-[var(--cb-secondary)]">
                              目标　{tc.connectionName}
                            </span>
                            <span
                              className="px-1.5 py-0.2 rounded font-bold"
                              style={{
                                color: ENV_META[tc.connectionEnv].color,
                                backgroundColor: ENV_META[tc.connectionEnv].bg,
                              }}
                            >
                              {ENV_META[tc.connectionEnv].label}
                              {isProd ? ' · 生产高危' : ''}
                            </span>
                          </div>
                        )}

                        {tc.fileDiff ? (
                          <div className="space-y-1">
                            <div className="text-[10px] font-mono-code text-purple-400">
                              文件变更　{tc.fileDiff.remotePath}
                            </div>
                            <SimpleDiffView
                              oldContent={tc.fileDiff.oldContent}
                              newContent={tc.fileDiff.newContent}
                            />
                          </div>
                        ) : (
                          <textarea
                            rows={4}
                            value={editedApprovals[tc.approvalId] ?? tc.previewText ?? ''}
                            onChange={(e) =>
                              setEditedApprovals((prev) => ({
                                ...prev,
                                [tc.approvalId!]: e.target.value,
                              }))
                            }
                            className="w-full p-2 rounded bg-[var(--cb-input)] border border-[var(--cb-border-strong)] font-mono-code text-[11px] outline-none focus:border-brand-500"
                          />
                        )}

                        <div className="flex items-center justify-end gap-2">
                          <button
                            disabled={Boolean(submitting)}
                            onClick={() => handleApproval(tc, false)}
                            className="px-2.5 py-1 rounded text-[11px] border border-[var(--cb-border-strong)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
                          >
                            拒绝
                          </button>
                          <button
                            disabled={Boolean(submitting)}
                            onClick={() => handleApproval(tc, true)}
                            className="flex items-center gap-1 px-3 py-1 rounded text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-500 text-white"
                          >
                            <Check className="w-3 h-3" />
                            批准执行
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Expanded JSON details */}
                    {isExpanded && !needsApproval && (
                      <div className="px-2.5 pb-2 pt-1 border-t border-[var(--cb-border)] space-y-1">
                        {tc.error && (
                          <div className="text-rose-400 font-mono-code break-all">
                            {tc.error}
                          </div>
                        )}
                        <pre className="font-mono-code text-[10px] text-[var(--cb-muted)] max-h-36 overflow-auto whitespace-pre-wrap break-all">
                          {JSON.stringify(tc.args, null, 2)}
                        </pre>
                        {tc.evidence && tc.resultData !== undefined && <>
                          <strong>本次工具结果</strong>
                          <pre className="font-mono-code text-[11px] max-h-52 overflow-auto whitespace-pre-wrap break-all">
                            {JSON.stringify(tc.resultData, null, 2)}
                          </pre>
                        </>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Rendered Native SVG Charts */}
          {msg.charts && msg.charts.length > 0 && (
            <div className="space-y-2">
              {msg.charts.map((c, idx) => (
                <AgentChart key={idx} chart={c} />
              ))}
            </div>
          )}

          {/* Markdown / Code Segments */}
          {msg.content && (
            <div className="space-y-2 text-[14px] leading-relaxed text-[var(--cb-text)]">
              {extractSegments(msg.content).map((seg, idx) =>
                seg.type === 'code' ? (
                  <div
                    key={idx}
                    className="rounded-lg border border-[var(--cb-border)] bg-[#090C12] overflow-hidden"
                  >
                    <div className="flex items-center justify-between px-2.5 py-1 border-b border-slate-800 bg-[#0F141F] text-[10px] text-slate-400">
                      <span className="uppercase font-mono-code">{seg.lang}</span>
                      <div className="flex items-center gap-1.5">
                        {!source && openSqlInWorkbench && seg.lang?.toLowerCase() === 'sql' && (
                          <button
                            onClick={() => openSqlInWorkbench(seg.content)}
                            className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-brand-600/30 hover:bg-brand-600/50 text-[var(--cb-accent)]"
                          >
                            <Code2 className="w-3 h-3" />
                            填入编辑器
                          </button>
                        )}
                        <button
                          onClick={() => navigator.clipboard.writeText(seg.content).then(
                            () => pushToast({ level: 'info', title: '已复制代码块' }),
                            () => pushToast({ level: 'error', title: '复制失败，请手动选择文本' }),
                          )}
                          className="flex items-center gap-0.5 hover:text-white"
                        >
                          <Copy className="w-3 h-3" />
                          复制
                        </button>
                      </div>
                    </div>
                    <pre className="p-2.5 font-mono-code text-[11px] text-sky-300 overflow-x-auto whitespace-pre-wrap break-all">
                      {seg.content}
                    </pre>
                  </div>
                ) : (
                  <div key={idx} className="whitespace-pre-wrap break-words">
                    {withEvidence(seg.content)}
                  </div>
                )
              )}
            </div>
          )}

          {msg.streaming && !msg.content && (msg.toolCalls?.length ?? 0) === 0 && (
            <div className="flex items-center gap-1.5 text-xs text-[var(--cb-muted)]">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--cb-accent)]" />
              正在分析…
            </div>
          )}

          {msg.error && (
            <div role="alert" className="p-2.5 rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-500 dark:text-rose-300 text-[11px] break-words">
              {msg.error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
