import {fileTab,defaultFiles} from '../workbench/fileTab';
import React from 'react';
import {
  Braces,
  Blocks,
  Code2,
  FolderOpen,
  KeyRound,
  LayoutPanelTop,
  Network,
  Plus,
  SearchCode,
  Table2,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type { TabKind } from '../../../shared/types/workspace';
import { isSqlDb } from '../../../shared/utils/sqlUtils';
import { continueWorkspaceClose, pendingSqlDraft, useAppStore } from '../../store/useAppStore';
import { DbIcon } from '../common/DbIcon';

function TabKindIcon({ kind }: { kind: TabKind|'plugin'|'standalone-files' }) {
  switch (kind) {
    case 'plugin':
      return <Blocks className="w-4 h-4 text-[var(--cb-accent)] shrink-0"/>;
    case 'binlog':
      return <SearchCode className="w-4 h-4 text-teal-500 shrink-0" />;
    case 'sql-query':
      return <Code2 className="w-3.5 h-3.5 text-sky-400 shrink-0" />;
    case 'sql-table':
      return <Table2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
    case 'sql-designer':
      return <Wrench className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
    case 'er-diagram':
      return <Network className="w-3.5 h-3.5 text-[var(--cb-accent)] shrink-0" />;
    case 'mongo-collection':
      return <Braces className="w-3.5 h-3.5 text-green-400 shrink-0" />;
    case 'redis-browser':
      return <KeyRound className="w-3.5 h-3.5 text-rose-400 shrink-0" />;
    case 'es-index':
      return <SearchCode className="w-3.5 h-3.5 text-cyan-400 shrink-0" />;
    case 'ssh-terminal':
      return <Terminal className="w-3.5 h-3.5 text-purple-400 shrink-0" />;
    case 'virtual-files':
    case 'standalone-files':
    case 'sftp-browser':
      return <FolderOpen className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
    case 'ssh-sftp':
      return <LayoutPanelTop className="w-3.5 h-3.5 text-purple-400 shrink-0" />;
    case 'terminal':
      return <Terminal className="w-3.5 h-3.5 text-[var(--cb-accent)] shrink-0" />;
  }
}

export const TabBar: React.FC = () => {
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const closeTab = useAppStore((s) => s.closeTab);
  const openTab = useAppStore((s) => s.openTab);
  const selectedConnectionId = useAppStore((s) => s.selectedConnectionId);
  const plugins=useAppStore(s=>s.plugins);
  const connections = useAppStore((s) => s.connections);
  const statuses = useAppStore((s) => s.statuses);
  const sqlTrees = useAppStore((s) => s.sqlTrees);

  const pending = tabs.some(t => t.transactionOpen || pendingSqlDraft(t));
  React.useLayoutEffect(() => {
    window.nexusApi?.window.reportGridDrafts(pending);
  }, [pending]);
  React.useLayoutEffect(() => window.nexusApi?.window.onReviewGridDrafts(continueWorkspaceClose), []);

  if (tabs.length === 0) return null;

  const activeConn = connections.find((c) => c.id === selectedConnectionId);
  const files=activeConn && defaultFiles(activeConn,plugins);
  const canAddQuery = Boolean(activeConn && statuses[activeConn.id]?.status === 'connected');

  const handleQuickNewTab = () => {
    if (!activeConn) return;
    if(files)return void openTab(fileTab(activeConn,files));
    if (isSqlDb(activeConn.type)) {
      const dbName = sqlTrees[activeConn.id]?.databases[0]?.name || activeConn.database;
      openTab(
        {
          kind: 'sql-query',
          title: `SQL 查询 ${tabs.filter((t) => t.kind === 'sql-query').length + 1}`,
          connectionId: activeConn.id,
          dbType: activeConn.type,
          database: dbName,
          initialSql: '',
        },
        false
      );
    } else if (activeConn.type === 'redis') {
      openTab(
        {
          kind: 'terminal',
          title: `Redis CLI · ${activeConn.name}`,
          connectionId: activeConn.id,
          dbType: 'redis',
          redisDb: activeConn.redisDb ?? 0,
        },
        false
      );
    } else if (activeConn.type === 'ssh') {
      openTab(
        {
          kind: 'ssh-terminal',
          title: `SSH · ${activeConn.name}`,
          connectionId: activeConn.id,
          dbType: 'ssh',
        },
        false
      );
    } else if (activeConn.type === 'elasticsearch') {
      openTab(
        {
          kind: 'terminal',
          title: `ES Console · ${activeConn.name}`,
          connectionId: activeConn.id,
          dbType: 'elasticsearch',
        },
        false
      );
    } else {
      openTab(
        {
          kind: 'terminal',
          title: `Mongo Shell · ${activeConn.name}`,
          connectionId: activeConn.id,
          dbType: 'mongodb',
          database: activeConn.database || 'admin',
        },
        false
      );
    }
  };

  return (
    <div className="h-9 shrink-0 flex items-center bg-[var(--cb-sidebar)] border-b border-[var(--cb-border)] overflow-x-auto">
      <div className="flex items-center h-full min-w-0">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              title={tab.kind==='plugin'?tab.title+' · '+tab.toolId:tab.title}
              onClick={() => setActiveTab(tab.id)}
              className={`group relative h-full flex items-center gap-2 px-3 border-r border-[var(--cb-border)] cursor-pointer select-none max-w-[220px] transition-colors ${
                isActive
                  ? 'bg-[var(--cb-canvas)] text-[var(--cb-text)]'
                  : 'bg-[var(--cb-sidebar)] text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)] hover:text-[var(--cb-text)]'
              }`}
            >
              {isActive && (
                <span className="absolute top-0 left-0 right-0 h-[2px] bg-brand-500" />
              )}
              {tab.dbType && <DbIcon type={tab.dbType} size={13} className="shrink-0 opacity-85" />}
              <TabKindIcon kind={tab.kind} />
              <button type="button" className="h-full text-xs font-medium truncate" aria-pressed={isActive}
                aria-label={'切换标签页 '+tab.title} onClick={e=>{e.stopPropagation();setActiveTab(tab.id);}}>
                {tab.title}
              </button>
              {tab.transactionOpen && <span className="text-[10px] text-[var(--cb-warning)]">事务中</span>}
              {tab.dirty && (
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0"
                  title={tab.kind === 'sql-query' ? '脚本尚未保存' : '有未提交变更'} />
              )}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(tab.id);
                }}
                className="ml-1 p-0.5 rounded opacity-60 group-hover:opacity-100 hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)] hover:text-[var(--cb-text)]"
                title="关闭标签页"
                aria-label={`关闭标签页 ${tab.title}`}
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}
      </div>

      {canAddQuery && (
        <button
          onClick={handleQuickNewTab}
          title={files?'浏览文件':'新建查询 / 终端标签页'}
          className="ml-1 p-1.5 rounded text-[var(--cb-muted)] hover:text-[var(--cb-text)] hover:bg-[var(--cb-hover)] transition-colors shrink-0"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
};
