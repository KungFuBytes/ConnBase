import {fileTab,defaultFiles} from '../workbench/fileTab';
import {offersConnection} from '../../../shared/plugins/catalog';
import { UpdateCenter } from './UpdateCenter';
import {WorkspaceSyncDialog} from '../modals/WorkspaceSyncDialog';
import {useSyncSchedule} from '../modals/SyncSchedule';
import React, { useState } from 'react';
import {
  History, LayoutGrid, Blocks, PanelsTopLeft, MessagesSquare, Cloud,
  CloudAlert, CloudCog,
  Maximize2,
  Minimize2,
  Minus,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Settings2,
  Shield,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import { isSqlDb } from '../../../shared/utils/sqlUtils';
import { getApi, isElectronAvailable } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import './shell.css';

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  const handleMaximize = async () => {
    await getApi().window.maximizeToggle();
    setMaximized(await getApi().window.isMaximized());
  };
  return (
    <div className="cb-window-controls">
      <button onClick={() => getApi().window.minimize()} aria-label="Minimize"><Minus /></button>
      <button onClick={handleMaximize} aria-label="Maximize">{maximized ? <Minimize2 /> : <Maximize2 />}</button>
      <button onClick={() => getApi().window.close()} aria-label="Close"><X /></button>
    </div>
  );
}

export const TitleBar: React.FC<{ onSecurityOpen: () => void }> = ({ onSecurityOpen }) => {
  const [sync,setSync]=useState(false);
  const schedule=useSyncSchedule();
  const issue=schedule.failed || schedule.job?.paused || schedule.job?.retry;
  const syncTitle=schedule.failed?'无法读取定时上传状态':schedule.job?.paused?'定时上传已暂停':
    schedule.job?.retry?'定时上传将在下次检查时重试':schedule.job?'已开启定时上传':'';
  const page = useAppStore(s => s.page);
  const navigate = useAppStore(s => s.navigate);
  const sidebarTab = useAppStore(s => s.sidebarTab);
  const sidebarVisible = useAppStore(s => s.sidebarVisible);
  const setSidebarTab = useAppStore(s => s.setSidebarTab);
  const plugins=useAppStore(s=>s.plugins);
  const connections = useAppStore((s) => s.connections);
  const statuses = useAppStore((s) => s.statuses);
  const selectedConnectionId = useAppStore((s) => s.selectedConnectionId);
  const settings = useAppStore((s) => s.settings);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const openConnectionModal = useAppStore((s) => s.openConnectionModal);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const agentPanelOpen = useAppStore((s) => s.agentPanelOpen);
  const toggleAgentPanel = useAppStore((s) => s.toggleAgentPanel);
  const setAgentModalOpen = useAppStore((s) => s.setAgentModalOpen);
  const openTab = useAppStore((s) => s.openTab);
  const sqlTrees = useAppStore((s) => s.sqlTrees);

  const canCreate = useAppStore(s => s.plugins.some(p => p.available && offersConnection(p)));
  const activeConn = connections.find((c) => c.id === selectedConnectionId);
  const files=activeConn && defaultFiles(activeConn,plugins);
  const activeStatus = activeConn ? statuses[activeConn.id] : undefined;

  const handleNewQuery = () => {
    if (!activeConn) {
      openConnectionModal(null);
      return;
    }
    if(files)return void openTab(fileTab(activeConn,files));
    if (isSqlDb(activeConn.type)) {
      const dbName = sqlTrees[activeConn.id]?.databases[0]?.name || activeConn.database;
      openTab(
        {
          kind: 'sql-query',
          title: `查询 · ${activeConn.name}`,
          connectionId: activeConn.id,
          dbType: activeConn.type,
          database: dbName,
          initialSql: '-- 在此编写 SQL，按 Ctrl+Enter 执行\n',
        },
        false
      );
    } else if (activeConn.type === 'redis') {
      openTab(
        {
          kind: 'redis-browser',
          title: `Redis DB${activeConn.redisDb ?? 0} · ${activeConn.name}`,
          connectionId: activeConn.id,
          dbType: 'redis',
          redisDb: activeConn.redisDb ?? 0,
        },
        true
      );
    } else if (activeConn.type === 'ssh') {
      openTab(
        {
          kind: 'ssh-sftp',
          title: `SSH+SFTP · ${activeConn.name}`,
          connectionId: activeConn.id,
          dbType: 'ssh',
          sftpInitialPath: activeConn.sftpHomePath || '~',
        },
        true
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
    <>
    <header className="app-drag cb-header">
      <UpdateCenter />
      <nav className="app-no-drag cb-navigation" aria-label="工作空间">
        <button aria-pressed={!agentPanelOpen && page === 'workbench' && !(sidebarTab === 'history' && sidebarVisible)}
          onClick={() => navigate('workbench')}>
          <PanelsTopLeft />工作台
        </button>
        <button aria-pressed={!agentPanelOpen && page === 'tools'} onClick={() => navigate('tools')}><LayoutGrid />工具箱</button>
        <button aria-pressed={!agentPanelOpen && page === 'extensions'} onClick={() => navigate('extensions')}><Blocks />扩展中心</button>
        <button title="ConnBase AI (Ctrl+L)" aria-pressed={agentPanelOpen} onClick={() => toggleAgentPanel(true)}><MessagesSquare />ConnBase AI</button>
        <button aria-pressed={!agentPanelOpen && page === 'workbench' && sidebarVisible && sidebarTab === 'history'} onClick={() => setSidebarTab('history')}><History />历史</button>
      </nav>
      <div className="cb-drag-space" />
      <div className="app-no-drag flex items-center gap-1 cb-header-actions">
        {!agentPanelOpen && page === 'workbench' && <>
          <button aria-pressed={sidebarVisible} onClick={toggleSidebar} title="折叠或展开侧边栏"><PanelLeft /></button>
          {canCreate && <button onClick={() => openConnectionModal(null)} title="新建连接 (Ctrl+N)"><Plus /></button>}
          {activeStatus?.status === 'connected' && <button onClick={handleNewQuery} title={files?'浏览文件 (Ctrl+T)':'新建查询 (Ctrl+T)'}><Terminal /></button>}
        </>}
        <button className="cb-find" title="快速跳转 (Ctrl+K)" onClick={() => setCommandPaletteOpen(true)}><Search /><span>快速跳转</span><kbd>Ctrl K</kbd></button>
        {isElectronAvailable() && <button type="button" title={syncTitle?syncTitle+' · 同步工作台':'同步工作台'} aria-description={syncTitle||undefined} aria-label="同步工作台" onClick={()=>setSync(true)}>
          {issue?<CloudAlert style={{color:'var(--cb-warning)'}}/>:schedule.job?<CloudCog/>:<Cloud/>}
        </button>}
        {isElectronAvailable() && <button type="button" title="安全与隐私" aria-label="安全与隐私" onClick={onSecurityOpen}>
          <Shield />
        </button>}
        <button
          onClick={() => setAgentModalOpen(true)}
          title="大模型配置与隐私设置"

        >
          <Settings2 className="w-4 h-4" />
        </button>

        <button
          onClick={toggleTheme}
          title={settings.theme === 'dark' ? '切换浅色主题' : '切换深色主题'}

        >
          {settings.theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
        </button>

        {isElectronAvailable() && <WindowControls />}
      </div>
    </header>
    {sync && <WorkspaceSyncDialog schedule={schedule} close={()=>setSync(false)}/>}
    </>
  );
};
