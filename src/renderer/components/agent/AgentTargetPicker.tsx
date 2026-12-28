import { isProduction } from '../../../shared/utils/production';
import React, { useEffect, useRef, useState } from 'react';
import type { AgentReadScope } from '../../../shared/types/agent';
import { ENV_META, type ConnectionConfig } from '../../../shared/types/connection';
import { databaseReadTools, matchesAgentTarget } from '../../../shared/utils/agentTargets';
import { formatError } from '../../../shared/utils/formatters';
import { Button, Dialog, DialogBody, DialogFooter } from '../../design-system';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import type { AgentReadBinding } from './agentSessions';

function describe(c: ConnectionConfig) {
  return [c.name, ENV_META[c.env].label, c.type, c.database, c.id].filter(Boolean).join(' · ');
}

export function AgentTargetPicker({ onClose, onAuthorized }: {
  onClose: () => void;
  onAuthorized: (binding: AgentReadBinding) => void;
}) {
  const connections = useAppStore(s => s.connections);
  const statuses = useAppStore(s => s.statuses);
  const config = useAppStore(s => s.agentConfig);
  const profile = config?.profiles.find(p => p.id === config.activeProfileId);
  const candidates = connections.filter(c => databaseReadTools(c.type).length);
  const [selected, setSelected] = useState<AgentReadScope['targets']>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const stale = selected.some(t => !matchesAgentTarget(t, candidates.find(c => c.id === t.connectionId), statuses[t.connectionId]));
  const prod = selected.some(t => candidates.some(c => c.id === t.connectionId && isProduction(c)));
  const [confirmed, setConfirmed] = useState(false);

  async function authorize() {
    if (!config || !profile || busy || stale || selected.length < 2 || (prod && !confirmed)) return;
    const { id, kind, baseUrl, model } = profile;
    const scope: AgentReadScope = {
      targets: selected, recipient: { id, kind, baseUrl, model }, productionConfirmed: prod && confirmed,
      schemaOnlyPrivacy: config.schemaOnlyPrivacy, offlineMode: config.offlineMode,
    };
    const labels = selected.map(t => describe(candidates.find(c => c.id === t.connectionId)!));
    setBusy(true);
    try {
      const grant = await getApi().agent.authorizeTargets(scope);
      if (!mounted.current) { await getApi().agent.releaseTargets(grant); return; }
      onAuthorized({ grant, scope, labels });
    } catch (e) {
      setError(formatError(e));
      setBusy(false);
    }
  }

  return <Dialog open title="多连接只读分析" onClose={() => { if (!busy) onClose(); }}
    description="选择至少两个在线数据库。新对话只可读取所选连接，不会自动连接、执行写入或调用扩展。">
    <DialogBody>
      <div className="cbai-targets">
        <p>接收模型 · {profile?.model} · {profile?.baseUrl}</p>
        <p className="cbai-muted">{config?.schemaOnlyPrivacy ? '结构保护已开启，查询结果只发送结构与数量。' :
          '模型可收到所选连接的标识、名称、结构和查询结果，可能含业务数据。'}</p>
        {candidates.map(c => {
          const state = statuses[c.id];
          const online = state?.status === 'connected' && !!state.connectedAt;
          const checked = selected.some(t => t.connectionId === c.id);
          return <label key={c.id}>
            <input type="checkbox" checked={checked} disabled={busy || (!checked && !online)}
              onChange={() => {
                setConfirmed(false);
                setError('');
                setSelected(checked ? selected.filter(t => t.connectionId !== c.id) :
                  [...selected, { connectionId: c.id, connectionRevision: c.updatedAt, connectedAt: state.connectedAt! }]);
              }}/>
            <span>{describe(c)}{!online && ' · 离线'}</span>
          </label>;
        })}
        {candidates.filter(c => statuses[c.id]?.status === 'connected').length < 2 &&
          <p>请先在工作台连接要比较的数据库。</p>}
        {prod && <label>
          <input type="checkbox" checked={confirmed} disabled={busy} onChange={e => setConfirmed(e.target.checked)}/>
          我确认允许此模型读取勾选的 PROD 生产连接
        </label>}
        {stale && <p role="alert">连接已变化，请重新选择。 <button className="cbai-link"
          onClick={() => { setSelected([]); setConfirmed(false); }}>清除选择</button></p>}
        {error && <p role="alert">{error}</p>}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
      <Button variant="primary" disabled={!profile || busy || stale || selected.length < 2 || (prod && !confirmed)}
        onClick={authorize}>授权只读分析（{selected.length}）</Button>
    </DialogFooter>
  </Dialog>;
}
