import { isProduction } from '../../../shared/utils/production';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Plug,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  MessagesSquare,
  Terminal,
  Trash2,
  WifiOff,
  X,
  XCircle,
} from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import type {
  AgentAuditEntry,
  AgentPermissionMode,
  McpBridgeConfig,
  ModelProfile,
  ModelProviderKind,
  SystemEnvInfo,
} from '../../../shared/types/agent';
import { ENV_META } from '../../../shared/types/connection';
import { formatError } from '../../../shared/utils/formatters';
import { Button, Field, Input } from '../../design-system';
import { getApi, isElectronAvailable } from '../../services/api';
import { type AgentModalTab, useAppStore } from '../../store/useAppStore';
import { DbIcon } from '../common/DbIcon';

const ONLINE_PRESETS: Array<{
  label: string;
  kind: ModelProviderKind;
  baseUrl: string;
  model: string;
}> = [
  { label: 'DeepSeek-V3', kind: 'deepseek-builtin', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'DeepSeek-R1', kind: 'deepseek-builtin', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner' },
  { label: '通义千问 Qwen', kind: 'openai-compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { label: '智谱 GLM', kind: 'openai-compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-plus' },
  { label: 'Kimi Moonshot', kind: 'openai-compatible', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-32k' },
  { label: 'OpenAI', kind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'Anthropic Claude', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-20250514' },
  { label: 'Ollama · 本机', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: '' },
  { label: '昇腾 MindIE / vLLM / 内网 API', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:8000/v1', model: 'DeepSeek-R1-Distill-Qwen-32B' },
];

const CLI_EXAMPLES: Array<{ label: string; cmd: string }> = [
  { label: '检查桥接服务状态', cmd: 'connbase status' },
  { label: '查看 CLI 已授权插件和参数', cmd: 'connbase plugin list --json' },
  { label: '从标准输入读取文本', cmd: 'connbase plugin run <插件ID> --stdin' },
  { label: '列出已授权的数据库/SSH 连接', cmd: 'connbase ls' },
  { label: '查看表结构与索引', cmd: 'connbase schema <连接名> <表名>' },
  { label: '执行只读 SQL 查询（支持 table/json/csv）', cmd: 'connbase query <连接名> "SELECT * FROM users LIMIT 20"' },
  { label: '执行 Redis 命令', cmd: 'connbase redis <连接名> "INFO memory"' },
  { label: '执行只读 SSH 巡检命令', cmd: 'connbase ssh <连接名> "df -h && free -h"' },
  { label: '导出表数据为 CSV / JSON / SQL', cmd: 'connbase export <连接名> <表名> --format csv -o export.csv' },
];

export const AgentModelModal: React.FC = () => {
  const open = useAppStore((s) => s.agentModalOpen);
  const initialTab = useAppStore((s) => s.agentModalTab);
  const setOpen = useAppStore((s) => s.setAgentModalOpen);
  const connections = useAppStore((s) => s.connections);
  const agentConfig = useAppStore((s) => s.agentConfig);
  const mcpStatus = useAppStore((s) => s.mcpStatus);
  const loadAgentConfig = useAppStore((s) => s.loadAgentConfig);
  const refreshMcpStatus = useAppStore((s) => s.refreshMcpStatus);
  const saveAgentConfig = useAppStore((s) => s.saveAgentConfig);
  const saveAgentProfile = useAppStore((s) => s.saveAgentProfile);
  const deleteAgentProfile = useAppStore((s) => s.deleteAgentProfile);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<AgentModalTab>('models');
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<ModelProfile | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const testId = useRef(0);
  const [testRes, setTestRes] = useState<{ success: boolean; latencyMs: number; message: string } | null>(null);

  const [sysEnv, setSysEnv] = useState<SystemEnvInfo | null>(null);
  const [auditLogs, setAuditLogs] = useState<AgentAuditEntry[]>([]);

  // MCP & CLI tab state
  const [mcpPortInput, setMcpPortInput] = useState<string>('17654');
  const [mcpUpdating, setMcpUpdating] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [snippetMode, setSnippetMode] = useState<'http' | 'stdio'>('http');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open || !isElectronAvailable()) return;
    loadAgentConfig();
    refreshMcpStatus();
    getApi().window.getSystemEnv().then(setSysEnv).catch(() => {});
    getApi().agent.getAuditLogs().then(setAuditLogs).catch(() => {});
  }, [open, loadAgentConfig, refreshMcpStatus]);

  useEffect(() => {
    if (agentConfig?.mcpBridge?.port) {
      setMcpPortInput(String(agentConfig.mcpBridge.port));
    }
  }, [agentConfig?.mcpBridge?.port]);

  useEffect(() => {
    if (!open) {
      setDraft(null);
      setShowKey(false);
      setShowToken(false);
      return;
    }
    if (!agentConfig || draft) return;
    const target = agentConfig.profiles.find(p => p.id === agentConfig.activeProfileId) || agentConfig.profiles[0];
    if (target) setDraft({ ...target });
  }, [open, agentConfig, draft]);

  useEffect(() => { setShowKey(false); }, [draft?.id, draft?.baseUrl, draft?.kind, tab]);
  useEffect(() => {
    testId.current++;
    setTestRes(null);
    setTesting(false);
  }, [draft]);

  const mcpSnippetJson = useMemo(() => {
    const endpoint = mcpStatus?.mcpEndpoint || `http://127.0.0.1:${agentConfig?.mcpBridge.port || 17654}/mcp`;
    const token = mcpStatus?.token || agentConfig?.mcpBridge.token || '<your-token>';
    const cliPath = mcpStatus?.cliScriptPath || 'dist-electron/cli.cjs';

    if (snippetMode === 'http') {
      return JSON.stringify(
        {
          mcpServers: {
            nexusdb: {
              url: endpoint,
              headers: {
                Authorization: `Bearer ${token}`,
              },
            },
          },
        },
        null,
        2
      );
    }
    return JSON.stringify(
      {
        mcpServers: {
          nexusdb: {
            command: 'node',
            args: [cliPath, 'mcp', ...(mcpStatus?.bridgeFilePath ? ['--bridge-file',mcpStatus.bridgeFilePath] : [])],
          },
        },
      },
      null,
      2
    );
  }, [mcpStatus, agentConfig?.mcpBridge.port, agentConfig?.mcpBridge.token, snippetMode]);

  if (!open || !agentConfig) return null;

  const mcpCfg = agentConfig.mcpBridge;
  const original = agentConfig.profiles.find(p => p.id === draft?.id);
  const changedTarget = draft?.savedApiKey &&
    (draft.baseUrl !== original?.baseUrl || draft.kind !== original?.kind);
  const keyError = changedTarget ? '服务地址或协议已变更，请重新填写或清除 API Key。'
    : draft?.apiKey && !draft.apiKey.trim() ? 'API Key 不能全为空格。' : '';

  const changeEndpoint = (patch: Partial<ModelProfile>) => {
    if (!draft) return;
    const next = { ...draft, ...patch };
    if (next.kind !== draft.kind || next.baseUrl !== draft.baseUrl) {
      next.apiKey = '';
      next.savedApiKey = original?.savedApiKey;
    }
    setDraft(next);
  };

  const handleCopy = async (id: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      pushToast({ level: 'success', title: `已复制${label}` });
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    } catch (err) {
      pushToast({ level: 'error', title: '复制失败', detail: formatError(err) });
    }
  };

  const handleUpdateMcp = async (patch: Partial<McpBridgeConfig>, toastTitle?: string) => {
    setMcpUpdating(true);
    try {
      await getApi().mcp.updateConfig(patch);
      await Promise.all([loadAgentConfig(), refreshMcpStatus()]);
      if (toastTitle) pushToast({ level: 'success', title: toastTitle });
    } catch (err) {
      pushToast({ level: 'error', title: '更新 MCP 服务失败', detail: formatError(err) });
    } finally {
      setMcpUpdating(false);
    }
  };

  const handleRegenerateToken = async () => {
    setMcpUpdating(true);
    try {
      await getApi().mcp.regenerateToken();
      await Promise.all([loadAgentConfig(), refreshMcpStatus()]);
      pushToast({ level: 'success', title: 'Bearer Token 已重新生成，旧令牌已失效' });
    } catch (err) {
      pushToast({ level: 'error', title: '重置 Token 失败', detail: formatError(err) });
    } finally {
      setMcpUpdating(false);
    }
  };

  const handleToggleAllowedConnection = (connId: string) => {
    const current = mcpCfg.allowedConnectionIds || [];
    const next = current.includes(connId)
      ? current.filter((id) => id !== connId)
      : [...current, connId];
    void handleUpdateMcp({ allowedConnectionIds: next });
  };

  const handleCreateCustom = (preset = ONLINE_PRESETS[2]) => {
    const newProfile: ModelProfile = {
      id: uuidv4(),
      name: `${preset.label}`,
      kind: preset.kind,
      baseUrl: preset.baseUrl,
      apiKey: '',
      model: preset.model,
      temperature: 0.2,
      maxTokens: 4096,
    };
    setDraft(newProfile);
    setTestRes(null);
  };

  const validateDraft = (profile: ModelProfile): boolean => {
    let validUrl = false;
    try {
      const url = new URL(profile.baseUrl);
      validUrl = ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.hash && !url.search;
    } catch { /* reported below */ }
    const error = !profile.name.trim() || !profile.model.trim() ? '请填写配置名称和模型名称'
      : !validUrl ? '请填写有效的 HTTP 或 HTTPS 服务地址，不要包含密码和查询参数'
      : (profile.temperature ?? 0.2) < 0 || (profile.temperature ?? 0.2) > 1.5 || (profile.maxTokens ?? 4096) <= 0 ? '请核对温度和最大输出长度'
      : '';
    if (error) pushToast({ level: 'warning', title: error });
    return !error;
  };

  const handleSaveDraft = async (activate = false) => {
    if (!draft || saving || testing || keyError || !validateDraft(draft)) return;
    setSaving(true);
    try {
      const config = await saveAgentProfile({ ...draft, name: draft.name.trim(), baseUrl: draft.baseUrl.trim(), model: draft.model.trim(), apiKey: draft.apiKey?.trim() });
      const saved = config.profiles.find(p => p.id === draft.id);
      setDraft(current => current === draft ? saved ?? null : current);
      setShowKey(false);
      if (activate) await saveAgentConfig({ activeProfileId: draft.id });
      pushToast({ level: 'success', title: activate ? '已保存并设为当前模型' : '模型配置已保存' });
      if (activate) setOpen(false);
    } catch (err) {
      pushToast({ level: 'error', title: '无法保存模型', detail: formatError(err) });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (!draft || saving || testing || keyError || !validateDraft(draft)) return;
    const id = ++testId.current;
    setTesting(true);
    setTestRes(null);
    try {
      const r = await getApi().agent.testProfile(draft);
      if (id === testId.current) setTestRes(r);
    } catch (err) {
      if (id === testId.current) setTestRes({ success: false, latencyMs: 0, message: formatError(err) });
    } finally {
      if (id === testId.current) setTesting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
      <div className="w-full max-w-4xl rounded-xl border border-[var(--cb-border-strong)] bg-[var(--cb-panel)] shadow-2xl overflow-hidden flex flex-col h-[82vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 rounded-lg bg-brand-500/20 text-[var(--cb-accent)]">
              <MessagesSquare className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--cb-text)]">
                ConnBase AI 设置
              </h2>
              <p className="text-[11px] text-[var(--cb-muted)]">
                配置模型、工具权限和本机 MCP 服务
              </p>
            </div>
          </div>
          <button
            aria-label="关闭 AI 设置"
            onClick={() => setOpen(false)}
            className="p-1.5 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-muted)] hover:text-[var(--cb-text)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Top Tabs */}
        <div className="flex items-center gap-6 px-5 pt-2 border-b border-[var(--cb-border)] bg-[var(--cb-surface)]/40 text-xs">
          {(
            [
              ['models', '大模型配置'],
              ['mcp', 'MCP & CLI 接入'],
              ['xinchuang', '权限与隐私'],
              ['audit', `Agent 审计日志 (${auditLogs.length})`],
            ] as Array<[AgentModalTab, string]>
          ).map(([k, label]) => (
            <button
              key={k}
              onClick={() => {
                setTab(k);
                if (k === 'mcp') void refreshMcpStatus();
                if (k === 'audit') getApi().agent.getAuditLogs().then(setAuditLogs).catch(() => {});
              }}
              className={`pb-2.5 font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
                tab === k
                  ? 'border-brand-500 text-[var(--cb-accent)]'
                  : 'border-transparent text-[var(--cb-secondary)] hover:text-[var(--cb-text)]'
              }`}
            >
              {k === 'mcp' && (
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    mcpStatus?.running ? 'bg-emerald-400' : 'bg-slate-400'
                  }`}
                />
              )}
              {label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-hidden flex">
          {tab === 'models' && (
            <>
              {/* Profile Sidebar */}
              <div className="w-64 shrink-0 border-r border-[var(--cb-border)] bg-[var(--cb-sidebar)]/50 flex flex-col">
                <div className="p-2.5 border-b border-[var(--cb-border)]">
                  <button
                    onClick={() => handleCreateCustom()}
                    className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-medium bg-brand-500/15 text-[var(--cb-accent)] border border-brand-500/35 hover:bg-brand-500/25"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    新增模型配置
                  </button>
                </div>
                <div className="flex-1 overflow-y-auto p-2 space-y-1">
                  {agentConfig.profiles.map((p) => {
                    const isActive = p.id === agentConfig.activeProfileId;
                    const isSelected = p.id === draft?.id;
                    return (
                      <div
                        key={p.id}
                        onClick={() => {
                          setDraft({ ...p });
                          setTestRes(null);
                        }}
                        className={`px-2.5 py-2 rounded-lg cursor-pointer border transition-colors ${
                          isSelected
                            ? 'border-brand-500/50 bg-[var(--cb-active)]'
                            : 'border-transparent hover:bg-[var(--cb-hover)]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-medium truncate text-[var(--cb-text)]">
                            {p.name}
                          </span>
                          {isActive && (
                            <span className="text-[9px] px-1.5 py-0.2 rounded-full bg-emerald-500/20 text-emerald-500 dark:text-emerald-300 font-semibold shrink-0">
                              使用中
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] font-mono-code text-[var(--cb-muted)] truncate mt-0.5">
                          {p.model}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Profile Editor */}
              {draft && (
                <fieldset disabled={saving} className="flex-1 min-w-0 overflow-y-auto p-5 space-y-4">
                  {/* Quick Online Presets */}
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-[var(--cb-secondary)]">
                      模型模板
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {ONLINE_PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() =>
                            changeEndpoint({
                              kind: preset.kind,
                              baseUrl: preset.baseUrl,
                              model: preset.model,
                              name: preset.label,
                            })
                          }
                          className="px-2 py-1 text-[11px] rounded-md border border-[var(--cb-border)] bg-[var(--cb-surface)] hover:border-brand-500/50 text-[var(--cb-secondary)] hover:text-[var(--cb-text)]"
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-12 gap-3">
                    <div className="col-span-7">
                      <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">
                        配置名称
                      </label>
                      <input
                        aria-label="配置名称"
                        value={draft.name}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        className="w-full px-3 py-1.5 text-xs rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-brand-500 outline-none"
                      />
                    </div>
                    <div className="col-span-5">
                      <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">
                        接口协议
                      </label>
                      <select
                        aria-label="接口协议"
                        value={draft.kind}
                        onChange={(e) =>
                          changeEndpoint({ kind: e.target.value as ModelProviderKind })
                        }
                        className="w-full px-2.5 py-1.5 text-xs rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                      >
                        <option value="deepseek-builtin">DeepSeek 官方接口</option>
                        <option value="openai-compatible">OpenAI 兼容（国产/私有化/vLLM）</option>
                        <option value="anthropic">Anthropic Claude</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-12 gap-3">
                    <div className="col-span-7">
                      <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">
                        API Base URL
                      </label>
                      <input
                        aria-label="API Base URL"
                        value={draft.baseUrl}
                        onChange={(e) => changeEndpoint({ baseUrl: e.target.value })}
                        placeholder="https://api.deepseek.com/v1"
                        className="w-full px-3 py-1.5 text-xs font-mono-code rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-brand-500 outline-none"
                      />
                    </div>
                    <div className="col-span-5">
                      <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">
                        模型名称 (Model ID)
                      </label>
                      <input
                        aria-label="模型名称"
                        value={draft.model}
                        onChange={(e) => setDraft({ ...draft, model: e.target.value })}
                        placeholder="deepseek-chat"
                        className="w-full px-3 py-1.5 text-xs font-mono-code rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-brand-500 outline-none"
                      />
                    </div>
                  </div>

                  <Field label="API Key" error={keyError}>
                    <div className="flex items-center gap-2" onBlur={e => {
                      if (!e.currentTarget.contains(e.relatedTarget)) setShowKey(false);
                    }}>
                      <Input mono className="flex-1 min-w-0" type={showKey && draft.apiKey ? 'text' : 'password'}
                        aria-label="API Key" autoComplete="new-password"
                        value={draft.apiKey || ''}
                        onChange={(e) => {
                          if (!e.target.value) setShowKey(false);
                          setDraft({ ...draft, apiKey: e.target.value, savedApiKey: false });
                        }}
                        placeholder={changedTarget ? '请重新填写或清除' : draft.savedApiKey ? '已保存，输入可替换'
                          : original?.savedApiKey ? '保存后清除' : '无需鉴权时可留空'}
                      />
                      {draft.apiKey ? (
                        <Button variant="ghost" aria-label={showKey ? '隐藏密钥' : '显示密钥'}
                          onClick={() => setShowKey(v => !v)}>
                          {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                        </Button>
                      ) : original?.savedApiKey && (
                        <Button size="sm" aria-label={draft.savedApiKey ? '清除已保存的 API Key' : '恢复已保存的 API Key'}
                          onClick={() => setDraft({ ...draft, savedApiKey: !draft.savedApiKey })}>
                          {draft.savedApiKey ? '清除' : '撤销清除'}
                        </Button>
                      )}
                    </div>
                  </Field>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">
                        Temperature (推荐 0.1 - 0.3)
                      </label>
                      <input
                        type="number"
                        step="0.1"
                        min="0"
                        max="1.5"
                        value={draft.temperature ?? 0.2}
                        onChange={(e) =>
                          setDraft({ ...draft, temperature: Number(e.target.value) })
                        }
                        className="w-full px-3 py-1.5 text-xs font-mono-code rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">
                        Max Tokens
                      </label>
                      <input
                        type="number"
                        step="512"
                        value={draft.maxTokens ?? 4096}
                        onChange={(e) =>
                          setDraft({ ...draft, maxTokens: parseInt(e.target.value, 10) || 4096 })
                        }
                        className="w-full px-3 py-1.5 text-xs font-mono-code rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                      />
                    </div>
                  </div>

                  {testRes && (
                    <div
                      className={`flex items-start gap-2 p-3 rounded-lg border text-xs ${
                        testRes.success
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500 dark:text-emerald-300'
                          : 'border-rose-500/40 bg-rose-500/10 text-rose-500 dark:text-rose-300'
                      }`}
                    >
                      {testRes.success ? (
                        <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                      ) : (
                        <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      )}
                      <div>
                        <div className="font-semibold">
                          {testRes.success ? `连接成功 · ${testRes.latencyMs} ms` : '连接测试失败'}
                        </div>
                        <div className="text-[11px] mt-0.5 break-all">{testRes.message}</div>
                      </div>
                    </div>
                  )}

                  <p className="text-[11px] text-[var(--cb-secondary)]">测试会向填写的服务发送一条简短请求，不包含对话、连接或业务数据。</p>
                  <div className="flex items-center justify-between pt-2 border-t border-[var(--cb-border)]">
                    <div className="flex items-center gap-2">
                      <button
                        onClick={handleTest}
                        disabled={testing || !!keyError}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs border border-[var(--cb-border-strong)] hover:bg-[var(--cb-hover)] disabled:opacity-50"
                      >
                        {testing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        测试模型连通性
                      </button>
                      {!draft.isBuiltin && agentConfig.profiles.some(p => p.id === draft.id) && (
                        <button
                          onClick={async () => {
                            if (!window.confirm('删除模型配置「' + draft.name + '」？')) return;
                            try {
                              await deleteAgentProfile(draft.id);
                              setDraft(null);
                              pushToast({ level: 'info', title: '已删除模型配置' });
                            } catch (error) {
                              pushToast({ level: 'error', title: '无法删除配置', detail: formatError(error) });
                            }
                          }}
                          className="p-1.5 rounded-md text-rose-400 hover:bg-rose-500/15"
                          title="删除此配置"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        disabled={saving || testing || !!keyError}
                        onClick={() => handleSaveDraft(false)}
                        className="px-3.5 py-1.5 rounded-md text-xs font-medium border border-brand-500/40 bg-brand-500/15 text-[var(--cb-accent)] hover:bg-brand-500/25"
                      >
                        仅保存
                      </button>
                      <button
                        disabled={saving || testing || !!keyError}
                        onClick={() => handleSaveDraft(true)}
                        className="px-4 py-1.5 rounded-md text-xs font-semibold bg-[var(--cb-primary)] hover:bg-[var(--cb-primary-hover)] text-white"
                      >
                        保存并设为当前模型
                      </button>
                    </div>
                  </div>
                </fieldset>
              )}
            </>
          )}

          {tab === 'mcp' && (
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {/* Bridge Status + Toggle + Port */}
              <div className="p-4 rounded-xl border border-[var(--cb-border)] bg-[var(--cb-surface)]/40 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <div
                      className={`p-2 rounded-lg ${
                        mcpStatus?.running
                          ? 'bg-emerald-500/15 text-emerald-500 dark:text-emerald-400'
                          : 'bg-slate-500/15 text-slate-400'
                      }`}
                    >
                      <Plug className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-[var(--cb-text)]">
                          本机 MCP 与 CLI 桥接
                        </span>
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded-full font-semibold ${
                            mcpStatus?.running
                              ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-300'
                              : 'bg-slate-500/20 text-slate-500 dark:text-slate-300'
                          }`}
                        >
                          {mcpStatus?.running ? `运行中 · 127.0.0.1:${mcpStatus.port}` : '已停止'}
                        </span>
                      </div>
                      <p className="text-[11px] text-[var(--cb-muted)] mt-0.5">
                        仅监听 127.0.0.1。退出桌面端或停止服务后，外部调用将不可用。
                        {mcpStatus?.running && <>当前提供 {mcpStatus.exposedToolCount} 个 MCP 工具。</>}
                      </p>
                    </div>
                  </div>

                  <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer select-none">
                    <input
                      type="checkbox"
                      disabled={mcpUpdating}
                      checked={mcpCfg.enabled}
                      onChange={(e) =>
                        void handleUpdateMcp(
                          { enabled: e.target.checked },
                          e.target.checked ? '已开启本机 MCP & CLI 桥接服务' : '已停止本机 MCP & CLI 桥接服务'
                        )
                      }
                      className="accent-brand-500 w-3.5 h-3.5"
                    />
                    启用服务
                  </label>
                </div>

                <p className="text-xs leading-relaxed text-[var(--cb-secondary)]">
                  在「扩展中心 → 调用权限」分别授权 AI、MCP 和 CLI。MCP 与 CLI 共用桥接令牌，持有令牌的客户端可以访问两个入口。
                </p>
                {mcpStatus?.error && (
                  <div className="p-2.5 rounded-lg border border-rose-500/40 bg-rose-500/10 text-[11px] text-rose-500 dark:text-rose-300">
                    端口监听异常：{mcpStatus.error}（请修改下方端口并应用）
                  </div>
                )}

                <div className="grid grid-cols-12 gap-3 pt-1">
                  <div className="col-span-4">
                    <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">
                      本机监听端口 (127.0.0.1)
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={1024}
                        max={65535}
                        value={mcpPortInput}
                        onChange={(e) => setMcpPortInput(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs font-mono-code rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-brand-500 outline-none"
                      />
                      <button
                        type="button"
                        disabled={mcpUpdating}
                        onClick={() => {
                          const portNum = parseInt(mcpPortInput, 10);
                          if (!portNum || portNum < 1024 || portNum > 65535) {
                            pushToast({ level: 'warning', title: '端口范围需在 1024 ~ 65535 之间' });
                            return;
                          }
                          void handleUpdateMcp({ port: portNum }, `已切换监听端口至 ${portNum}`);
                        }}
                        className="shrink-0 px-2.5 py-1.5 text-xs rounded-md border border-[var(--cb-border-strong)] hover:bg-[var(--cb-hover)] disabled:opacity-50"
                      >
                        应用
                      </button>
                    </div>
                  </div>

                  <div className="col-span-8">
                    <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">
                      Bearer 认证令牌 (Authorization Header)
                    </label>
                    <div className="flex items-center gap-1.5">
                      <div className="relative flex-1">
                        <input
                          readOnly
                          type={showToken ? 'text' : 'password'}
                          value={mcpStatus?.token || mcpCfg.token || ''}
                          className="w-full pl-2.5 pr-8 py-1.5 text-xs font-mono-code rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setShowToken((v) => !v)}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--cb-muted)]"
                          title={showToken ? '隐藏令牌' : '显示令牌'}
                        >
                          {showToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopy('token', mcpStatus?.token || mcpCfg.token || '', 'Bearer Token')
                        }
                        className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border border-[var(--cb-border-strong)] hover:bg-[var(--cb-hover)]"
                      >
                        {copiedId === 'token' ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        复制
                      </button>
                      <button
                        type="button"
                        disabled={mcpUpdating}
                        onClick={() => void handleRegenerateToken()}
                        className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-md border border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
                        title="重新生成随机 Token（旧配置会立即失效）"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        重置
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Exposure Guardrails & Connection Whitelist */}
              <div className="p-4 rounded-xl border border-[var(--cb-border)] bg-[var(--cb-panel)] space-y-3">
                <div className="text-xs font-semibold flex items-center gap-1.5">
                  <Shield className="w-4 h-4 text-[var(--cb-accent)]" />
                  连接暴露白名单与生产保护
                </div>

                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={mcpUpdating}
                    checked={mcpCfg.excludeProd}
                    onChange={(e) =>
                      void handleUpdateMcp(
                        { excludeProd: e.target.checked },
                        e.target.checked ? '已对 MCP/CLI 自动屏蔽 PROD 连接' : '已解除 PROD 全局屏蔽（请谨慎）'
                      )
                    }
                    className="mt-0.5 accent-brand-500"
                  />
                  <div>
                    <div className="text-xs font-medium text-[var(--cb-text)]">
                      自动屏蔽所有 PROD 生产环境连接（强烈推荐）
                    </div>
                    <div className="text-[11px] text-[var(--cb-muted)]">
                      外部 AI IDE（Cursor / Claude 等）与 CLI 均无法发现或访问标记为 PROD 的数据库与服务器。
                    </div>
                  </div>
                </label>

                <div className="pt-1 border-t border-[var(--cb-border)] space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-[var(--cb-secondary)]">
                    <span>
                      指定允许访问的连接白名单（不勾选任何项 = 允许全部非屏蔽连接）
                    </span>
                    {mcpCfg.allowedConnectionIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => void handleUpdateMcp({ allowedConnectionIds: [] }, '已清空连接白名单限制')}
                        className="text-[var(--cb-accent)] hover:underline"
                      >
                        重置为全部允许
                      </button>
                    )}
                  </div>

                  {connections.length === 0 ? (
                    <div className="text-[11px] text-[var(--cb-muted)] py-2">
                      暂未创建任何数据库或 SSH 连接配置。
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-1.5 max-h-32 overflow-y-auto pr-1">
                      {connections.map((conn) => {
                        const blockedByProd = mcpCfg.excludeProd && isProduction(conn);
                        const checked = mcpCfg.allowedConnectionIds.includes(conn.id);
                        return (
                          <label
                            key={conn.id}
                            className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs ${
                              blockedByProd
                                ? 'opacity-50 border-[var(--cb-border)] bg-[var(--cb-canvas)] cursor-not-allowed'
                                : checked
                                  ? 'border-brand-500/50 bg-brand-500/10 cursor-pointer'
                                  : 'border-[var(--cb-border)] hover:bg-[var(--cb-hover)] cursor-pointer'
                            }`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                disabled={blockedByProd || mcpUpdating}
                                checked={checked}
                                onChange={() => handleToggleAllowedConnection(conn.id)}
                                className="accent-brand-500 shrink-0"
                              />
                              <DbIcon type={conn.type} size={14} />
                              <span className="truncate">{conn.name}</span>
                            </div>
                            <span
                              className="px-1.5 py-0.2 rounded text-[9px] font-semibold shrink-0"
                              style={{
                                color: ENV_META[conn.env].color,
                                backgroundColor: ENV_META[conn.env].bg,
                                border: `1px solid ${ENV_META[conn.env].border}`,
                              }}
                            >
                              {blockedByProd ? 'PROD 已屏蔽' : ENV_META[conn.env].label}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* 1-Click MCP Client Config Generator */}
              <div className="p-4 rounded-xl border border-[var(--cb-border)] bg-[var(--cb-panel)] space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold">
                    一键复制 MCP 客户端配置（Cursor / Antigravity / Claude Desktop / Windsurf）
                  </div>
                  <div className="flex items-center gap-1 rounded-lg bg-[var(--cb-canvas)] p-0.5 border border-[var(--cb-border)] text-[11px]">
                    <button
                      type="button"
                      onClick={() => setSnippetMode('http')}
                      className={`px-2.5 py-1 rounded-md transition-colors ${
                        snippetMode === 'http'
                          ? 'bg-[var(--cb-primary)] text-white font-medium'
                          : 'text-[var(--cb-secondary)] hover:text-[var(--cb-text)]'
                      }`}
                    >
                      Streamable HTTP (推荐)
                    </button>
                    <button
                      type="button"
                      onClick={() => setSnippetMode('stdio')}
                      className={`px-2.5 py-1 rounded-md transition-colors ${
                        snippetMode === 'stdio'
                          ? 'bg-[var(--cb-primary)] text-white font-medium'
                          : 'text-[var(--cb-secondary)] hover:text-[var(--cb-text)]'
                      }`}
                    >
                      Stdio 桥接 (通用)
                    </button>
                  </div>
                </div>

                <div className="relative">
                  <pre className="p-3 rounded-lg bg-[var(--cb-canvas)] border border-[var(--cb-border)] text-[11px] font-mono-code overflow-x-auto text-[var(--cb-text)] leading-relaxed">
                    {showToken ? mcpSnippetJson : mcpSnippetJson.replace(/Bearer [^"]+/, 'Bearer ••••••••')}
                  </pre>
                  <button
                    type="button"
                    onClick={() => void handleCopy('mcp-json', mcpSnippetJson, 'MCP JSON 配置')}
                    className="absolute top-2 right-2 flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium bg-[var(--cb-primary)] hover:bg-[var(--cb-primary-hover)] text-white shadow-sm"
                  >
                    {copiedId === 'mcp-json' ? (
                      <Check className="w-3 h-3" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    复制 JSON
                  </button>
                </div>
              </div>

              {/* CLI Quick Reference */}
              <div className="p-4 rounded-xl border border-[var(--cb-border)] bg-[var(--cb-surface)]/30 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-semibold flex items-center gap-1.5">
                    <Terminal className="w-4 h-4 text-cyan-400" />
                    connbase CLI 常用命令速查
                  </div>
                  <span className="text-[11px] text-[var(--cb-muted)]">
                    插件 ID 和参数以 <code className="font-mono-code text-[var(--cb-text)]">connbase plugin list --json</code> 为准
                  </span>
                </div>

                <div className="space-y-1.5">
                  {mcpStatus?.bridgeFilePath && <div className="text-xs space-y-1">
                    <p className="text-[var(--cb-secondary)]">使用 Node.js 查询当前工作台的插件</p>
                    <code className="block select-all break-all font-mono-code">node "{mcpStatus.cliScriptPath}" plugin list --json --bridge-file "{mcpStatus.bridgeFilePath}"</code>
                  </div>}
                  {CLI_EXAMPLES.map((item) => (
                    <div
                      key={item.cmd}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md bg-[var(--cb-panel)] border border-[var(--cb-border)] text-[11px]"
                    >
                      <div className="min-w-0 flex items-center gap-2.5">
                        <code className="font-mono-code text-cyan-600 dark:text-cyan-300 truncate">
                          {item.cmd}
                        </code>
                        <span className="text-[var(--cb-muted)] hidden md:inline shrink-0">
                          — {item.label}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleCopy(item.cmd, item.cmd, '命令')}
                        className="shrink-0 p-1 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-muted)] hover:text-[var(--cb-text)]"
                        title="复制命令"
                      >
                        {copiedId === item.cmd ? (
                          <Check className="w-3 h-3 text-emerald-400" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {tab === 'xinchuang' && (
            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {/* Permission Modes */}
              <div className="space-y-2">
                <div className="text-xs font-semibold flex items-center gap-1.5">
                  <Shield className="w-4 h-4 text-[var(--cb-accent)]" />
                  Agent 执行安全权限档位
                </div>
                <div className="grid grid-cols-3 gap-2.5">
                  {(
                    [
                      ['ask', 'Ask 只读探索', '仅自动调用只读工具（查结构/SELECT/日志），禁止任何写入操作'],
                      ['agent', 'Agent 协作审批（推荐）', '只读自动执行，凡涉及写入 SQL/运维命令/文件修改均弹窗审批'],
                      ['auto', 'Auto 自动执行', '非生产环境可自动执行写入，PROD 生产环境仍需人工审批'],
                    ] as Array<[AgentPermissionMode, string, string]>
                  ).map(([mode, title, desc]) => (
                    <button
                      key={mode}
                      onClick={() => saveAgentConfig({ permissionMode: mode })}
                      className={`text-left p-3 rounded-xl border transition-all ${
                        agentConfig.permissionMode === mode
                          ? 'border-brand-500 bg-brand-500/15'
                          : 'border-[var(--cb-border)] bg-[var(--cb-panel)] hover:border-[var(--cb-border-strong)]'
                      }`}
                    >
                      <div className="text-xs font-semibold text-[var(--cb-text)]">{title}</div>
                      <p className="text-[11px] text-[var(--cb-secondary)] mt-1">{desc}</p>
                    </button>
                  ))}
                </div>
              </div>

              {/* Privacy & Xinchuang Offline Isolation Switches */}
              <div className="space-y-2.5">
                <label className="flex items-start gap-3 p-3.5 rounded-xl border border-[var(--cb-border)] bg-[var(--cb-panel)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={agentConfig.schemaOnlyPrivacy}
                    onChange={(e) => saveAgentConfig({ schemaOnlyPrivacy: e.target.checked })}
                    className="mt-0.5 accent-brand-500"
                  />
                  <div>
                    <div className="text-xs font-semibold flex items-center gap-1.5">
                      <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
                      启用 Schema-Only 结构保护
                    </div>
                    <p className="text-[11px] text-[var(--cb-secondary)] mt-0.5">
                      限制工具返回的业务数据，并阻止通过 MCP 和 CLI 调用 Binlog 分析插件。发送前仍请核对敏感信息。
                    </p>
                  </div>
                </label>

                <label className="flex items-start gap-3 p-3.5 rounded-xl border border-rose-500/30 bg-rose-500/5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={agentConfig.offlineMode}
                    onChange={(e) => saveAgentConfig({ offlineMode: e.target.checked })}
                    className="mt-0.5 accent-rose-500"
                  />
                  <div>
                    <div className="text-xs font-semibold flex items-center gap-1.5 text-rose-500 dark:text-rose-300">
                      <WifiOff className="w-3.5 h-3.5" />
                      限制模型地址为本机或内网
                    </div>
                    <p className="text-[11px] text-[var(--cb-secondary)] mt-0.5">
                      启用后，主进程在发送模型请求前检查服务地址。可使用本机 Ollama 或内网兼容接口。
                    </p>
                  </div>
                </label>
              </div>

              {/* Xinchuang Environment Diagnostic Card */}
              <div className="p-4 rounded-xl border border-[var(--cb-border)] bg-[var(--cb-surface)]/40 space-y-2.5">
                <div className="text-xs font-semibold">当前运行环境</div>
                <div className="grid grid-cols-2 gap-2 text-[11px]">
                  <div className="p-2 rounded bg-[var(--cb-panel)] border border-[var(--cb-border)]">
                    <span className="text-[var(--cb-muted)]">操作系统: </span>
                    <span className="font-mono-code">{sysEnv?.osRelease || '-'}</span>
                  </div>
                  <div className="p-2 rounded bg-[var(--cb-panel)] border border-[var(--cb-border)]">
                    <span className="text-[var(--cb-muted)]">CPU 架构: </span>
                    <span className="font-mono-code">
                      {sysEnv?.platform}/{sysEnv?.arch}
                    </span>
                  </div>
                  <div className="p-2 rounded bg-[var(--cb-panel)] border border-[var(--cb-border)]">
                    <span className="text-[var(--cb-muted)]">凭据加密存储: </span>
                    <span className="text-emerald-500 dark:text-emerald-400">
                      {sysEnv?.encryptionBackend || 'AES-256-GCM'}
                    </span>
                  </div>
                  <div className="p-2 rounded bg-[var(--cb-panel)] border border-[var(--cb-border)]">
                    <span className="text-[var(--cb-muted)]">Electron / Node: </span>
                    <span className="font-mono-code">
                      {sysEnv?.electronVersion} / {sysEnv?.nodeVersion}
                    </span>
                  </div>
                </div>
                <div className="text-[11px] text-[var(--cb-secondary)] leading-relaxed pt-1">
                  已原生支持信创国产数据库：<strong className="text-[var(--cb-text)]">达梦 DM8、人大金仓 KingbaseES、openGauss / 华为高斯、OceanBase</strong>；
                  已配置银河麒麟 Kylin / 统信 UOS / openEuler 的 <code className="font-mono-code">.deb / .rpm</code>（x64 兆芯海光 &amp; arm64 鲲鹏飞腾）打包目标与离线 CJK 字体回退。
                </div>
              </div>
            </div>
          )}

          {tab === 'audit' && (
            <div className="flex-1 flex flex-col min-h-0 p-4 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--cb-secondary)]">
                  记录内置 Agent、外部 MCP 与 CLI 的每一次数据库查询、运维命令与审批决策
                </span>
                <button
                  onClick={async () => {
                    await getApi().agent.clearAuditLogs();
                    setAuditLogs([]);
                  }}
                  className="text-rose-400 hover:underline"
                >
                  清空审计日志
                </button>
              </div>
              <div className="flex-1 overflow-auto rounded-lg border border-[var(--cb-border)]">
                <table className="w-full border-collapse text-[11px]">
                  <thead className="sticky top-0 bg-[var(--cb-surface)] text-[var(--cb-secondary)]">
                    <tr>
                      <th className="px-2.5 py-1.5 text-left border-b border-[var(--cb-border)]">时间</th>
                      <th className="px-2.5 py-1.5 text-left border-b border-[var(--cb-border)]">工具</th>
                      <th className="px-2.5 py-1.5 text-left border-b border-[var(--cb-border)]">策略</th>
                      <th className="px-2.5 py-1.5 text-left border-b border-[var(--cb-border)]">摘要</th>
                      <th className="px-2.5 py-1.5 text-right border-b border-[var(--cb-border)]">耗时</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditLogs.map((log) => (
                      <tr key={log.id} className="border-b border-[var(--cb-border)]/60">
                        <td className="px-2.5 py-1.5 font-mono-code text-[var(--cb-muted)] whitespace-nowrap">
                          {new Date(log.timestamp).toLocaleTimeString()}
                        </td>
                        <td className="px-2.5 py-1.5 font-mono-code">{log.toolName}
                          {log.connectionName && <div className="text-[var(--cb-muted)] break-all">
                            {log.connectionName}{log.connectionId && ' · ' + log.connectionId}
                          </div>}
                        </td>
                        <td className="px-2.5 py-1.5">
                          <span
                            className={`px-1.5 py-0.2 rounded text-[10px] font-semibold ${
                              log.decision === 'approved'
                                ? 'bg-emerald-500/20 text-emerald-400'
                                : log.decision === 'rejected' || log.decision === 'blocked'
                                  ? 'bg-rose-500/20 text-rose-400'
                                  : 'bg-sky-500/15 text-sky-400'
                            }`}
                          >
                            {log.decision}
                          </span>
                        </td>
                        <td className="px-2.5 py-1.5 truncate max-w-xs">{log.summary}</td>
                        <td className="px-2.5 py-1.5 text-right font-mono-code text-[var(--cb-muted)]">
                          {log.durationMs}ms
                        </td>
                      </tr>
                    ))}
                    {auditLogs.length === 0 && (
                      <tr>
                        <td colSpan={5} className="py-10 text-center text-[var(--cb-muted)]">
                          暂无 Agent / MCP / CLI 审计记录
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
