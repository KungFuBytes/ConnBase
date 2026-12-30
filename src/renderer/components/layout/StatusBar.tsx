import React from 'react';
import {BetaFeedback} from './BetaFeedback';
import { Lock, Plug, Shield, Wifi } from 'lucide-react';
import { ENV_META } from '../../../shared/types/connection';
import { useAppStore } from '../../store/useAppStore';

export const StatusBar: React.FC = () => {
  const connectorList = useAppStore(s=>s.plugins);
  const connections = useAppStore((s) => s.connections);
  const statuses = useAppStore((s) => s.statuses);
  const selectedConnectionId = useAppStore((s) => s.selectedConnectionId);
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const mcpStatus = useAppStore((s) => s.mcpStatus);
  const setAgentModalOpen = useAppStore((s) => s.setAgentModalOpen);

  const activeTab = tabs.find((t) => t.id === activeTabId);
  const connId = activeTab?.connectionId || selectedConnectionId;
  const conn = connections.find((c) => c.id === connId);
  const status = conn ? statuses[conn.id] : undefined;
  const [protocolCount,setProtocolCount]=React.useState(0);
  React.useEffect(()=>{
    const plugins=window.nexusApi?.plugins;
    if (!plugins) return;
    let initial=true;
    const unsubscribe=plugins.onProtocolChange((_id,count)=>{
      initial=false;
      setProtocolCount(count);
    });
    void plugins.protocolCount().then(count=>{if (initial) setProtocolCount(count);}).catch(()=>{});
    return ()=>{initial=false; unsubscribe();};
  },[]);
  const forwards=connections.flatMap(c=>{
    const state=statuses[c.id];
    const f=state?.status==='connected'&&state.sshForward;
    return f&&f.lan?[c.name+' · '+f.lan.address+':'+f.port+' · 仅 '+f.lan.peer]:[];
  });
  const connectedCount = Object.values(statuses).filter((s) => s.status === 'connected').length + protocolCount;

  return (
    <footer className="cb-status shrink-0 flex items-center justify-between px-3 text-[11px] border-t border-[var(--cb-border)] bg-[var(--cb-sidebar)] text-[var(--cb-secondary)] select-none">
      <div className="flex items-center gap-3 min-w-0">
        {conn && status?.status === 'connected' ? (
          <>
            <span className="inline-flex items-center gap-1.5 text-[var(--cb-success)] font-medium">
              <Wifi className="w-3 h-3" />
              已连接
            </span>
            <span className="truncate"
              title={[connectorList.find(p => p.id === conn.connectorId)?.name ?? conn.type,
                status.serverVersion, status.latencyMs !== undefined && status.latencyMs + ' ms'].filter(Boolean).join(' · ')}>
              {conn.name}
            </span>
            {conn.readOnly && (
              <span className="inline-flex items-center gap-1 text-[var(--cb-warning)] font-medium">
                <Lock className="w-3 h-3" />
                只读模式
              </span>
            )}
            {(status.sshActive || status.networkLayers) && (
              <span className="inline-flex items-center gap-1 text-[var(--cb-info)]">
                <Shield className="w-3 h-3" />
                {status.networkLayers ? '网络路由 · '+status.networkLayers+' 跳' : 'SSH 隧道'}
                {status.sshForward&&<span className="select-text" title="本机连接地址">127.0.0.1:{status.sshForward.port}</span>}
              </span>
            )}
          </>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-[var(--cb-muted)]">
            {connectedCount ? <Wifi className="w-3 h-3 text-emerald-500" /> : <span className="cb-idle-dot" />}
            {connectedCount ? `${connectedCount} 个活跃连接` : '就绪'}
          </span>
        )}
      </div>

      <div className="flex items-center gap-3 shrink-0">
        {!!forwards.length&&<span className="text-[var(--cb-warning)] whitespace-nowrap" tabIndex={0}
          title={[...forwards,'断开对应连接即可停止转发。'].join('\n')}>局域网转发 · {forwards.length}</span>}
        {conn && (
          <span
            className="font-semibold"
            style={{ color: ENV_META[conn.env].color }}
          >
            {ENV_META[conn.env].label}
          </span>
        )}
        {activeTab?.database && (
          <span className="text-[var(--cb-muted)]">DB: {activeTab.database}</span>
        )}
        <button
          type="button"
          onClick={() => setAgentModalOpen(true, 'mcp')}
          title={mcpStatus?.running ? 'MCP / CLI 运行中，端口 ' + mcpStatus.port : 'MCP / CLI 已停用，点击配置'}
          className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded hover:bg-[var(--cb-hover)] transition-colors ${
            mcpStatus?.running
              ? 'text-[var(--cb-success)]'
              : 'text-[var(--cb-muted)]'
          }`}
        >
          <Plug className="w-3 h-3" />
          <span>MCP / CLI{mcpStatus?.running ? ' 运行中' : ''}</span>
        </button>
        <BetaFeedback/>
      </div>
    </footer>
  );
};
