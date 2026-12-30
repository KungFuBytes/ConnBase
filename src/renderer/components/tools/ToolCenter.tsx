import { Button } from '../../design-system';
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Blocks, Database, Plus, ShieldCheck, X } from 'lucide-react';
import { isBinlogTool, boundToolsFor, connectorFor, matchingConnectors, matchingConnections, type Plugin, type ToolPlugin } from '../../../shared/plugins/catalog';
import {toolViews,type LocalTool,type ToolPreview} from '../../../shared/types/localTools';
import { formatError } from '../../../shared/utils/formatters';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { dependencyMatch } from '../../store/dependency';
import { ExtensionCenter } from './ExtensionCenter';
import { channelName, type BrowseOfficial } from './OfficialPlugins';
import { filterLabel, PluginSpec } from './PluginInfo';
import { PluginLibrary, PluginNeeds } from './PluginLibrary';
import { ProtocolWorkspace } from './ProtocolWorkspace';
import { ExtensionRunner } from './ScriptRunner';

const binlogTools = (plugins: Plugin[]) => plugins.filter((p): p is ToolPlugin =>
  p.kind === 'tool' && p.available && isBinlogTool(p));

export function ConnectionTools({ connectionId, menu, close, review }: {
  connectionId: string;
  review?: (id:string) => void;
  menu?: { x: number; y: number };
  close?: () => void;
}) {
  const plugins = useAppStore(s => s.plugins);
  const connection = useAppStore(s => s.connections.find(c => c.id === connectionId));
  const tools = useAppStore(s => s.localTools);
  const open = useAppStore(s => s.openBinlog);
  const navigate = useAppStore(s => s.navigate);
  const visible = connection ? binlogTools(plugins).filter(tool =>
    matchingConnections(plugins,tool,[connection]).length > 0) : [];
  const bound=connection?boundToolsFor(plugins,connection):[];
  if (!menu && !visible.length && !bound.length) return null;
  const list = <div className="ct-tree" style={menu && {
    position: 'fixed', left: Math.min(menu.x, innerWidth - 255), top: Math.min(menu.y, innerHeight - 300),
  }}>
    {bound.length>0 && <small>连接工具</small>}
    {bound.length>0 && review && <button onClick={()=>{close?.();review(connectionId);}}>
      <ShieldCheck/>本连接工具授权</button>}
    {bound.map(({tool,binding,workbenchId,label})=><button key={[tool.id,binding.role,workbenchId].join('/')} title={tool.description}
      onClick={()=>{
        close?.();
        useAppStore.getState().launchBinding({id:tool.id,connectionId,role:binding.role,workbenchId});
      }}><Blocks/>{label}</button>)}
    {visible.length>0 && <small>MySQL 专项工具</small>}
    {visible.map(p => {
      const item = tools.find(t => t.id === p.id);
      return <button key={p.id} title={item ? filterLabel(item) : p.description}
        onClick={() => { close?.(); open(connectionId, p.id); }}>
        <Blocks/>{p.name}</button>;
    })}
    <button className="ct-link" onClick={() => {close?.(); navigate('extensions');}}><Plus />管理工具</button>
  </div>;
  return menu ? <div className="ct-menu" onClick={close} onKeyDown={e => {if (e.key === 'Escape') close?.();}}
    onContextMenu={e => {e.preventDefault(); close?.();}} ref={el => {el?.focus();}} tabIndex={-1}>{list}</div> : list;
}

function Review({preview, remove, busy, error, onClose, onConfirm}: {
  preview?: ToolPreview; remove?: LocalTool; busy: boolean; error: string;
  onClose: () => void; onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [confirmed, confirm] = useState(false);
  const item = (preview?.tool ?? remove)!;
  const protocol = item.extension?.runtime.type === 'protocol';
  const previous = useAppStore(s => s.localTools.find(t => t.id === item.id));
  const dependency = useAppStore(s => s.dependency);
  const mismatch = dependency && !remove ? dependencyMatch(dependency, item) : undefined;
  const action = remove ? '卸载' : previous ? '更新' : '安装';
  useEffect(() => {
    const element = ref.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog aria-labelledby="ct-review-heading" className="ct-review" ref={ref}
    onCancel={e => {e.preventDefault(); if (!busy) onClose();}}>
    <div className="cb-row">
      <h2 id="ct-review-heading">{remove ? '卸载本地插件'
        : protocol ? '核对协议与连接权限' : item.connector ? '核对连接器与驱动' : '核对工具与权限'}</h2>
      <span className="cb-fill"/><button aria-label="关闭窗口" disabled={busy} onClick={onClose}><X size={17}/></button>
    </div>
    <div className="ct-intro">
      <strong>{item.name}</strong>
      <div>{item.author} · {previous && !remove ? 'v' + previous.version + ' → ' : ''}v{item.version}</div>
      <div>需要 ConnBase {item.minAppVersion} 或更高版本</div>
      <code>{item.id}</code>
    </div>
    {remove ? <>
      {item.script && <div className="ct-spec"><PluginSpec item={item}/></div>}
      <p>{item.connector || protocol
        ? '卸载后无法通过此连接器新建连接，依赖它的已保存连接也将不可用。请先断开相关连接。'
        : item.extension ? '卸载后将无法运行此插件，依赖它的组合工具也可能不可用。'
        : item.script ? '卸载会移除已安装的脚本，正在运行的任务将失效。原始插件包不受影响。'
        : '此操作会移除本机的筛选规则，已打开的相关标签将停止显示结果。原始工具包和数据库均不受影响。'}</p>
    </> : <>
      <p>{item.description}</p>
      <div className="ct-spec">
        <span>插件来源</span><b>{preview?.integrity ? '官方目录 · '+channelName[preview.integrity.source] : '本地文件'}</b>
        {preview?.integrity && <><span>发行摘要已核对</span><code className="ex-sha">{preview.integrity.sha256}</code></>}
        {!preview?.integrity && preview?.packageHash && !item.extension &&
          <><span>包 SHA-256</span><code className="ex-sha">{preview.packageHash}</code></>}
        <PluginSpec item={item}/>
      </div>
      {preview?.warning && <p className="ct-notice">{preview.warning}</p>}
      <p>{item.publisher ? '已核对作者签名、仓库与审核发行摘要。' : item.connector ? '已验证 ConnBase 驱动签名。' : preview?.integrity ? '已核对官方发行包摘要。' : '本地包未验证作者身份。'}
        {item.extension ? '请核对权限和依赖。安装不会自动授权调用或启动本机程序。'
          : item.connector ? '此包包含已验签的驱动，使用连接时在桌面主进程中运行，具有本机文件和网络访问权限，可读取该连接的凭据。'
          : item.script ? '运行时会在本机隔离执行包内脚本。请只安装来源可信的插件，并避免输入敏感信息。'
          : 'ConnBase 只读取筛选规则，不运行包内脚本。连接密码仅由连接器使用。'}</p>
      <label className="cb-row"><input type="checkbox" checked={confirmed} disabled={busy} onChange={e => confirm(e.target.checked)} />
        {item.extension ? '我已核对插件来源、声明权限和依赖' : item.connector ? '我信任该驱动的签名来源，并允许它在本机运行'
          : item.script ? '我已核对来源和脚本的执行权限' : '我已核对来源、筛选规则和读取权限'}</label>
    </>}
    {mismatch && <p role="alert" className="ct-error">{mismatch} 若要单独安装，请先返回原任务。</p>}
    {error && <p role="alert" className="ct-error">{error}
      {previous && !remove && <> 当前仍安装 v{previous.version}，可取消后重新选择插件包。</>}</p>}
    <div className="cb-row ct-actions">
      <Button disabled={busy} onClick={onClose}>取消</Button>
      <Button variant={remove ? 'danger' : 'primary'} disabled={busy || !!mismatch || (!remove && !confirmed)}
        onClick={onConfirm}>{error && !remove ? '重试' : '确认'}{action}</Button>
    </div>
  </dialog>;
}

export function usePackageReview() {
  const {navigate,setLocalTools,pushToast} = useAppStore();
  const [preview, setPreview] = useState<ToolPreview>();
  const [remove, setRemove] = useState<LocalTool>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [installedRevision, setInstalledRevision] = useState(0);
  const [loading,setLoading]=useState(false);

  function close() {
    if(preview?.integrity) void getApi().tools.cancelPreview().catch(()=>{});
    setPreview(undefined); setRemove(undefined); setError('');
  }
  async function perform(action: () => Promise<LocalTool[] | null | void>, title: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await action();
      if (result === null) return;
      if (result) setLocalTools(result);
      close();
      pushToast({ level: 'success', title });
    } catch (err) { setError(formatError(err).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')); }
    finally { setBusy(false); }
  }
  function pick() {
    void perform(async () => {
      const pkg = await getApi().tools.preview();
      if (pkg) setPreview(pkg);
      return null;
    }, '');
  }
  const previewOfficial:BrowseOfficial=(id,source)=>{
    void perform(async()=>{
      setLoading(true);
      try { setPreview(await getApi().tools.previewOfficial(id,source)); }
      finally { setLoading(false); }
      return null;
    },'');
  };
  function confirm() {
    if (remove) void perform(() => getApi().tools.uninstall(remove.id), '插件已卸载');
    else if (preview) void perform(async () => {
      const tools = await getApi().tools.install(preview.token);
      navigate('extensions');
      setInstalledRevision(n => n + 1);
      return tools;
    }, preview.tool.connector || preview.tool.extension?.runtime.type === 'protocol' ? '已保存连接器' : '已保存工具');
  }
  function toggle(plugin: Plugin) {
    const title = plugin.name + (plugin.enabled ? ' 已停用' : ' 已启用');
    void perform(() => getApi().tools.setEnabled(plugin.id, !plugin.enabled), title);
  }
  const review = (preview || remove) && <Review {...{preview,remove,error,busy}} onClose={close} onConfirm={confirm}/>;
  return {busy,error,setError,preview,remove,setRemove,pick,installedRevision,toggle,review,previewOfficial,loading};
}

export function ToolCenter({page}: { page: 'tools' | 'extensions' }) {
  const { connections, statuses, selectedConnectionId, selectConnection, newConnection, openBinlog,
    localTools, plugins, navigate, protocolPluginId, openProtocol } = useAppStore();
  const initial=useAppStore(s=>s.bindingLaunch);
  const [selectedTool, setSelectedTool] = useState<string|undefined>(initial?.id);
  useEffect(()=>{if(initial)setSelectedTool(initial.id);},[initial]);
  const dependency = useAppStore(s => s.dependency);
  const focusPlugin = useAppStore(s => s.focusPlugin);
  const {busy,error,setError,preview,remove,setRemove,pick,installedRevision,toggle,review,previewOfficial,loading} = usePackageReview();
  const pending = busy || !!preview || !!remove;
  const available = binlogTools(plugins);
  // The Binlog tools share one selector. Revalidate the specific tool on launch.
  const primary = available[0];
  const options = primary ? matchingConnections(plugins,primary,connections) : [];
  const conn = options.find(c => c.id === selectedConnectionId)
    ?? options.find(c => statuses[c.id]?.status === 'connected') ?? options[0];
  const driver = primary && matchingConnectors(plugins,primary)[0];

  function manage() {
    setError('');
    navigate('extensions');
  }
  function launch(plugin: Plugin) {
    if (!plugin.available) return;
    if (plugin.kind === 'protocol') return openProtocol(plugin.id);
    if (plugin.kind === 'connector') return newConnection(plugin.id);
    if (isBinlogTool(plugin)) {
      if (conn && matchingConnections(plugins,plugin,[conn]).length) openBinlog(conn.id, plugin.id);
      else {
        const provider = matchingConnectors(plugins,plugin)[0];
        if (provider) newConnection(provider.id,plugin);
      }
      return;
    }
    const views=toolViews(plugin.extension,'workbench');
    if(views.length===1)return useAppStore.getState().openToolWorkbench(plugin.id,views[0].id);
    setSelectedTool(plugin.id);
    navigate('tools');
  }
  const picker = driver && <div className="cb-row ct-connection">
    <Database size={16}/>MySQL 连接
    {conn ? <>
      <select aria-label="MySQL 连接" value={conn.id} onChange={e => selectConnection(e.target.value)}>
        {options.map(c => <option key={c.id} value={c.id}>
          {c.name} · {c.env.toUpperCase()} · {connectorFor(plugins, c)?.name}
        </option>)}
      </select>
      <span>{statuses[conn.id]?.status === 'connected' ? '已连接' : '未连接'}</span>
    </> : <span>暂无匹配的连接，请在下方选择工具并新建连接。</span>}
    <span className="cb-fill"/>
    {conn && <button className="ct-link" onClick={() => newConnection(driver.id,primary)}><Plus size={15}/>新建 MySQL 连接</button>}
  </div>;
  const blocked = plugins.filter(p => p.kind === 'tool' && p.enabled && !p.available);
  const scripts = localTools.filter(item => item.extension && plugins.some(p =>
    p.id === item.id && p.kind === 'tool' && p.available && p.runtime === 'extension'));
  const selected = scripts.find(item => item.id === selectedTool) ?? (!available.length ? scripts[0] : undefined);
  const workbenches=toolViews(selected?.extension,'workbench');
  const hasBindings=scripts.some(t=>t.extension && 'bindings' in t.extension.runtime);
  return <div className="cb-scroll">
    <div className="cb-home">
      {page === 'tools' && protocolPluginId ? <ProtocolWorkspace pluginId={protocolPluginId}/>
        : page === 'extensions' ? <ExtensionCenter busy={pending} error={!preview && !remove ? error : ''}
          clearError={() => setError('')} importLocal={pick} {...{previewOfficial,loading,installedRevision}}>
        <PluginLibrary key={[installedRevision,dependency?.id,focusPlugin].join('/')}
          focusId={dependency?.id ?? focusPlugin}
          actions={{ pending, hasMysql: !!conn, launch, toggle, remove: item => { setError(''); setRemove(item); } }}>
          {picker}
        </PluginLibrary>
      </ExtensionCenter> : <>
        <div className="cb-row cb-title">
          <div><h1>工具箱</h1></div>
          <span className="cb-fill"/>
          <Button onClick={manage}><Blocks/>管理扩展</Button>
        </div>
        {blocked.map(plugin => <article key={plugin.id} className="ct-row">
          <span className="ct-symbol"><Blocks/></span>
          <div className="ct-summary">
            <b>{plugin.name}</b>
            <p>{plugin.reason}</p>
            <PluginNeeds plugin={plugin} busy={busy}/>
          </div>
        </article>)}
        {available.length > 0 && scripts.length > 0 && <div className="cbui-tabs">
          <button className="cbui-tab" aria-pressed={!selected} onClick={() => setSelectedTool(undefined)}>专项工具</button>
          <button className="cbui-tab" aria-pressed={!!selected} onClick={() => setSelectedTool(selected?.id ?? scripts[0].id)}>{hasBindings?'连接与独立工具':'独立工具'}</button>
        </div>}
        {selected ? <>
          <div className="cb-row qs-selector">
            <label htmlFor="qs-select">{hasBindings?'选择工具':'选择独立工具'}</label>
            <select id="qs-select" value={selected.id} onChange={e => setSelectedTool(e.target.value)}>
              {scripts.map(item => <option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}
            </select>
            {workbenches.map(view=><Button key={view.id} onClick={()=>useAppStore.getState().openToolWorkbench(selected.id,view.id)}>
              <Blocks/>打开工作台 · {view.label}
            </Button>)}
          </div>
          <ExtensionRunner key={[selected.id,selected.version,selected.scriptHash].join('/')} tool={selected} initial={initial?.id===selected.id?initial:undefined}/>
        </> : <>
          {available.length > 0 && picker}
          {available.map(plugin => {
            const item = localTools.find(t => t.id === plugin.id);
            return <article key={plugin.id} className="ct-row">
              <span className="ct-symbol"><Blocks/></span>
              <div className="ct-summary">
                <div className="cb-row ex-line"><b>{plugin.name}</b>
                  <code>v{plugin.version}</code>
                </div>
                <p>{plugin.description}</p>
                <div className="cb-row">MySQL · 打开后只读检测日志和权限{item && <code>{filterLabel(item)}</code>}</div>
              </div>
              <Button onClick={() => launch(plugin)}>{conn ? '打开' : '新建连接'}<ArrowRight/></Button>
            </article>;
          })}
          {!available.length && !blocked.length && <div className="ct-empty"><Blocks/><b>暂无可用的工具</b>
            <p>请在扩展中心导入或启用工具。使用 Binlog 工具还需安装支持 MySQL 的连接器。</p>
            <Button variant="primary" onClick={manage}>前往扩展中心<ArrowRight size={14}/></Button>
          </div>}
        </>}
      </>}
    </div>
    {review}
  </div>;
}
