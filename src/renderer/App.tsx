import {fileTab,defaultFiles} from './components/workbench/fileTab';
import {VirtualFilesTab} from './components/workbench/VirtualFilesTab';
import React, { useEffect, useState } from 'react';
import { isSqlDb } from '../shared/utils/sqlUtils';
import { ToolCenter } from './components/tools/ToolCenter';
import { BinlogTab } from './components/tools/BinlogTab';
import { ToolWorkbench } from './components/tools/ScriptRunner';
import './components/tools/tools.css';
import { AgentModelModal } from './components/agent/AgentModelModal';
import { AgentPanel } from './components/agent/AgentPanel';
import { ToastContainer } from './components/common/ToastContainer';
import { ConnectionModal } from './components/connection/ConnectionModal';
import { ConnectionQuestions } from './components/connection/ConnectionQuestions';
import { Sidebar } from './components/layout/Sidebar';
import { StatusBar } from './components/layout/StatusBar';
import { TabBar } from './components/layout/TabBar';
import { TitleBar } from './components/layout/TitleBar';
import { CommandPalette } from './components/modals/CommandPalette';
import { SecurityGate } from './components/security/SecurityGate';
import { SecurityDialog } from './components/security/SecurityDialog';
import { ElasticsearchIndexTab } from './components/workbench/ElasticsearchIndexTab';
import { ErDiagramTab } from './components/workbench/ErDiagramTab';
import { MongoCollectionTab } from './components/workbench/MongoCollectionTab';
import { RedisBrowserTab } from './components/workbench/RedisBrowserTab';
import { SftpBrowserTab } from './components/workbench/SftpBrowserTab';
import { SqlQueryTab } from './components/workbench/SqlQueryTab';
import { SshSftpSplitTab } from './components/workbench/SshSftpSplitTab';
import { SshTerminalTab } from './components/workbench/SshTerminalTab';
import { TableDataTab } from './components/workbench/TableDataTab';
import { TableDesignerTab } from './components/workbench/TableDesignerTab';
import { TerminalTab } from './components/workbench/TerminalTab';
import { WelcomeView } from './components/workbench/WelcomeView';
import {PanelRoutes} from './components/tools/PanelRoutes';
import {PanelConnectionEdits} from './components/tools/PanelConnectionEdits';
import { useAppStore } from './store/useAppStore';
import { getApi } from './services/api';

// Do not mount any workspace effects, subscriptions or keyboard shortcuts
// until the main process confirms that this profile is unlocked.
export const App: React.FC = () => (
  <SecurityGate><Workspace /></SecurityGate>
);

function Workspace() {
  const bootstrap = useAppStore((s) => s.bootstrap);
  const sidebarVisible = useAppStore((s) => s.sidebarVisible);
  const agentPanelOpen = useAppStore((s) => s.agentPanelOpen);
  const toggleAgentPanel = useAppStore((s) => s.toggleAgentPanel);
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const openConnectionModal = useAppStore((s) => s.openConnectionModal);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const openTab = useAppStore((s) => s.openTab);
  const connections = useAppStore((s) => s.connections);
  const statuses = useAppStore((s) => s.statuses);
  const selectedConnectionId = useAppStore((s) => s.selectedConnectionId);
  const sqlTrees = useAppStore((s) => s.sqlTrees);

  const savedWidth=useAppStore(s=>s.settings.sidebarWidth??244);
  const [dragWidth,setDragWidth]=useState<number>();
  const sidebarWidth=dragWidth??savedWidth;
  const saveWidth=(width:number)=>{
    setDragWidth(undefined);
    const state=useAppStore.getState();
    if(width!==savedWidth)void state.updateSettings({sidebarWidth:width}).catch(()=>
      state.pushToast({level:'error',title:'未能保存侧栏宽度'}));
  };
  const [securityOpen, setSecurityOpen] = useState(false);
  const page = useAppStore(s => s.page);
  const working = !agentPanelOpen && page === 'workbench';

  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  const electron = useAppStore(s => s.electronMode);
  useEffect(() => {
    if (!electron) return;
    return getApi().connections.onTunnelLost((id,connectedAt)=>{
      const store=useAppStore.getState();
      if (!connectedAt || store.statuses[id]?.connectedAt !== connectedAt) return;
      const routed=!!store.statuses[id]?.networkLayers;
      store.forgetConnectionSession(id);
      store.pushToast({level:'warning',title:routed?'网络路由已断开':'SSH 隧道已断开',
        detail:routed?'请检查代理和各跳主机，重新连接后复核工具授权。':'请检查跳板机网络后重新连接。'});
    });
  },[electron]);
  useEffect(()=>{
    if(!electron)return;
    const tools=getApi().tools;
    let live=true;
    const off=tools.onCatalogFeed((_state,applied)=>{
      if(!applied)return;
      const {serial,blocked}=applied;
      const store=useAppStore.getState();
      store.pushToast({level:blocked.length?'warning':'success',title:'发行目录已更新至第 '+serial+' 期',
        detail:applied.cleanupFailed?'插件已停用，但未能清除全部授权记录。请检查 extension-access.json 和写入权限。':
          blocked.length?'已停用 '+blocked.length+' 个插件并清除授权。请在扩展中心查看。':undefined});
      void tools.list().then(rows=>{if(live)store.setLocalTools(rows);}).catch(()=>{
        if(live)store.pushToast({level:'error',title:'无法刷新插件列表，请重新打开工作台。'});
      });
    });
    return ()=>{live=false;off();};
  },[electron]);

  // Global IDE Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;

      const key = e.key.toLowerCase();
      if (key === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(true);
      } else if (key === 'l') {
        e.preventDefault();
        toggleAgentPanel();
      } else if (key === 'n') {
        e.preventDefault();
        openConnectionModal(null);
      } else if (key === 't') {
        const conn = connections.find((c) => c.id === selectedConnectionId);
        if (conn && statuses[conn.id]?.status === 'connected') {
          e.preventDefault();
          const files=defaultFiles(conn,useAppStore.getState().plugins);
          if(files)openTab(fileTab(conn,files));
          else if (isSqlDb(conn.type)) {
            openTab(
              {
                kind: 'sql-query',
                title: `SQL 查询 ${tabs.length + 1}`,
                connectionId: conn.id,
                dbType: conn.type,
                database: sqlTrees[conn.id]?.databases[0]?.name || conn.database,
                initialSql: '',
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
          } else {
            openTab(
              {
                kind: 'terminal',
                title:
                  conn.type === 'redis'
                    ? `Redis CLI · ${conn.name}`
                    : conn.type === 'elasticsearch'
                      ? `ES Console · ${conn.name}`
                      : `Mongo Shell · ${conn.name}`,
                connectionId: conn.id,
                dbType: conn.type,
                database: conn.database,
                redisDb: conn.redisDb ?? 0,
              },
              false
            );
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    connections,
    statuses,
    selectedConnectionId,
    sqlTrees,
    tabs.length,
    openConnectionModal,
    setCommandPaletteOpen,
    toggleAgentPanel,
    openTab,
  ]);

  const startSidebarResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    let width=startW;
    const onMove = (ev: MouseEvent) => {
      width=Math.max(210,Math.min(480,Math.round(window.innerWidth*.4),startW+ev.clientX-startX));
      setDragWidth(width);
    };
    const onUp = () => {
      saveWidth(width);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[var(--cb-canvas)] text-[var(--cb-text)]">
      <TitleBar onSecurityOpen={() => setSecurityOpen(true)} />

      <div className={working ? 'flex-1 flex min-h-0 overflow-hidden' : 'hidden'}>
        {sidebarVisible && (
          <>
            <Sidebar width={sidebarWidth} />
            <div
              role="separator" aria-orientation="vertical" aria-label="调整侧栏宽度"
              aria-valuenow={sidebarWidth} aria-valuemin={210} aria-valuemax={480} tabIndex={0}
              onMouseDown={startSidebarResize} onDoubleClick={() => saveWidth(244)}
              onKeyDown={event => {
                if (!['ArrowLeft','ArrowRight','Home'].includes(event.key)) return;
                event.preventDefault();
                saveWidth( event.key === 'Home' ? 244 : Math.max(210, Math.min(480, Math.round(window.innerWidth * .4), sidebarWidth + (event.key === 'ArrowRight' ? 12 : -12))));
              }}
              className="cb-splitter"
            />
          </>
        )}

        <main className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <TabBar />

          <div className="flex-1 min-h-0 relative overflow-hidden">
            {tabs.length === 0 ? (
              <WelcomeView />
            ) : (
              tabs.map((tab) => {
                const isActive = tab.id === activeTabId;
                return (
                  <div
                    key={tab.id}
                    className={`h-full w-full ${isActive ? 'block' : 'hidden'}`}
                  >
                    {tab.kind === 'binlog' && <BinlogTab tab={tab} />}
                    {tab.kind === 'plugin' && <ToolWorkbench tab={tab}/>}
                    {tab.kind === 'sql-query' && <SqlQueryTab tab={tab} />}
                    {tab.kind === 'sql-table' && <TableDataTab tab={tab} />}
                    {tab.kind === 'sql-designer' && <TableDesignerTab tab={tab} />}
                    {tab.kind === 'er-diagram' && <ErDiagramTab tab={tab} />}
                    {tab.kind === 'mongo-collection' && <MongoCollectionTab tab={tab} />}
                    {tab.kind === 'redis-browser' && <RedisBrowserTab tab={tab} />}
                    {tab.kind === 'es-index' && <ElasticsearchIndexTab tab={tab} />}
                    {tab.kind === 'ssh-terminal' && <SshTerminalTab tab={tab} />}
                    {tab.kind === 'sftp-browser' && <SftpBrowserTab tab={tab} />}
                    {(tab.kind === 'virtual-files' || tab.kind === 'standalone-files') && <VirtualFilesTab tab={tab}/>}
                    {tab.kind === 'ssh-sftp' && <SshSftpSplitTab tab={tab} />}
                    {tab.kind === 'terminal' && <TerminalTab tab={tab} />}
                  </div>
                );
              })
            )}
          </div>
        </main>

      </div>
      {!agentPanelOpen && page !== 'workbench' && <ToolCenter page={page} />}
      <div className={agentPanelOpen ? 'flex flex-1 min-h-0 overflow-hidden' : 'hidden'}>
        <AgentPanel width={520} workspace />
      </div>

      <StatusBar />
      <ConnectionModal />
      <ConnectionQuestions />
      <AgentModelModal />
      {securityOpen && <SecurityDialog onClose={() => setSecurityOpen(false)} />}
      <CommandPalette />
      {electron && <PanelRoutes />}
      {electron && <PanelConnectionEdits />}
      <ToastContainer />
    </div>
  );
}

export default App;
