import {fileTab,defaultFiles} from '../workbench/fileTab';
import {connectionColor} from '../../../shared/utils/connectionEdits';
import { isBinlogTool, boundToolsFor, connectorFor, enabledConnectors, providesBinlog } from '../../../shared/plugins/catalog';
import React, { useState } from 'react';
import {
  Bookmark,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Database,
  Download,
  Edit3,
  Folder,
  FolderPlus,
  Loader2,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  Unplug,
  Upload,
} from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import { ENV_META, type ConnectionConfig } from '../../../shared/types/connection';
import { DEFAULT_GROUPS, isLabelName, labelKey } from '../../../shared/utils/connectionLabels';
import { formatDuration, formatError } from '../../../shared/utils/formatters';
import { isSqlDb } from '../../../shared/utils/sqlUtils';
import { Button, Field, Input } from '../../design-system';
import { useAppStore } from '../../store/useAppStore';
import { DbIcon } from '../common/DbIcon';
import { ConnectionTags } from '../common/ConnectionTags';
import { filterConnections, searchable } from '../common/connectionSearch';
import { ConnectionTools } from '../tools/ToolCenter';
import { ConnectionBindingDialog } from '../tools/ConnectionBindingDialog';
import { ObjectTree } from './ObjectTree';
import { CopiedTableBar } from './ObjectTransfer';
import { TransferRecoveryDialog } from '../workbench/TransferRecoveryDialog';

interface SidebarProps {
  width: number;
}

export const Sidebar: React.FC<SidebarProps> = ({ width }) => {
  const sidebarTab = useAppStore((s) => s.sidebarTab);
  const setSidebarTab = useAppStore((s) => s.setSidebarTab);
  const connections = useAppStore((s) => s.connections);
  const groups = useAppStore((s) => s.groups);
  const statuses = useAppStore((s) => s.statuses);
  const selectedConnectionId = useAppStore((s) => s.selectedConnectionId);
  const selectConnection = useAppStore((s) => s.selectConnection);
  const connect = useAppStore((s) => s.connect);
  const disconnect = useAppStore((s) => s.disconnect);
  const refreshSchema = useAppStore((s) => s.refreshSchema);
  const deleteConnection = useAppStore((s) => s.deleteConnection);
  const duplicateConnection = useAppStore((s) => s.duplicateConnection);
  const exportConnections = useAppStore((s) => s.exportConnections);
  const importConnections = useAppStore((s) => s.importConnections);
  const saveGroup = useAppStore((s) => s.saveGroup);
  const openConnectionModal = useAppStore((s) => s.openConnectionModal);
  const plugins = useAppStore(s => s.plugins);
  const hasBinlog = plugins.some(p => p.kind === 'tool' && isBinlogTool(p) && p.available);
  const inactiveBinlog = plugins.find(p => p.id === 'tools.binlog' && p.kind === 'tool' && isBinlogTool(p))
    ?? plugins.find(p => p.kind === 'tool' && isBinlogTool(p));
  const resolveDependency = useAppStore(s => s.resolveDependency);
  const connectors = enabledConnectors(plugins);
  const canCreate = connectors.length > 0 || plugins.some(p => p.kind === 'protocol' && p.available);
  const navigate = useAppStore(s => s.navigate);
  const openBinlog = useAppStore(s => s.openBinlog);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [reviewId,setReviewId] = useState<string>();
  const openTab = useAppStore((s) => s.openTab);
  const sqlTrees = useAppStore((s) => s.sqlTrees);
  const history = useAppStore((s) => s.history);
  const [recoverTransfers, setRecoverTransfers] = useState(false);
  const clearHistory = useAppStore((s) => s.clearHistory);
  const snippets = useAppStore((s) => s.snippets);
  const deleteSnippet = useAppStore((s) => s.deleteSnippet);

  const [filter, setFilter] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [collapsedResults, setCollapsedResults] = useState<Record<string, boolean>>({});
  const [expandedConns, setExpandedConns] = useState<Record<string, boolean>>({});
  const [addingGroup, setAddingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [groupError, setGroupError] = useState('');
  const [savingGroup, setSavingGroup] = useState(false);

  const handleToggleConnection = async (conn: ConnectionConfig) => {
    if (!connectorFor(plugins,conn)?.available) return navigate('extensions');
    selectConnection(conn.id);
    const status = statuses[conn.id]?.status;
    if (status !== 'connected') {
      const ok = await connect(conn.id);
      if (ok) {
        setExpandedConns((prev) => ({ ...prev, [conn.id]: true }));
        if (conn.type === 'ssh') {
          openTab(
            {
              kind: 'ssh-sftp',
              title: `SSH+SFTP · ${conn.name}`,
              connectionId: conn.id,
              dbType: 'ssh',
              sftpInitialPath: conn.sftpHomePath || '~',
            },
            true
          );
        }
      }
    } else {
      setExpandedConns((prev) => ({ ...prev, [conn.id]: !(prev[conn.id] ?? true) }));
    }
  };

  const closeNewGroup = () => {
    setNewGroupName('');
    setGroupError('');
    setAddingGroup(false);
  };

  const handleAddGroup = async () => {
    if (savingGroup) return;
    const trimmed = newGroupName.trim();
    if (!trimmed) return setGroupError('请输入分组名称。');
    if (!isLabelName(newGroupName)) return setGroupError('请移除名称中的控制字符。');
    const existing = groups.find(g => labelKey(g.name) === labelKey(trimmed));
    if (existing) return setGroupError(`分组「${existing.name}」已存在，可在连接设置中直接选择。`);
    setSavingGroup(true);
    try {
      await saveGroup({ id: uuidv4(), name: trimmed, color: '#818CF8', order: groups.length });
      setFilter('');
      closeNewGroup();
    } catch (error) {
      setGroupError(formatError(error));
    } finally {
      setSavingGroup(false);
    }
  };

  const renderConnectionNode = (conn: ConnectionConfig) => {
    const status = statuses[conn.id]?.status;
    const plugin = connectorFor(plugins,conn);
    const files=defaultFiles(conn,plugins);
    const available = !!plugin?.available;
    const hasTools = (hasBinlog && providesBinlog(plugin)) || boundToolsFor(plugins,conn).length>0;
    const isConnected = available && status === 'connected';
    const isConnecting = status === 'connecting';
    const isExpanded = isConnected && (expandedConns[conn.id] ?? true);
    const isSelected = selectedConnectionId === conn.id;

    return (
      <div key={conn.id} className="select-none">
        <div
          title={available ? [conn.name, plugin?.name, conn.tags?.join('、'), ENV_META[conn.env].label].filter(Boolean).join(' · ') : (plugin?.reason ?? '缺少原连接器') + '，点击管理插件'}
          onContextMenu={hasTools ? e => {
            e.preventDefault();
            setMenu({ id: conn.id, x: e.clientX, y: e.clientY });
          } : undefined}
          onClick={() => handleToggleConnection(conn)}
          className={`group flex items-center gap-1.5 px-2 py-1.5 rounded-md cursor-pointer transition-colors ${
            isSelected
              ? 'bg-[var(--cb-active)] text-[var(--cb-text)]'
              : 'hover:bg-[var(--cb-hover)] text-[var(--cb-text)]'
          }`}
        >
          {isConnecting ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400 shrink-0" />
          ) : isExpanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-[var(--cb-muted)] shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-[var(--cb-muted)] shrink-0" />
          )}

          <div className="relative shrink-0">
            <DbIcon type={conn.type} size={16} />
            <span
              className={`absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full ring-1 ring-[var(--cb-sidebar)] ${
                isConnected
                  ? 'bg-emerald-400'
                  : status === 'error'
                    ? 'bg-rose-400'
                    : 'bg-slate-600'
              }`}
            />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              {conn.color && connectionColor(conn.color) && <span className="shrink-0 size-2 rounded-sm"
                title={'标记颜色 '+conn.color} style={{backgroundColor:conn.color}}/>}
              <span className="text-xs font-medium truncate" title={conn.note || conn.name}>{conn.name}</span>
              {!available && <span className="text-[10px] shrink-0 text-amber-500">{plugin ? '已停用' : '缺少插件'}</span>}
              {conn.env !== 'local' && <span
                className="text-[length:var(--cb-font-xs)] px-1 rounded font-semibold shrink-0"
                style={{
                  color: ENV_META[conn.env].color,
                  backgroundColor: ENV_META[conn.env].bg,
                }}
              >
                {ENV_META[conn.env].label}
              </span>}
            </div>
            {q && labelMatch && <ConnectionTags tags={conn.tags} />}
          </div>

          {/* Hover quick actions */}
          <div className="hidden group-hover:flex items-center gap-0.5 shrink-0">
            {isConnected ? (
              <>
                <button
                  title={files?'浏览文件':isSqlDb(conn.type) ? '新建 SQL 查询' : '打开终端 / 浏览器'}
                  onClick={(e) => {
                    e.stopPropagation();
                    if(files)openTab(fileTab(conn,files));
                    else if (isSqlDb(conn.type)) {
                      openTab(
                        {
                          kind: 'sql-query',
                          title: `查询 · ${conn.name}`,
                          connectionId: conn.id,
                          dbType: conn.type,
                          database: sqlTrees[conn.id]?.databases[0]?.name || conn.database,
                          initialSql: '',
                        },
                        false
                      );
                    } else if (conn.type === 'redis') {
                      openTab(
                        {
                          kind: 'terminal',
                          title: `Redis CLI · ${conn.name}`,
                          connectionId: conn.id,
                          dbType: 'redis',
                          redisDb: conn.redisDb ?? 0,
                        },
                        false
                      );
                    } else if (conn.type === 'ssh') {
                      openTab(
                        {
                          kind: 'ssh-terminal',
                          title: `SSH · ${conn.name}`,
                          connectionId: conn.id,
                          dbType: 'ssh',
                        },
                        false
                      );
                    } else if (conn.type === 'elasticsearch') {
                      openTab(
                        {
                          kind: 'terminal',
                          title: `ES Console · ${conn.name}`,
                          connectionId: conn.id,
                          dbType: 'elasticsearch',
                        },
                        false
                      );
                    } else {
                      openTab(
                        {
                          kind: 'terminal',
                          title: `Mongo Shell · ${conn.name}`,
                          connectionId: conn.id,
                          dbType: 'mongodb',
                          database: conn.database || 'admin',
                        },
                        false
                      );
                    }
                  }}
                  className="p-1 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-sky-400"
                >
                  {files?<Folder size={13}/>:isSqlDb(conn.type) ? (
                    <Code2 className="w-3 h-3" />
                  ) : (
                    <Terminal className="w-3 h-3" />
                  )}
                </button>
                {!files && <button
                  title="刷新对象树"
                  onClick={(e) => {
                    e.stopPropagation();
                    refreshSchema(conn.id);
                  }}
                  className="p-1 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-emerald-400"
                >
                  <RefreshCw className="w-3 h-3" />
                </button>}
                <button
                  title="断开连接"
                  onClick={(e) => {
                    e.stopPropagation();
                    disconnect(conn.id);
                  }}
                  className="p-1 rounded hover:bg-rose-500/20 text-[var(--cb-secondary)] hover:text-rose-400"
                >
                  <Unplug className="w-3 h-3" />
                </button>
              </>
            ) : (
              <button
                title={available ? '连接' : '管理插件'}
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleConnection(conn);
                }}
                className="p-1 rounded hover:bg-emerald-500/20 text-[var(--cb-secondary)] hover:text-emerald-400"
              >
                <PlugZap className="w-3 h-3" />
              </button>
            )}
            <button
              disabled={!connectors.some(p => p.driver === conn.type)}
              title="编辑连接"
              onClick={(e) => {
                e.stopPropagation();
                openConnectionModal(conn);
              }}
              className="p-1 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-[var(--cb-text)]"
            >
              <Edit3 className="w-3 h-3" />
            </button>
            <button
              disabled={!available}
              title="克隆连接"
              onClick={(e) => {
                e.stopPropagation();
                duplicateConnection(conn);
              }}
              className="p-1 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-cyan-400"
            >
              <Copy className="w-3 h-3" />
            </button>
            <button
              title="删除连接"
              onClick={(e) => {
                e.stopPropagation();
                if (confirm(`确定要删除连接「${conn.name}」吗？`)) {
                  deleteConnection(conn.id);
                }
              }}
              className="p-1 rounded hover:bg-rose-500/20 text-[var(--cb-secondary)] hover:text-rose-400"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </div>
        </div>

        {hasTools && menu?.id === conn.id && (
          <ConnectionTools connectionId={conn.id} menu={menu} close={() => setMenu(null)}
            review={isConnected ? setReviewId : undefined} />
        )}
        {hasTools && isExpanded && <ConnectionTools connectionId={conn.id} review={setReviewId} />}
        {isExpanded && providesBinlog(plugin) && !hasBinlog && <div className="ct-tree">
          <button className="ct-link" onClick={() => {
            const toolId = inactiveBinlog?.id ?? 'tools.binlog';
            resolveDependency({
              id:toolId,taskName:'查看 MySQL 变更事件',binlog:{connectionId:conn.id,toolId},
              reason:'使用已连接的 MySQL 会话，无需重新填写凭据。',
            });
          }}><Plus/>{inactiveBinlog ? '检查 Binlog 工具' : '导入 Binlog 工具'}</button>
        </div>}
        {isExpanded && plugin?.profile.filesystems?.filter(f=>f.scope==='connection').map(provider=>
          <div className="ct-tree" key={provider.id}>
            <button className="ct-link" title={provider.label+' · '+provider.rootUri}
              onClick={()=>openTab(fileTab(conn,provider))}><Folder size={15}/><span className="truncate">{provider.label}</span></button>
          </div>)}
        {isExpanded && !files && <ObjectTree connection={conn} filter={objectFilter} />}
      </div>
    );
  };

  const { matches, labelMatch, query: q } = filterConnections(connections, groups, filter);
  // Keep connected entries during object search. Group/tag matches reveal whole connections.
  const objectFilter = labelMatch ? '' : filter;
  const matched = new Set(matches);
  const filteredConns = objectFilter
    ? connections.filter(c => matched.has(c) || statuses[c.id]?.status === 'connected')
    : matches;
  const byGroup = new Map<string, ConnectionConfig[]>(groups.map(g => [g.id, []]));
  const ungrouped: ConnectionConfig[] = [];
  for (const connection of filteredConns) {
    const members = connection.groupId ? byGroup.get(connection.groupId) : undefined;
    (members ?? ungrouped).push(connection);
  }
  const visibleGroups = groups.filter(g => byGroup.get(g.id)?.length ||
    (!DEFAULT_GROUPS.some(d => d.id === g.id) && (!q || searchable(g.name).includes(q))));
  const collapsed = q ? collapsedResults : collapsedGroups;
  const setCollapsed = q ? setCollapsedResults : setCollapsedGroups;

  return (
    <aside className="cb-sidebar flex h-full shrink-0 border-r border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
      <div className="cb-rail">
        <button aria-pressed={sidebarTab === 'explorer'} onClick={() => setSidebarTab('explorer')} title="连接与对象浏览器"><Database /></button>
        <button aria-pressed={sidebarTab === 'history'} onClick={() => setSidebarTab('history')} title="查询与工具历史"><Clock /></button>
        <button aria-pressed={sidebarTab === 'snippets'} onClick={() => setSidebarTab('snippets')} title="收藏查询片段"><Bookmark /></button>
        <div className="flex-1" />
        <button onClick={importConnections} title="导入连接配置"><Upload /></button>
        <button onClick={exportConnections} title="导出连接配置（脱敏 JSON）" disabled={!connections.length}><Download /></button>
      </div>
      {/* Main Drawer */}
      <div style={{ width }} className="flex flex-col h-full min-w-0">
        {sidebarTab === 'explorer' && (
          <>
            <div className="cb-explorer-head">
              <div className="flex items-center justify-between">
                <span className="cb-explorer-name">
                  数据源
                </span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => addingGroup ? closeNewGroup() : setAddingGroup(true)}
                    aria-expanded={addingGroup}
                    disabled={savingGroup}
                    title="新建连接分组"
                    className="p-1 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)] hover:text-[var(--cb-text)]"
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => openConnectionModal(null)}
                    title="新建连接"
                    className="p-1 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)] hover:text-[var(--cb-accent)]"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {addingGroup && (
                <Field className="mt-2" label="分组名称 *" error={groupError}>
                  <div className="flex items-center gap-1">
                    <Input
                      size="sm" autoFocus required readOnly={savingGroup}
                      value={newGroupName}
                      onChange={e => { setNewGroupName(e.target.value); setGroupError(''); }}
                      onKeyDown={e => {
                        if (savingGroup || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                        if (e.key === 'Enter') void handleAddGroup();
                        if (e.key === 'Escape') closeNewGroup();
                      }}
                    />
                    <Button size="sm" onClick={handleAddGroup} busy={savingGroup}>添加</Button>
                  </div>
                </Field>
              )}

              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--cb-muted)]" />
                <input
                  value={filter}
                  onChange={e => { setFilter(e.target.value); setCollapsedResults({}); }}
                  onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) setFilter(''); }}
                  placeholder="搜索数据源" aria-label="搜索数据源" title="按连接、分组、标签、表或集合搜索"
                  className="w-full pl-8 pr-2.5 py-1.5 text-xs rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-brand-500/70 outline-none text-[var(--cb-text)] placeholder:text-[var(--cb-muted)]"
                />
              </div>
              <CopiedTableBar/>
            </div>

            <div className="flex-1 overflow-y-auto px-1.5 py-2 space-y-2">
              {connections.length === 0 && (
                <div className="cb-sidebar-empty">
                  <span>暂无连接</span>
                  <button onClick={() => canCreate ? openConnectionModal(null) : navigate('extensions')}>
                    {canCreate ? '创建第一个连接' : '前往扩展中心'}
                  </button>
                </div>
              )}
              {visibleGroups.map(grp => {
                const groupConns = byGroup.get(grp.id)!;
                const empty = !groupConns.length;
                const isCollapsed = !!collapsed[grp.id];
                return (
                  <div key={grp.id}>
                    <button
                      disabled={empty}
                      title={empty ? grp.name + ' · 暂无连接，可在连接设置中选择此分组' : grp.name}
                      aria-expanded={empty ? undefined : !isCollapsed}
                      onClick={() => setCollapsed(p => ({ ...p, [grp.id]: !p[grp.id] }))}
                      className="w-full flex items-center gap-1.5 px-1.5 py-1 text-[11px] font-semibold text-[var(--cb-secondary)] enabled:hover:text-[var(--cb-text)]"
                    >
                      {empty ? <span className="w-3 shrink-0" /> : isCollapsed ? (
                        <ChevronRight className="w-3 h-3 shrink-0" />
                      ) : (
                        <ChevronDown className="w-3 h-3 shrink-0" />
                      )}
                      <Folder className="w-3.5 h-3.5 shrink-0" style={{ color: grp.color }} />
                      <span className="truncate">{grp.name}</span>
                      {isCollapsed && <span className="ml-auto text-[length:var(--cb-font-xs)] text-[var(--cb-muted)]">{groupConns.length}</span>}
                    </button>
                    {!empty && !isCollapsed && (
                      <div className="mt-0.5 space-y-0.5">{groupConns.map(renderConnectionNode)}</div>
                    )}
                  </div>
                );
              })}
              {ungrouped.length > 0 && (
                <div>
                  <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--cb-muted)]">
                    未分组
                  </div>
                  <div className="space-y-0.5">{ungrouped.map(renderConnectionNode)}</div>
                </div>
              )}
              {connections.length > 0 && !visibleGroups.length && !ungrouped.length && (
                <div className="cb-sidebar-empty" role="status">没有匹配的连接</div>
              )}
            </div>
          </>
        )}

        {sidebarTab === 'history' && (
          <>
            <div className="px-3 py-2.5 border-b border-[var(--cb-border)] flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--cb-secondary)]">
                执行历史 ({history.length})
              </span>
              {history.length > 0 && (
                <button
                  onClick={clearHistory}
                  className="text-[11px] text-rose-400 hover:underline"
                >
                  清空
                </button>
              )}
            </div>
            <div className="px-2 pt-2">
              <Button size="sm" className="w-full" onClick={() => setRecoverTransfers(true)}>恢复多表传输</Button>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
              {history.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--cb-muted)]">
                  暂无查询执行记录
                </div>
              ) : (
                history.map((item) => (
                  <div
                    key={item.id}
                    onClick={() => {
                      if (item.temporaryWrite) return;
                      const conn = connections.find((c) => c.id === item.connectionId);
                      if (item.binlog) return openBinlog(item.connectionId, item.binlog.toolId, item.binlog);
                      if (!conn) return;
                      if (isSqlDb(conn.type)) {
                        openTab(
                          {
                            kind: 'sql-query',
                            title: `历史 · ${conn.name}`,
                            connectionId: conn.id,
                            dbType: conn.type,
                            database: item.database,
                            initialSql: item.statement,
                          },
                          false
                        );
                      }
                    }}
                    className={'p-2 rounded-md border border-[var(--cb-border)] bg-[var(--cb-panel)] space-y-1'+
                      (item.temporaryWrite ? '' : ' hover:border-brand-500/40 cursor-pointer')}
                  >
                    <div className="flex items-center justify-between gap-1 text-[10px]">
                      <span className="flex items-center gap-1 font-medium truncate">
                        <DbIcon type={item.dbType} size={12} />
                        {item.connectionName}
                      </span>
                      <span
                        className={
                          item.status === 'cancelled' ? 'text-[var(--cb-muted)]' : item.status === 'success' ? 'text-emerald-400' : 'text-rose-400'
                        }
                      >
                        {item.status==='cancelled' && '已取消 · '}{formatDuration(item.durationMs)}
                      </span>
                    </div>
                    {item.temporaryWrite ? <div className="text-[11px] text-[var(--cb-text)] break-all">
                      临时写入{item.database && ' · '+item.database}
                      {item.status==='success' && ' · 已提交'}
                      {item.status==='error' && <div className="text-[var(--cb-warning)]">
                        {item.errorMessage || '写入未完成，请检查授权和数据库状态。'}
                      </div>}
                    </div> : <pre className="font-mono-code text-[11px] text-[var(--cb-text)] line-clamp-3 whitespace-pre-wrap break-all">
                      {item.statement}
                    </pre>}
                    <div className="text-[10px] text-[var(--cb-muted)] flex justify-between">
                      <span>{new Date(item.executedAt).toLocaleTimeString()}</span>
                      {item.rowCount !== undefined && <span>{item.rowCount} {item.binlog ? '个事件' : '行'}</span>}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {sidebarTab === 'snippets' && (
          <>
            <div className="px-3 py-2.5 border-b border-[var(--cb-border)] flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--cb-secondary)]">
                收藏查询 ({snippets.length})
              </span>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
              {snippets.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--cb-muted)]">
                  在查询编辑器中点击「收藏」保存常用 SQL
                </div>
              ) : (
                snippets.map((snip) => (
                  <div
                    key={snip.id}
                    onClick={() => {
                      const targetConn =
                        connections.find((c) => c.id === snip.connectionId) ||
                        connections.find((c) => c.id === selectedConnectionId) ||
                        connections.find((c) => c.type === snip.dbType);
                      if (!targetConn) return;
                      openTab(
                        {
                          kind: 'sql-query',
                          title: snip.title,
                          connectionId: targetConn.id,
                          dbType: targetConn.type,
                          database: snip.database || targetConn.database,
                          initialSql: snip.content,
                        },
                        false
                      );
                    }}
                    className="group p-2.5 rounded-md border border-[var(--cb-border)] bg-[var(--cb-panel)] hover:border-brand-500/40 cursor-pointer space-y-1"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="flex items-center gap-1.5 text-xs font-semibold truncate">
                        <DbIcon type={snip.dbType} size={13} />
                        {snip.title}
                      </span>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteSnippet(snip.id);
                        }}
                        className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-rose-500/20 text-[var(--cb-muted)] hover:text-rose-400"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                    {snip.description && (
                      <p className="text-[11px] text-[var(--cb-secondary)] line-clamp-2">
                        {snip.description}
                      </p>
                    )}
                    <pre className="font-mono-code text-[11px] text-[var(--cb-muted)] line-clamp-2 whitespace-pre-wrap">
                      {snip.content}
                    </pre>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
      {recoverTransfers && <TransferRecoveryDialog onClose={() => setRecoverTransfers(false)} />}
      {reviewId && <ConnectionBindingDialog id={reviewId} onClose={()=>setReviewId(undefined)}/>}
    </aside>
  );
};
