import { useEffect, useState } from 'react';
import type { DiagnosticState } from '../../../shared/types/diagnostics';
import { Alert, Button } from '../../design-system';
import { getApi } from '../../services/api';

export function DiagnosticSettings() {
  const api = getApi().diagnostics;
  const [state, setState] = useState<DiagnosticState>();
  const [busy, setBusy] = useState(false);
  const [changing, setChanging] = useState<boolean>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const off = api.subscribe(next => { if (active) setState(next); });
    api.state().then(next => { if (active) setState(next); })
      .catch(() => { if (active) setError('无法读取异常收集设置，请重新打开。'); });
    return () => { active = false; off(); };
  }, [api]);
  const change = async (enabled: boolean) => {
    setChanging(enabled);
    setError('');
    try { setState(await api.configure(enabled)); }
    catch { setError('操作未完成，请检查本地文件权限后重试。'); }
    finally { setChanging(undefined); }
  };
  const retry = async () => {
    setBusy(true);
    setError('');
    try { await api.retry(); }
    catch { setError('暂时无法重试，请稍后再试。'); }
    finally { setBusy(false); }
  };

  return <section className="cbui-stack cb-diagnostics" aria-label="异常收集">
    {state && <>
      <label>
        <input type="checkbox" checked={changing ?? state.enabled} disabled={changing !== undefined || state.blocked}
          aria-describedby="diagnostic-details" onChange={e => void change(e.target.checked)} />
        {state.destination ? '收集并上报客户端和插件异常' : '仅在本机收集客户端和插件异常'}
      </label>
      <div id="diagnostic-details">
        {state.destination && <>接收地址 {state.destination}<br /></>}
        仅记录异常类别、系统平台、架构、客户端版本及插件标识和版本。不含报错原文、堆栈、SQL 或连接信息。关闭即清除本地记录。
      </div>
      {state.enabled && state.pending > 0 && <div className="cb-diagnostic-pending">
        <span>待上报 {state.pending} 条</span>
        <Button variant="ghost" disabled={busy || changing !== undefined} onClick={retry}>立即重试</Button>
      </div>}
      {state.enabled && state.recent.length > 0 && <details>
        <summary>最近异常（{state.recent.length}）</summary>
        {state.recent.map((row, index) => <div key={index}>
          {new Date(row.at).toLocaleString()} · {row.label} {row.plugin}
        </div>)}
      </details>}
    </>}
    {(error || state?.error) && <Alert tone="warning">{error || state?.error}</Alert>}
  </section>;
}
