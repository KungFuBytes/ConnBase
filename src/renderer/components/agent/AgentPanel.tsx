import { Button } from '../../design-system';
import React, { useEffect, useReducer, useRef, useState } from 'react';
import {
  ArrowLeft, ArrowUp, BarChart3, Check, Code2, CornerDownLeft, Database, FileSearch, History, Loader2,
  MessageSquare, PanelLeft, PanelRight, Plus, Search, Settings2, ShieldCheck, MessagesSquare,
  Square, Terminal, Trash2, X,
} from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import type { AgentConfig, AgentContextHint, AgentPermissionMode, AgentToolCallRecord } from '../../../shared/types/agent';
import { matchesAgentRecipient, matchesAgentTarget } from '../../../shared/utils/agentTargets';
import { ENV_META } from '../../../shared/types/connection';
import { formatError } from '../../../shared/utils/formatters';
import { requestForAnalysis } from '../../../shared/utils/binlogAnalysis';
import { isSqlDb } from '../../../shared/utils/sqlUtils';
import { getApi, isElectronAvailable } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { AgentTurn } from './AgentTurn';
import { AgentTargetPicker } from './AgentTargetPicker';
import { BinlogFacts, BinlogPreview } from './BinlogReview';
import {PanelReview,PanelSummary,panelMode,usePanelChat} from './PanelChat';
import { chatReducer, initialChat, messageHistory, newConversation, titleFor } from './agentSessions';
import './agentWorkspace.css';

interface AgentPanelProps {
  width: number;
  workspace?: boolean;
}

const examples = [
  { icon: Database, title: '表结构', prompt: '列出当前库的主要表、主键和外键。哪些表之间有明确的关联？' },
  { icon: Code2, title: 'SQL', prompt: '写一条只读 SQL，按天统计最近 7 天的记录数。先确认表名和时间字段。' },
  { icon: BarChart3, title: '趋势', prompt: '比较最近两周的数据变化。先和我确认统计口径，再画趋势图。' },
  { icon: Terminal, title: 'SSH', prompt: '用只读命令查看这台服务器的 CPU、内存和磁盘占用。' },
];

function endpoint(url?: string) {
  try { return new URL(url || '').origin; } catch { return ''; }
}

export const AgentPanel: React.FC<AgentPanelProps> = ({ width, workspace }) => {
  const agentConfig = useAppStore(s => s.agentConfig);
  const saveAgentConfig = useAppStore(s => s.saveAgentConfig);
  const settings = useAppStore(s => s.setAgentModalOpen);
  const panelOpen = useAppStore(s => s.agentPanelOpen);
  const navigate = useAppStore(s => s.navigate);
  const pendingPrompt = useAppStore(s => s.agentPendingPrompt);
  const consumePendingPrompt = useAppStore(s => s.consumeAgentPendingPrompt);
  const workTab = useAppStore(s => s.tabs.find(t => t.id === s.activeTabId));
  const connectorList = useAppStore(s=>s.plugins);
  const connections = useAppStore(s => s.connections);
  const selectedId = useAppStore(s => s.selectedConnectionId);
  const statuses = useAppStore(s => s.statuses);
  const connect = useAppStore(s => s.connect);
  const openTab = useAppStore(s => s.openTab);
  const pushToast = useAppStore(s => s.pushToast);

  const [state, dispatch] = useReducer(chatReducer, '', () => initialChat(uuidv4()));
  const [query, setQuery] = useState('');
  const [removeId, setRemoveId] = useState('');
  const [preview, setPreview] = useState(false);
  const [picking, setPicking] = useState(false);
  const grants = useRef(new Set<string>());
  const [drawer, setDrawer] = useState<'left' | 'right' | ''>('');
  const [configuring, setConfiguring] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const targetInput = useRef<HTMLSelectElement>(null);
  const request = useRef<string | null>(null);
  const { run, threads } = state;
  const active = threads.find(t => t.id === state.currentId)!;
  const { messages, context, draft, binlog, comparison, panel } = active;
  const invalidScope = !!comparison && (!comparison.grant || !matchesAgentRecipient(comparison.scope, agentConfig) ||
    comparison.scope.targets.some(t => !matchesAgentTarget(t, connections.find(c => c.id === t.connectionId), statuses[t.connectionId])));
  const visibleThreads = threads.filter(t => titleFor(t).toLowerCase().includes(query.trim().toLowerCase()));
  const target = connections.find(c => c.id === context?.connectionId);
  const missing = !!context?.connectionId && (!target || (!!context.dbType && target.type !== context.dbType) ||
    (context.connectionRevision !== undefined && context.connectionRevision !== target.updatedAt));
  const status = target && statuses[target.id]?.status;
  const disconnected = !!target && status !== 'connected';
  const workConnection = connections.find(c => c.id === (workTab?.connectionId || selectedId));
  const profile = agentConfig?.profiles.find(p => p.id === agentConfig.activeProfileId) || agentConfig?.profiles[0];
  const origin = endpoint(profile?.baseUrl);
  const missingModel = !origin || !profile?.model.trim() || (profile.kind === 'deepseek-builtin' && !profile.savedApiKey);
  const currentRun = run && threads.find(t => t.id === run.threadId);
  const pendingApproval = currentRun?.messages.at(-1)?.toolCalls?.some(t => t.status === 'awaiting-approval');
  const instructions = context ? [context.database, context.schema, context.table, context.collection,
    context.esIndex, context.redisDb != null ? 'db' + context.redisDb : '', context.sftpPath].filter(Boolean).join(' / ') : '';
  const setDraft = (draft: string) => dispatch({ kind: 'draft', draft });
  const resetNavigation = () => { setDrawer(''); setRemoveId(''); setPreview(false); setQuery(''); setPicking(false); };
  const {suggestions,release:releasePanel}=usePanelChat(source=>{
    resetNavigation();
    useAppStore.getState().toggleAgentPanel(true);
    dispatch({kind:'new',thread:{...newConversation(uuidv4(),undefined,source.prompt),panel:source}});
    if(source.send && !missingModel)setPreview(true);
  },id=>dispatch({kind:'expirePanel',id}));
  const blockedPanel=panel?.expired?'原面板已关闭或授权已变化，请从面板重新发起。':
    panel?.mode==='agent' && agentConfig?.schemaOnlyPrivacy?'结构保护已阻止插件计算，请使用仅快照模式。':'';
  const showSuggestions=!!suggestions && !messages.length && !binlog && !panel && !comparison && !draft && !context;

  function release(grant?: string) {
    if (!grant || !grants.current.delete(grant)) return;
    void getApi().agent.releaseTargets(grant).catch(() => {
      pushToast({ level: 'error', title: '未能撤销多连接授权，请锁定应用或退出。' });
    });
  }

  function revoke(grant: string) {
    release(grant);
    dispatch({ kind: 'revoke', grant });
  }

  useEffect(() => {
    // A later reconnect or switching the profile back must not silently restore a previous grant.
    for (const { comparison: binding } of threads) {
      if (binding?.grant && (!matchesAgentRecipient(binding.scope, agentConfig) ||
          binding.scope.targets.some(t => !matchesAgentTarget(t, connections.find(c => c.id === t.connectionId), statuses[t.connectionId])))) {
        revoke(binding.grant);
      }
    }
  }, [connections, statuses, agentConfig]);

  useEffect(() => {
    if (!isElectronAvailable()) return;
    const unsubscribe = getApi().agent.onStream(event => {
      if (event.runId !== request.current) return;
      if (event.type === 'done' || event.type === 'error') request.current = null;
      dispatch({ kind: 'stream', event });
      if (event.type === 'tool-approval' && !useAppStore.getState().agentPanelOpen) {
        pushToast({ level: 'warning', title: 'ConnBase AI 正在等待写入审批' });
      }
    });
    return () => {
      unsubscribe();
      if (request.current) void getApi().agent.abort(request.current).catch(() => {});
      for (const id of grants.current) release(id);
    };
  }, [pushToast]);

  useEffect(() => {
    // Every workbench handoff opens an isolated draft. Only explicit Send can start an IPC request.
    if (!pendingPrompt || pendingPrompt !== useAppStore.getState().agentPendingPrompt) return;
    consumePendingPrompt();
    dispatch({ kind: 'new', thread: newConversation(uuidv4(), pendingPrompt.context, pendingPrompt.text, pendingPrompt.binlog) });
    resetNavigation();
  }, [pendingPrompt, consumePendingPrompt]);

  useEffect(() => {
    if (panelOpen) composer.current?.focus();
    else resetNavigation();
  }, [panelOpen, active.id]);

  useEffect(() => {
    if (panelOpen) scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages, panelOpen]);

  useEffect(() => {
    if (!panelOpen || !drawer) return;
    function closeDrawer(e: KeyboardEvent) {
      if (e.key === 'Escape' && !useAppStore.getState().agentModalOpen) setDrawer('');
    }
    window.addEventListener('keydown', closeDrawer);
    return () => window.removeEventListener('keydown', closeDrawer);
  }, [drawer, panelOpen]);

  function chooseContext(id: string, fromTab = false) {
    if (currentRun === active) void stop();
    const c = connections.find(c => c.id === id);
    const tab = fromTab && c && workTab?.connectionId === c.id ? workTab : undefined;
    const context: AgentContextHint | undefined = c ? {
      connectionId: c.id, connectionRevision: c.updatedAt, connectionName: c.name, dbType: c.type,
      database: tab?.database || c.database, schema: tab?.schema, table: tab?.table,
      collection: tab?.collection, esIndex: tab?.esIndex,
      redisDb: c.type === 'redis' ? tab?.redisDb ?? c.redisDb : undefined, sftpPath: tab?.sftpInitialPath,
    } : undefined;
    dispatch({ kind: 'context', context, id: uuidv4() });
    resetNavigation();
  }

  function selectThread(id: string) {
    dispatch({ kind: 'select', id });
    resetNavigation();
  }

  async function updateConfig(patch: Partial<AgentConfig>) {
    setConfiguring(true);
    try { await saveAgentConfig(patch); }
    catch (error) { pushToast({ level: 'error', title: '模型设置未保存', detail: formatError(error) }); }
    finally { setConfiguring(false); }
  }

  function finishWithError(runId: string, message: string) {
    if (request.current !== runId) return;
    request.current = null;
    dispatch({ kind: 'stream', event: { type: 'error', runId, message } });
  }

  async function send(confirmed = false) {
    if (!panelOpen || !draft.trim() || run || request.current || blockedPanel || configuring) return;
    if (brokenConnection) { setDrawer('right'); return; }
    if (missingModel || !profile) { settings(true, 'models'); return; }
    if ((panel || binlog || comparison) && (!confirmed || !preview)) { setPreview(true); return; }
    const runId = uuidv4();
    request.current = runId;
    dispatch({ kind: 'start', runId, assistantId: uuidv4(), userId: uuidv4(), at: new Date().toISOString() });
    setPreview(false);
    try {
      await getApi().agent.run(panel ? {
        runId, messages:messageHistory(active), panel:{id:panel.id,
          recipient:{id:profile.id,kind:profile.kind,baseUrl:profile.baseUrl,model:profile.model},
          offlineMode:!!agentConfig?.offlineMode,schemaOnlyPrivacy:!!agentConfig?.schemaOnlyPrivacy},
      } : binlog ? requestForAnalysis(runId, profile, binlog, draft) : comparison ? {
        runId, messages: messageHistory(active), readGrant: comparison.grant,
      } : {
        runId, messages: messageHistory(active), context, profileId: profile.id,
        permissionMode: agentConfig?.permissionMode, schemaOnlyPrivacy: agentConfig?.schemaOnlyPrivacy,
      });
    } catch (error) {
      finishWithError(runId, formatError(error));
    }
  }

  async function stop() {
    if (!run) return;
    try {
      await getApi().agent.abort(run.id);
      finishWithError(run.id, '已停止本次任务');
    } catch (error) {
      pushToast({ level: 'error', title: '停止任务失败', detail: formatError(error) });
    }
  }

  function openSqlInWorkbench(sql: string) {
    if (!target || missing || disconnected || !isSqlDb(target.type)) {
      pushToast({ level: 'warning', title: '当前会话未关联在线 SQL 连接，请复制代码到目标编辑器' });
      return;
    }
    openTab({
      kind: 'sql-query', title: 'AI SQL · ' + target.name, connectionId: target.id, dbType: target.type,
      database: context?.database || target.database, initialSql: sql,
    }, false);
    navigate('workbench');
  }

  function openEvidence(call: AgentToolCallRecord) {
    const { connectionId, evidence } = call;
    if (!connectionId || !evidence?.sql) return;
    const c = connections.find(c => c.id === connectionId);
    if (!c || !isSqlDb(c.type) || !matchesAgentTarget({ connectionId, ...evidence }, c, statuses[connectionId]) ||
        (comparison ? !comparison.scope.targets.some(t => t.connectionId === connectionId) : connectionId !== target?.id)) {
      pushToast({ level: 'warning', title: '证据来源已断开或变化，请重新查询。' });
      return;
    }
    openTab({
      kind: 'sql-query', title: '证据 ' + evidence.number + ' · ' + c.name, connectionId, dbType: c.type,
      database: evidence.database, initialSql: evidence.sql,
    }, false);
    navigate('workbench');
  }

  const preferences = () => settings(true, 'models');
  const newChat = () => {
    dispatch({ kind: 'new', thread: newConversation(uuidv4()) });
    resetNavigation();
  };
  const brokenConnection = missing || disconnected || invalidScope;
  const comparisonTitle = comparison && comparison.scope.targets.length + ' 个连接 · 只读';
  const retryText = messages.at(-1)?.error ? messages.at(-2)?.content : '';
  const placeholder = panel ? '围绕本次快照提问…' : binlog ? '继续询问本次统计，问题中请勿包含敏感数据…' :
    !workspace ? '向 ConnBase AI 提问' : '输入问题，或从工作台带入 SQL 和分析摘要…';

  return (
    <section aria-label="ConnBase AI" className="cbai" style={workspace ? undefined : { width }}>
      <div className="cbai-top" inert={preview}>
        <Button variant="ghost" className="cbai-square cbai-fold-left" aria-label="会话列表" onClick={() => setDrawer('left')}><PanelLeft /></Button>
        <div className="cbai-name"><MessagesSquare /> ConnBase AI</div>
        <span className="cbai-title">{titleFor(active)}</span>
        <Button variant="ghost" onClick={preferences} title="大模型配置"><Settings2 /><span>大模型配置</span></Button>
        <Button variant="ghost" className="cbai-square cbai-fold-right" aria-label="任务上下文" onClick={() => setDrawer('right')}><PanelRight /></Button>
        <Button variant="ghost" className="cbai-back" onClick={() => navigate('workbench')} title="返回工作台"><ArrowLeft />返回工作台</Button>
      </div>

      <div className="cbai-layout" inert={preview}>
        {drawer && <button aria-label="收起侧栏" className="cbai-scrim" onClick={() => setDrawer('')} />}
        <aside className={'cbai-history' + (drawer === 'left' ? ' cbai-drawer' : '')}>
          <Button variant="primary" className="cbai-new" onClick={newChat}><Plus />新对话</Button>
          <label className="cbai-search"><Search /><input placeholder="搜索会话" aria-label="搜索会话" value={query} onChange={e => setQuery(e.target.value)} /></label>
          <div className="cbai-section">本次会话 <span>{threads.length}</span></div>
          <div className="cbai-list">
            {visibleThreads.map(t => (
              <div key={t.id} className={'cbai-thread' + (t === active ? ' is-current' : '')}>
                {removeId === t.id ? (
                  <div className="cbai-confirm">
                    删除对话？
                    <button onClick={() => { if(t.panel)releasePanel(t.panel.id); release(t.comparison?.grant); dispatch({ kind: 'delete', id: t.id, fallbackId: uuidv4() }); setRemoveId(''); }}>删除</button>
                    <button onClick={() => setRemoveId('')}>取消</button>
                  </div>
                ) : <>
                  <button className="cbai-thread-link" title={titleFor(t)} onClick={() => selectThread(t.id)}>
                    {t === currentRun ? <Loader2 className="animate-spin" /> : <MessageSquare />}
                    <span>{titleFor(t)}<small>{t.panel ? t.panel.name : t.binlog ? '脱敏统计' : t.comparison ? t.comparison.scope.targets.length + ' 个连接 · 只读' : t.context?.connectionName || '无连接'}{t.draft.trim() ? ' · 草稿' : ''}</small></span>
                  </button>
                  {t !== currentRun && <Button aria-label={'删除对话 ' + titleFor(t)} variant="ghost" className="cbai-square" onClick={() => setRemoveId(t.id)}><Trash2 /></Button>}
                </>}
              </div>
            ))}
            {!visibleThreads.length && <p className="cbai-muted">没有匹配的对话</p>}
          </div>
          <div className="cbai-muted">退出应用后清空对话</div>
          <Button variant="ghost" onClick={() => settings(true, 'audit')}><History />工具调用记录</Button>
          <Button variant="ghost" onClick={() => settings(true, 'mcp')}><Terminal />MCP 与 CLI</Button>
        </aside>

        <div className="cbai-center">
          <div ref={scrollRef} className="cbai-scroll">
            {binlog && <BinlogFacts source={binlog}/>}
            {showSuggestions && suggestions}
            {!messages.length && !panel && !binlog && !showSuggestions && <div className="cbai-start">
              {draft ? <p>发送前请核对模型、连接和问题内容。</p> : <>
                <h1>提问示例</h1>
                <div className="cbai-prompts">
                  {examples.map(({ icon: Icon, title, prompt }) => (
                    <button key={title} onClick={() => { setDraft(prompt); composer.current?.focus(); }}>
                      <Icon aria-hidden="true"/><span>{title}</span>{prompt}<CornerDownLeft aria-hidden="true"/>
                    </button>
                  ))}
                </div>
              </>}
            </div>}
            <div className="cbai-turns">
              {panel && <PanelSummary thread={active} preview={()=>setPreview(true)}/>}
              {threads.filter(t => t === active || (pendingApproval && t === currentRun)).map(t => (
                <div key={t.id} hidden={t !== active}>
                  {t.messages.map(m => <AgentTurn key={m.id} msg={m} source={t.binlog} openEvidence={openEvidence}
                    openSqlInWorkbench={t.panel || t.comparison ? undefined : openSqlInWorkbench} />)}
                </div>
              ))}
              {retryText && !draft && <Button variant="ghost" onClick={() => setDraft(retryText)}>重新编辑问题</Button>}
            </div>
          </div>
          <div className="cbai-composer">
            {suggestions && !showSuggestions && <details className="cbai-other-prompts" key={active.id}>
              <summary>当前面板的推荐问题</summary>{suggestions}
            </details>}
            {blockedPanel && <p className="cbai-muted" role="status">{blockedPanel}</p>}
            {run && currentRun !== active && <button className="cbai-attention" onClick={() => selectThread(run.threadId)}>
              <Loader2 className="animate-spin" />{pendingApproval ? '另一对话等待审批' : '另一对话正在执行'} · 返回查看
            </button>}
            {invalidScope && <button className="cbai-attention" disabled={!!run} onClick={() => setPicking(true)}>
              授权已失效，重新授权并新开对话
            </button>}
            {!comparison && brokenConnection && <button className="cbai-attention" disabled={status === 'connecting'} onClick={() => {
              if (missing) chooseContext('');
              else if (target) void connect(target.id);
            }}>
              <Database />{missing ? '原连接不可用，移除引用' : status === 'connecting' ? '正在连接…' : '连接已断开，点击重连'}
            </button>}
            {missingModel && <button className="cbai-attention" onClick={preferences}><Settings2 />
              {profile?.kind === 'deepseek-builtin' ? '为 ' + profile.model + ' 填写 API Key，或选择其他模型' : '配置可用模型后即可发送'}
            </button>}
            <div className="cbai-entry">
              <textarea ref={composer} rows={3} maxLength={panel?32000:undefined} aria-label="消息草稿" value={draft} placeholder={placeholder}
                onChange={e => setDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !e.repeat) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <div className="cbai-actions">
                <Button variant="ghost" className="cbai-context" onClick={() => {
                  if(panel){setPreview(true);return;}
                  if (!targetInput.current?.offsetWidth) setDrawer('right');
                  else targetInput.current.focus();
                }}><Database /><span>{panel ? '面板快照' : binlog ? '仅脱敏统计' : comparisonTitle || target?.name || '无连接'}</span></Button>
                <Button variant="ghost" className="cbai-profile" onClick={preferences}><MessagesSquare /><span>{profile?.model || '选择模型'}</span></Button>
                {!panel && !binlog && !comparison && <Button variant="ghost" title="提交预览" onClick={() => setPreview(true)}><FileSearch />预览</Button>}
                {currentRun === active
                  ? <Button variant="danger" onClick={stop}><Square />停止</Button>
                  : <Button variant="primary" disabled={!draft.trim() || !!run || !!blockedPanel || configuring || brokenConnection || missingModel} onClick={() => void send()}>
                    {panel || binlog || comparison ? <><FileSearch />预览并发送</> : <><ArrowUp />发送</>}</Button>}
              </div>
            </div>
            <div className="cbai-help"><span>{panel ? panelMode(panel) : binlog ? '每次仅带入脱敏统计和当前问题 · 工具已禁用' : comparisonTitle || (agentConfig?.permissionMode === 'auto' ? 'Auto · 非生产写入自动执行' : agentConfig?.permissionMode === 'ask' ? 'Ask · 只读' : 'Agent · 写入需审批')}</span>Shift + Enter 换行</div>
          </div>
        </div>

        <aside className={'cbai-options' + (drawer === 'right' ? ' cbai-drawer' : '')}>
          <h2>任务上下文</h2>
          {panel ? <div className="cbai-binding">
            <div><MessagesSquare />{panel.name}</div>
            <p>{panel.toolId}{panel.viewId && ' / '+panel.viewId}</p>
            <p>{panelMode(panel)}</p>
          </div> : comparison ? <div className="cbai-binding">
            <div><Database />{comparisonTitle}</div>
            {comparison.labels.map(label => <p key={label}>{label}</p>)}
            {comparison.grant && <button className="cbai-link" onClick={() => revoke(comparison.grant)}>撤销授权</button>}
          </div> : <label className="cbai-setting">关联连接
            <select ref={targetInput} aria-label="关联连接" value={context?.connectionId || ''} onChange={e => chooseContext(e.target.value)}>
              <option value="">无连接 · 仅对话</option>
              {missing && <option disabled value={context?.connectionId}>原连接不可用</option>}
              {connections.map(c => <option value={c.id} key={c.id}>{c.name} · {connectorList.find(p=>p.id===c.connectorId)?.name ?? c.type} · {ENV_META[c.env].label} · {c.id}</option>)}
            </select>
          </label>}
          {!panel && !binlog && <button className="cbai-link" disabled={!!run || configuring}
            onClick={() => missingModel ? preferences() : setPicking(true)}>
            {comparison ? '重新选择并新开对话' : '多连接只读分析'}
          </button>}
          {target && !missing ? (
            <div className="cbai-binding">
              <div><Database />{connectorList.find(p=>p.id===target.connectorId)?.name ?? target.type}<small style={{ color: ENV_META[target.env].color }}>{ENV_META[target.env].label}</small></div>
              <p>{disconnected ? '离线' : '已连接'}{target.readOnly ? ' · 只读' : ''}{instructions ? ' · ' + instructions : ''}</p>
              <button className="cbai-link" onClick={() => chooseContext('')}>移除引用</button>
            </div>
          ) : !panel && !binlog && !comparison && !missing && workConnection ? (
            <button className="cbai-link" onClick={() => chooseContext(workConnection.id, true)}>引用工作台 · {workConnection.name}</button>
          ) : null}
          <p className="cbai-muted">
            {panel ? '快照固定于本次会话。关闭原面板或撤权会停止访问。' : comparison ? invalidScope ? '已停止访问数据库，原始记录保留在本机。' : '当前授权仅用于本对话。删除对话会撤销授权。' : binlog ? '日志分析仅使用本机统计快照。关联连接会新开对话，当前结果和草稿保留。' :
              messages.length ? '切换连接会新开对话，原对话和草稿保留。' :
              context ? '工具仅可访问选中的连接。请核对问题中的敏感信息。' : '不引用连接时，模型无法调用数据库和服务器工具。'}
          </p>
          <hr />
          <label className="cbai-setting">当前模型
            <select aria-label="当前模型" value={profile?.id || ''} disabled={configuring || !!run}
              onChange={e => updateConfig({ activeProfileId: e.target.value })}>
              {agentConfig?.profiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <p className="cbai-muted">{origin || '请检查服务地址'}</p>
          {!panel && !binlog && !comparison && <label className="cbai-setting">执行模式
            <select aria-label="执行模式" value={agentConfig?.permissionMode || 'agent'} disabled={configuring || !!run}
              onChange={e => updateConfig({ permissionMode: e.target.value as AgentPermissionMode })}>
              <option value="ask">Ask · 只读</option>
              <option value="agent">Agent · 写入审批</option>
              <option value="auto">Auto · 非生产自动执行</option>
            </select>
          </label>}
          <div className="cbai-privacy">
            <Button variant="ghost" onClick={() => settings(true, 'xinchuang')}><ShieldCheck />权限与隐私</Button>
            <p>{binlog ? '不会自动附带连接、库表名或日志原文。' : agentConfig?.schemaOnlyPrivacy ? '已启用结构保护' : '工具结果可能包含业务数据'}</p>
            <p>{agentConfig?.offlineMode ? '仅允许本机及内网模型' : '允许使用在线模型'}</p>
          </div>
          <Button variant="primary" className="cbai-drawer-close" onClick={() => setDrawer('')}><Check />完成</Button>
        </aside>
      </div>

      {picking && panelOpen && <AgentTargetPicker onClose={() => setPicking(false)} onAuthorized={binding => {
        grants.current.add(binding.grant);
        dispatch({ kind: 'compare', comparison: binding, id: uuidv4() });
        resetNavigation();
      }}/>}
      {preview && panelOpen && <div className="cbai-overlay" onMouseDown={e => { if (e.target === e.currentTarget) setPreview(false); }}>
        <section role="dialog" aria-label="提交预览" aria-modal="true" className="cbai-preview" onKeyDown={e => {
          if (e.key === 'Escape') setPreview(false);
        }}>
          <div className="cbai-top"><h2>提交预览</h2><Button autoFocus variant="ghost" className="cbai-square" aria-label="关闭预览" onClick={() => setPreview(false)}><X /></Button></div>
          <div className="cbai-preview-body">
            <h3>接收模型</h3>
            <p>{profile?.model} · {origin || '未配置'}</p>
            {binlog ? <BinlogPreview source={binlog} question={draft}/> : <>
            {panel ? <PanelReview panel={panel}/> : <>
            <h3>关联连接</h3>
            {comparison ? <>
              {comparison.labels.map(label => <p key={label}>{label}</p>)}
              <p className="cbai-muted">只读 · 模型将收到上列连接信息、本次问题、近期对话和工具结果。
                {comparison.scope.schemaOnlyPrivacy ? '已启用结构保护。' : '结果可能含业务数据。'}</p>
            </> : <>
            <p>{context ? [context.connectionName, context.dbType, instructions].filter(Boolean).join(' · ') : '无连接'}</p>
            <p className="cbai-muted">{context ? '将附带连接标识、名称和对象信息。模型后续可能收到工具结果。' : '仅对话，不附带连接列表。'}请检查草稿和近期对话中的敏感内容。</p>
            </>}
            </>}
            <h3>发送内容</h3>
            {messageHistory(active).map((item, index, all) => (
              <div key={index}>
                <small>{index === all.length - 1 ? '当前草稿' : item.role === 'assistant' ? 'ConnBase AI' : '我'}</small>
                <pre>{item.content || '尚未输入问题'}</pre>
              </div>
            ))}</>}
          </div>
          <div className="cbai-actions">
            <Button variant="ghost" onClick={() => setPreview(false)}>返回编辑</Button>
            {blockedPanel && <span role="status">{blockedPanel}</span>}
            <Button variant="primary" disabled={!draft.trim() || !!run || !!blockedPanel || configuring || brokenConnection || missingModel} onClick={() => void send(true)}>确认发送</Button>
          </div>
        </section>
      </div>}
    </section>
  );
};
