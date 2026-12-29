import {fileTab} from '../workbench/fileTab';
import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { independentServices, connectorFor, enabledConnectors } from '../../../shared/plugins/catalog';
import {toolViews} from '../../../shared/types/localTools';
import './commandPalette.css';
import {
  Blocks,
  BookMarked,
  CornerDownLeft,
  History,
  LayoutGrid,
  PanelsTopLeft,
  MessagesSquare,
  X,
  Braces,
  Database,
  Download,
  FolderOpen,
  KeyRound,
  LayoutPanelTop,
  Moon,
  Network,
  Plug,
  Plus,
  Search,
  Settings2,
  Sun,
  Table2,
  Terminal,
  Upload,
} from 'lucide-react';
import { isSqlDb } from '../../../shared/utils/sqlUtils';
import { isElectronAvailable } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { DbIcon } from '../common/DbIcon';
import { groupTitleFor, searchable } from '../common/connectionSearch';

interface PaletteAction {
  id: string;
  group: string;
  label: string;
  sublabel?: string;
  keywords?: string;
  shortcut?: string;
  icon: React.ReactNode;
  run: () => void;
}

export function CommandPalette() {
  return useAppStore(s => s.commandPaletteOpen) ? <JumpDialog /> : null;
}

function JumpDialog() {
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const connectorList = useAppStore(s=>s.plugins);
  const connections = useAppStore((s) => s.connections);
  const groups = useAppStore((s) => s.groups);
  const statuses = useAppStore((s) => s.statuses);
  const sqlTrees = useAppStore((s) => s.sqlTrees);
  const mongoTrees = useAppStore((s) => s.mongoTrees);
  const redisTrees = useAppStore((s) => s.redisTrees);
  const esTrees = useAppStore((s) => s.esTrees);
  const settings = useAppStore((s) => s.settings);
  const connect = useAppStore((s) => s.connect);
  const openTab = useAppStore((s) => s.openTab);
  const openConnectionModal = useAppStore((s) => s.openConnectionModal);
  const navigate = useAppStore(s => s.navigate);
  const toggleAgentPanel = useAppStore((s) => s.toggleAgentPanel);
  const setAgentModalOpen = useAppStore((s) => s.setAgentModalOpen);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const exportConnections = useAppStore((s) => s.exportConnections);
  const importConnections = useAppStore((s) => s.importConnections);

  const tabs = useAppStore(s=>s.tabs);
  const setActiveTab = useAppStore(s=>s.setActiveTab);
  const setSidebarTab = useAppStore(s=>s.setSidebarTab);
  const selectConnection = useAppStore(s=>s.selectConnection);
  const newConnection = useAppStore(s=>s.newConnection);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const selected = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);

  useLayoutEffect(() => {
    const node = dialog.current!;
    const previous = document.activeElement;
    node.showModal();
    input.current?.focus();
    return () => {
      node.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const actions = useMemo(() => {
    const list: PaletteAction[] = [
      { id: 'new', group: '操作', label: '新建连接', shortcut: 'Ctrl N', keywords: '新建数据库连接 SSH SFTP new connection',
        icon: <Plus/>, run: () => openConnectionModal(null) },
      { id: 'workbench', group: '工作空间', label: '连接工作台', keywords: '数据库 数据源 workbench',
        icon: <PanelsTopLeft/>, run: () => navigate('workbench') },
      { id: 'tools', group: '工作空间', label: '工具箱', keywords: '已启用工具 tools',
        icon: <LayoutGrid/>, run: () => navigate('tools') },
      { id: 'extensions', group: '工作空间', label: '扩展中心', sublabel: '导入和管理插件', keywords: '安装 连接器 工具 extensions installed plugins',
        icon: <Blocks/>, run: () => navigate('extensions') },
      { id: 'agent', group: '工作空间', label: 'ConnBase AI', shortcut: 'Ctrl L', keywords: '助手 分析 SQL',
        icon: <MessagesSquare/>, run: () => toggleAgentPanel(true) },
      { id: 'history', group: '工作空间', label: '查询历史', keywords: 'history',
        icon: <History/>, run: () => setSidebarTab('history') },
      { id: 'snippets', group: '工作空间', label: '收藏片段', keywords: 'SQL snippets',
        icon: <BookMarked/>, run: () => setSidebarTab('snippets') },
      ...(isElectronAvailable() ? [{ id: 'about', group: '设置', label: '关于 ConnBase 与检查更新', keywords: '版本 升级 下载 about update',
        icon: <Download/>, run: () => { window.dispatchEvent(new Event('connbase:about')); } }] : []),
      { id: 'models', group: '设置', label: '大模型配置与隐私设置', keywords: 'AI 模型中心 信创 安全 API DeepSeek models',
        icon: <Settings2/>, run: () => setAgentModalOpen(true, 'models') },
      { id: 'bridge', group: '设置', label: 'MCP 与 CLI', keywords: '本机 MCP Server connbase CLI Cursor Claude Desktop Antigravity',
        icon: <Plug/>, run: () => setAgentModalOpen(true, 'mcp') },
      { id: 'theme', group: '设置', label: settings.theme === 'dark' ? '切换浅色主题' : '切换深色主题',
        keywords: '外观 theme', icon: settings.theme === 'dark' ? <Sun/> : <Moon/>, run: toggleTheme },
      { id: 'import', group: '操作', label: '导入连接配置', sublabel: 'ConnBase、DBeaver、Navicat、DataGrip', keywords: 'import json ncx xml', icon: <Upload/>, run: importConnections },
      { id: 'export', group: '操作', label: '导出连接配置', sublabel: '脱敏 JSON', keywords: 'export', icon: <Download/>, run: exportConnections },
    ];

    for (const tab of tabs) {
      list.push({
        id: 'tab-' + tab.id, group: '已打开', label: tab.title,
        sublabel: connections.find(c=>c.id===tab.connectionId)?.name, icon: <LayoutPanelTop/>,
        run: () => { navigate('workbench'); setActiveTab(tab.id); },
      });
    }
    for(const plugin of connectorList) {
      if(plugin.kind!=='tool' || !plugin.available)continue;
      if(plugin.extension?.ui)list.push({
        id:'panel-'+plugin.id,group:'插件工作台',label:plugin.name+' · 面板',sublabel:plugin.id,
        keywords:plugin.name+' '+plugin.id+' panel',icon:<Blocks/>,
        run:()=>useAppStore.getState().openPanelTab(plugin.id),
      });
      for(const view of toolViews(plugin.extension,'workbench'))list.push({
        id:'workbench-'+plugin.id+'/'+view.id,group:'插件工作台',label:view.label,sublabel:plugin.name+' · '+plugin.id,
        keywords:plugin.name+' '+plugin.id+' '+view.id,icon:<Blocks/>,
        run:()=>useAppStore.getState().openToolWorkbench(plugin.id,view.id),
      });
    }
    for(const {plugin,provider} of independentServices(connectorList)){
      list.push({id:'standalone-files/'+plugin.id+'/'+provider.id,group:'文件服务',label:provider.label,
        sublabel:plugin.name+' · 独立',keywords:'浏览文件 '+provider.rootUri+' '+plugin.id,icon:<FolderOpen/>,
        run:()=>useAppStore.getState().openIndependentFiles(plugin.id,provider.id)});
    }
    for (const plugin of enabledConnectors(connectorList)) {
      list.push({
        id: 'new-' + plugin.id, group: '连接器', label: '新建 ' + plugin.name + ' 连接',
        keywords: plugin.driver, icon: <DbIcon type={plugin.driver}/>, run: () => newConnection(plugin.id),
      });
    }
    const groupTitle = groupTitleFor(groups);
    for (const conn of connections) {
      const isConn = statuses[conn.id]?.status === 'connected';
      const plugin = connectorFor(connectorList,conn);
      const state = !plugin?.available ? '管理连接器' : isConn ? '已连接' : '连接';
      list.push({
        id: 'conn-' + conn.id, group: '连接', label: conn.name,
        sublabel: [plugin?.name || conn.type, state, groupTitle(conn), conn.tags?.join('、')].filter(Boolean).join(' · '),
        keywords: [conn.type, conn.env, conn.database, groupTitle(conn) ?? '未分组'].join(' '),
        icon: <DbIcon type={conn.type} size={16} />,
        run: () => {
          if (!plugin?.available) return navigate('extensions');
          setSidebarTab('explorer');
          selectConnection(conn.id);
          if (!isConn) void connect(conn.id);
        },
      });

      if (!isConn) continue;
      if(plugin?.available)for(const provider of plugin.profile.filesystems??[]){
        if(provider.scope!=='connection')continue;
        list.push({id:'files-'+conn.id+'-'+provider.id,group:'文件服务',label:provider.label,sublabel:conn.name,
          icon:<FolderOpen/>,keywords:'浏览文件 '+provider.rootUri+' '+conn.name,run:()=>{openTab(fileTab(conn,provider));}});
      }

      if (isSqlDb(conn.type) && sqlTrees[conn.id]) {
        for (const db of sqlTrees[conn.id].databases) {
          list.push({
            id: `er-${conn.id}-${db.name}`,
            group: 'ER 关系图',
            label: `打开 ER 关系图 · ${db.name}`,
            sublabel: conn.name,
            icon: <Network />,
            run: () =>
              openTab(
                {
                  kind: 'er-diagram',
                  title: `ER · ${db.name}`,
                  connectionId: conn.id,
                  dbType: conn.type,
                  database: db.name,
                },
                true
              ),
          });

          const tbls = [
            ...(db.tables || []),
            ...(db.views || []),
            ...(db.schemas || []).flatMap((s) => [...s.tables, ...s.views]),
          ];
          for (const t of tbls) {
            list.push({
              id: `tbl-${conn.id}-${db.name}-${t.schema || ''}-${t.name}`,
              group: '数据表',
              label: t.name,
              sublabel: `${conn.name} / ${db.name}${t.schema ? `.${t.schema}` : ''}`,
              icon: <Table2 />,
              run: () =>
                openTab(
                  {
                    kind: 'sql-table',
                    title: t.name,
                    connectionId: conn.id,
                    dbType: conn.type,
                    database: db.name,
                    schema: t.schema,
                    table: t.name,
                  },
                  true
                ),
            });
          }
        }
      }

      if (conn.type === 'mongodb' && mongoTrees[conn.id]) {
        for (const db of mongoTrees[conn.id]) {
          for (const c of db.collections) {
            list.push({
              id: `mg-${conn.id}-${db.name}-${c.name}`,
              group: 'MongoDB 集合',
              label: c.name,
              sublabel: `${conn.name} / ${db.name}`,
              icon: <Braces />,
              run: () =>
                openTab(
                  {
                    kind: 'mongo-collection',
                    title: c.name,
                    connectionId: conn.id,
                    dbType: 'mongodb',
                    database: db.name,
                    collection: c.name,
                  },
                  true
                ),
            });
          }
        }
      }

      if (conn.type === 'redis' && redisTrees[conn.id]) {
        for (const rdb of redisTrees[conn.id].filter((d) => d.keyCount > 0 || d.index === 0)) {
          list.push({
            id: `rd-${conn.id}-${rdb.index}`,
            group: 'Redis DB',
            label: `db${rdb.index} (${rdb.keyCount} keys)`,
            sublabel: conn.name,
            icon: <KeyRound />,
            run: () =>
              openTab(
                {
                  kind: 'redis-browser',
                  title: `db${rdb.index} · ${conn.name}`,
                  connectionId: conn.id,
                  dbType: 'redis',
                  redisDb: rdb.index,
                },
                true
              ),
          });
        }
      }

      if (conn.type === 'ssh') {
        list.push(
          {
            id: `ssh-split-${conn.id}`,
            group: 'SSH / SFTP',
            label: `打开 SSH + SFTP 协同视图 · ${conn.name}`,
            sublabel: `${conn.host}:${conn.port}`,
            icon: <LayoutPanelTop />,
            run: () =>
              openTab(
                {
                  kind: 'ssh-sftp',
                  title: `SSH+SFTP · ${conn.name}`,
                  connectionId: conn.id,
                  dbType: 'ssh',
                  sftpInitialPath: conn.sftpHomePath || '~',
                },
                true
              ),
          },
          {
            id: `ssh-term-${conn.id}`,
            group: 'SSH / SFTP',
            label: `打开 SSH 终端 · ${conn.name}`,
            sublabel: `${conn.host}:${conn.port}`,
            icon: <Terminal />,
            run: () =>
              openTab(
                {
                  kind: 'ssh-terminal',
                  title: `SSH · ${conn.name}`,
                  connectionId: conn.id,
                  dbType: 'ssh',
                },
                false
              ),
          },
          {
            id: `sftp-dir-${conn.id}`,
            group: 'SSH / SFTP',
            label: `打开 SFTP 文件管理 · ${conn.name}`,
            sublabel: `${conn.host}:${conn.port}`,
            icon: <FolderOpen />,
            run: () =>
              openTab(
                {
                  kind: 'sftp-browser',
                  title: `SFTP · ${conn.name}`,
                  connectionId: conn.id,
                  dbType: 'ssh',
                  sftpInitialPath: conn.sftpHomePath || '~',
                },
                true
              ),
          }
        );
      }

      if (conn.type === 'elasticsearch' && esTrees[conn.id]) {
        for (const idx of esTrees[conn.id]) {
          list.push({
            id: `es-${conn.id}-${idx.name}`,
            group: 'Elasticsearch 索引',
            label: idx.name,
            sublabel: `${conn.name} · ${idx.docsCount} docs · ${idx.storeSize}`,
            icon: <Database />,
            run: () =>
              openTab(
                {
                  kind: 'es-index',
                  title: idx.name,
                  connectionId: conn.id,
                  dbType: 'elasticsearch',
                  esIndex: idx.name,
                },
                true
              ),
          });
        }
      }
    }

    return list.map(item => ({
      ...item,
      name: searchable(item.label),
      fields: searchable([item.label,item.group,item.sublabel,item.keywords,item.shortcut].join(' ')),
    }));
  }, [
    tabs, setActiveTab, setSidebarTab, selectConnection, newConnection,
    navigate,
    connections, groups, connectorList,
    statuses,
    sqlTrees,
    mongoTrees,
    redisTrees,
    esTrees,
    settings.theme,
    connect,
    openTab,
    openConnectionModal,
    toggleAgentPanel,
    setAgentModalOpen,
    toggleTheme,
    exportConnections,
    importConnections,
  ]);

  const { items, count } = useMemo(() => {
    const text = searchable(query);
    const terms = text.split(/\s+/);
    const matches = text ? actions.filter(a => terms.every(term => a.fields.includes(term))) : actions;
    if (text) {
      // Keep the original item order within each rank.
      const rank = (a: typeof actions[number]) =>
        a.name === text ? 0 : a.name.startsWith(text) ? 1 : a.name.includes(text) ? 2 : 3;
      matches.sort((a,b) => rank(a) - rank(b));
    }
    return { items: matches.slice(0, 80), count: matches.length };
  }, [actions, query]);

  const index = Math.min(selectedIdx, items.length - 1);
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({block:'nearest'});
  }, [index, items]);

  const close = () => setOpen(false);
  const choose = (item?: PaletteAction) => {
    if (!item) return;
    close();
    item.run();
  };
  const handleKey = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    const { key, ctrlKey, metaKey } = event;
    if (!event.nativeEvent.isComposing && (ctrlKey || metaKey) && ['l','t','n'].includes(key.toLowerCase())) {
      // Existing workspace shortcuts are owned by App.
      close();
      return;
    }
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (key === 'Escape') { event.preventDefault(); close(); return; }
    if ((ctrlKey || metaKey) && key.toLowerCase() === 'k') {
      event.preventDefault();
      input.current?.select();
      return;
    }
    if (event.target !== input.current) return;
    if (key === 'Enter') { event.preventDefault(); if (!event.repeat) choose(items[index]); return; }
    if (!items.length) return;
    let next = index;
    if (key === 'ArrowDown') next = (index + 1) % items.length;
    else if (key === 'ArrowUp') next = (index + items.length - 1) % items.length;
    else if (key === 'Home' && !query) next = 0;
    else if (key === 'End' && !query) next = items.length - 1;
    else return;
    event.preventDefault();
    setSelectedIdx(next);
  };

  return (
    <dialog ref={dialog} className="cb-jump" aria-label="快速跳转"
      onKeyDown={handleKey} onCancel={e=>{e.preventDefault();close();}}
      onClick={e=>{if (e.target === e.currentTarget) close();}}>
      <header>
        <Search aria-hidden="true" size={18}/>
        <input ref={input} role="combobox" aria-label="搜索连接、对象或命令"
          aria-autocomplete="list" aria-controls={listId} aria-expanded={true}
          aria-activedescendant={index < 0 ? undefined : listId + '-' + index}
          value={query} autoComplete="off" spellCheck={false} maxLength={256}
          onChange={e=>{setQuery(e.target.value);setSelectedIdx(0);}}
          placeholder="搜索连接、对象或命令" />
        {query && <button type="button" aria-label="清空搜索" onClick={()=>{
          setQuery(''); setSelectedIdx(0); input.current?.focus();
        }}><X size={15}/></button>}
        <button type="button" aria-label="关闭快速跳转" onClick={close}><kbd>Esc</kbd></button>
      </header>
      <div id={listId} role="listbox" aria-label="搜索结果" className="cb-jump-list">
        {items.map((item,i)=>(
          <div key={item.id} id={listId+'-'+i} role="option" aria-selected={index===i}
            ref={index===i ? selected : undefined}
            title={[item.label,item.sublabel].filter(Boolean).join(' · ')}
            onMouseDown={e=>e.preventDefault()}
            onMouseMove={e=>{if (e.movementX || e.movementY) setSelectedIdx(i);}}
            onClick={()=>choose(item)}>
            <span className="cb-jump-icon" aria-hidden="true">{item.icon}</span>
            <span className="cb-jump-name">{item.label}</span>
            {item.sublabel && <span className="cb-jump-detail">{item.sublabel}</span>}
            <span className="cb-jump-meta">{item.shortcut ? <kbd>{item.shortcut}</kbd> : item.group}</span>
            <CornerDownLeft aria-hidden="true" size={14}/>
          </div>
        ))}
      </div>
      {!count && <div className="cb-jump-empty" role="status">没有匹配结果</div>}
      <footer>
        <span><kbd>↑</kbd><kbd>↓</kbd>选择</span><span><kbd>Enter</kbd>打开</span>
        <span>{count > items.length ? '显示前 '+items.length+' 项，共 '+count+' 项' : count+' 项'}</span>
      </footer>
    </dialog>
  );
}
