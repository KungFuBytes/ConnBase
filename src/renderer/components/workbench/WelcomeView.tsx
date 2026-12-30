import {dataAvailable} from '../../desktop';
import { useState } from 'react';
import { ArrowRight, Check, FileClock, FolderOpen, FolderInput, Loader2, Network, Plus, Search, Settings2, Upload, X } from 'lucide-react';
import { independentServices, offersConnection, isBinlogTool, connectorFor, enabledConnectors, matchingConnections } from '../../../shared/plugins/catalog';
import { ENV_META } from '../../../shared/types/connection';
import { Alert, Button } from '../../design-system';
import { useAppStore } from '../../store/useAppStore';
import { DbIcon } from '../common/DbIcon';
import { ConnectionTags } from '../common/ConnectionTags';
import { filterConnections } from '../common/connectionSearch';
import { usePackageReview } from '../tools/ToolCenter';
import { ConnectionDrawing } from './ConnectionDrawing';
import './welcome.css';

function ConnectorSetup({installed, first}: {installed:boolean; first:boolean}) {
  const { navigate, importConnections } = useAppStore();
  const { busy, error, pick, review } = usePackageReview();
  return <section className="wb-setup">
    <div className="wb-prompt">
      {first && <h1>连接工作台</h1>}
      <p>{installed ? '连接器已停用或不可用' : '还没有安装连接器'}</p>
      <div className="cbui-row">
        {installed && <Button variant="primary" onClick={()=>navigate('extensions')}>管理连接器</Button>}
        <Button variant={installed ? 'secondary' : 'primary'} onClick={pick} disabled={busy}><FolderInput/>导入连接器</Button>
        {first && <Button variant="ghost" onClick={importConnections}><Upload/>导入连接配置</Button>}
      </div>
      {error && !review && <Alert tone="danger">{error}</Alert>}
    </div>
    {first && <ConnectionDrawing/>}
    {review}
  </section>;
}

function SavedConnections() {
  const {connections, groups, plugins, statuses, connect, openConnectionModal, openBinlog, setSidebarTab,
    selectConnection, resolveDependency, navigate, selectedConnectionId} = useAppStore();
  const [filter, setFilter] = useState('');
  const engines = enabledConnectors(plugins);
  const analyzers = plugins.filter(p => p.kind === 'tool' && isBinlogTool(p) && p.available);
  const binlog = analyzers.length === 1 ? analyzers[0] : undefined;
  const { matches: visible, groupTitle } = filterConnections(connections, groups, filter);
  return <section className="wb-connections">
    <div className="wb-section">
      <h2>我的连接</h2>
      <div className="wb-filter">
        <Search/><input aria-label="筛选连接" placeholder="搜索连接" title="按名称、分组、标签、主机或数据库搜索" value={filter} onChange={e=>setFilter(e.target.value)}
          onKeyDown={e=>{if(e.key==='Escape') setFilter('');}}/>
        {filter && <button aria-label="清空筛选" onClick={()=>setFilter('')}><X/></button>}
      </div>
    </div>
    <div className="cb-saved">
      {visible.map(c => {
        const plugin = connectorFor(plugins,c);
        const state = statuses[c.id]?.status;
        const available = plugin?.available;
        const edit = engines.some(p => p.driver === c.type);
        const group = groupTitle(c);
        const detail = [c.name, plugin?.name ?? c.type, group, c.tags?.join('、'), ENV_META[c.env].label].filter(Boolean).join(' · ');
        const choose = () => { setSidebarTab('explorer'); selectConnection(c.id); };
        return <div className="cb-row" key={c.id} data-current={selectedConnectionId===c.id}>
          <button className="wb-record" onClick={choose} title={detail}>
            <DbIcon type={c.type} size={22} />
            <strong>{c.name}</strong>
            {group && <span className="wb-group" title={group}>{group}</span>}
            <ConnectionTags tags={c.tags} />
          </button>
          {c.env !== 'local' && <span className="wb-env" data-env={c.env}>{ENV_META[c.env].label}</span>}
          <div className="wb-actions">
            {!available ? <button className="ct-link" onClick={() => c.connectorId
              ? resolveDependency({id:c.connectorId,taskName:c.name,driver:c.type})
              : navigate('extensions')}>
              {plugin?.reason || '缺少原连接器'} · 管理插件
            </button> : <>
              {dataAvailable && binlog?.kind==='tool' && state==='connected' && matchingConnections(plugins,binlog,[c]).length > 0 && <Button variant="ghost" size="sm" onClick={()=>openBinlog(c.id,binlog.id)}><FileClock/>{binlog.name}</Button>}
              <Button size="sm" className="wb-connect" disabled={state==='connecting'} data-state={state}
                onClick={()=>{ choose(); if (state!=='connected') void connect(c.id); }}>
                {state==='connected' ? <><Check/>已连接</> : state==='connecting' ? <><Loader2 className="animate-spin"/>连接中…</> : '连接'}
              </Button>
            </>}
            {edit && <Button variant="ghost" size="sm" onClick={()=>openConnectionModal(c)} title="编辑连接" aria-label={'编辑连接 '+c.name}><Settings2/></Button>}
          </div>
        </div>;
      })}
      {!visible.length && <p role="status">没有匹配的连接</p>}
    </div>
  </section>;
}

export function WelcomeView() {
  const { connections, openConnectionModal, importConnections, plugins, newConnection, navigate, openProtocol } = useAppStore();
  const engines = enabledConnectors(plugins);
  const protocols = plugins.filter(p => p.kind === 'protocol' && p.available);
  const count = engines.length + protocols.length;
  const installed = plugins.some(offersConnection);
  const files=independentServices(plugins);
  const first = !connections.length && !count && !files.length;
  return <div className="cb-scroll wb-home" data-start={first}>
    <div className="wb-content">
      {!first && <header className="wb-title">
        <h1>连接工作台</h1>
        <Button onClick={importConnections}><Upload/>导入连接配置</Button>
        {count>0 && <Button variant="primary" onClick={()=>openConnectionModal()}><Plus/>新建连接</Button>}
      </header>}
      {connections.length>0 && <SavedConnections/>}
      {!!files.length && <section className="wb-create" aria-label="独立文件服务">
        <div className="wb-section"><h2>文件服务</h2></div>
        <div className="cb-engines">
          {files.map(({plugin,provider})=><button key={plugin.id+'/'+provider.id}
            title={plugin.name+' · '+provider.rootUri} onClick={()=>useAppStore.getState().openIndependentFiles(plugin.id,provider.id)}>
            <FolderOpen size={18}/><span>{provider.label} · {plugin.name}</span><ArrowRight/>
          </button>)}
        </div>
      </section>}
      {count ? <section className="wb-create">
        <div className="wb-section">
          <h2>快速新建</h2>
          <button className="ct-link" onClick={()=>navigate('extensions')}>管理插件<ArrowRight size={14}/></button>
        </div>
        <div className="cb-engines">
          {engines.map(p => <button key={p.id} data-connector={p.id} title={[p.name, p.id, 'v' + p.version].join(' · ')} onClick={()=>newConnection(p.id)}>
            <DbIcon type={p.driver} size={20}/><span>{p.name}</span><Plus/>
          </button>)}
          {protocols.map(p => <button key={p.id} data-connector={p.id} title={p.name+' · '+p.id} onClick={()=>openProtocol(p.id)}>
            <Network size={20}/><span>{p.name}</span><Plus/>
          </button>)}
        </div>
      </section> : <ConnectorSetup installed={installed} first={first}/>}
    </div>
  </div>;
}
