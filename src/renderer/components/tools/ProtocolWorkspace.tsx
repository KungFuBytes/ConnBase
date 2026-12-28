import { Button } from '../../design-system';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Network, Plus, RefreshCw, Send, Square, Trash2 } from 'lucide-react';
import type { ExtensionRuntime, LocalTool } from '../../../shared/types/localTools';
import type { ProtocolProfile, ScriptResult } from '../../../shared/types/pluginScript';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { pluginError, useExtensionActions } from './ExtensionActions';
import { ScriptOutput, TEXT_LIMIT, textBytes } from './ScriptRunner';

type Protocol = Extract<ExtensionRuntime, { type: 'protocol' }>;
type ProfileInput = Pick<ProtocolProfile, 'name' | 'host' | 'port'>;

export function ProtocolWorkspace({ pluginId }: { pluginId: string }) {
  const { localTools, navigate, plugins } = useAppStore();
  const plugin = plugins.find(p => p.id === pluginId && p.kind === 'protocol');
  const tool = localTools.find(t => t.id === pluginId);
  const runtime = tool?.extension?.runtime;
  if (!tool || !plugin?.available || runtime?.type !== 'protocol') return <div className="ct-empty">
    <Network/><b>{plugin?.reason ?? '协议连接器不可用'}</b>
    <Button onClick={() => navigate('extensions')}>管理扩展</Button>
  </div>;
  return <Workspace key={[tool.id, tool.version, tool.scriptHash].join('/')} tool={tool} runtime={runtime}/>;
}

function NewProfile({ runtime, save, busy }: { runtime: Protocol; save: (config: ProfileInput) => void; busy: boolean }) {
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState(String(runtime.defaultPort));
  const [error, setError] = useState('');
  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!name.trim()) return setError('请填写连接名称。');
    if (!host.trim() || /[\s/?#@]/.test(host.trim())) return setError('请填写主机名或 IP 地址，无需协议和路径。');
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return setError('端口必须是 1 至 65535 之间的整数。');
    save({ name:name.trim(), host:host.trim(), port:Number(port) });
  }
  return <form className="px-form" noValidate onSubmit={submit} onChange={() => setError('')}>
    <h2>新建连接</h2>
    <label>连接名称 <em aria-hidden="true">*</em>
      <input required aria-label="连接名称" disabled={busy} maxLength={100} placeholder="例如本机调试" value={name}
        autoComplete="off" onChange={e => setName(e.target.value)}/>
    </label>
    <div className="cb-row">
      <label>主机 <em aria-hidden="true">*</em>
        <input required aria-label="主机" disabled={busy} maxLength={253} placeholder="127.0.0.1" value={host}
          autoComplete="off" spellCheck={false} onChange={e => setHost(e.target.value)}/>
      </label>
      <label>端口 <em aria-hidden="true">*</em>
        <input required aria-label="端口" disabled={busy} inputMode="numeric" value={port}
          autoComplete="off" onChange={e => setPort(e.target.value)}/>
      </label>
    </div>
    <p>名称最多 100 个字符。主机填写域名或 IP，端口范围为 1 至 65535。保存后可手动连接。</p>
    <p className={runtime.tls ? '' : 'px-warning'}>{runtime.tls
      ? '插件固定使用 TLS。请核对服务器地址。'
      : '此插件使用明文 TCP。请勿发送密码、密钥或其他敏感信息。'}</p>
    {error && <div role="alert" className="ct-error">{error}</div>}
    <Button type="submit" variant="primary" disabled={busy}>保存连接</Button>
  </form>;
}

function Workspace({ tool, runtime }: { tool: LocalTool; runtime: Protocol }) {
  const navigate = useAppStore(s => s.navigate);
  const [profiles, setProfiles] = useState<ProtocolProfile[]>();
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [text, setText] = useState('');
  const [output, setOutput] = useState<ScriptResult>();
  const [stopped, setStopped] = useState(false);
  const task = useRef(0);
  const load = useRef(0);
  const request = useRef<string | null>(null);
  const current = profiles?.find(p => p.id === selected);
  const controls = useExtensionActions(tool, !!busy);
  const locked = !!busy || controls.busy;
  const api = getApi().plugins;
  const bytes = textBytes(text);

  function choose(id: string) {
    setSelected(id);
    setOutput(undefined);
    setText('');
    setDeleting(false);
    setError('');
    setStopped(false);
  }
  async function refresh() {
    const revision = ++load.current;
    try {
      const rows = await api.protocolList(tool.id);
      if (revision !== load.current) return;
      setProfiles(rows);
      setSelected(last => last === undefined ? rows[0]?.id ?? '' : last);
    } catch (err) {
      if (revision === load.current) setError(pluginError(err));
    }
  }
  useLayoutEffect(() => () => {
    task.current++;
    load.current++;
    const id = request.current;
    request.current = null;
    if (id) void api.cancel(id).catch(() => {});
  }, []);
  useEffect(() => {
    const unsubscribe=api.onProtocolChange(id=>{if (id===tool.id) void refresh();});
    void refresh();
    return unsubscribe;
  }, [tool.id]);
  useEffect(() => {
    if (selected && !current) choose('');
    if (current?.connected) setDeleting(false);
  }, [selected, current?.connected]);

  async function perform(name: string, action: () => Promise<void>) {
    if (locked) return;
    const revision = ++task.current;
    load.current++;
    setBusy(name); setError(''); setStopped(false);
    try { await action(); }
    catch (err) { if (revision === task.current) setError(pluginError(err)); }
    finally {
      if (revision === task.current) {
        request.current = null;
        await refresh();
        if (revision === task.current) setBusy('');
      }
    }
  }
  function stop() {
    const id = request.current;
    if (!id) return;
    const revision = ++task.current;
    request.current = null;
    setBusy('cancel');
    void api.cancel(id).then(() => {
      if (task.current === revision) setStopped(true);
    }).catch(err => {
      if (task.current === revision) setError(pluginError(err));
    }).finally(() => {
      if (task.current === revision) { setBusy(''); void refresh(); }
    });
  }
  function send() {
    if (!current?.connected || !text || bytes > TEXT_LIMIT) return;
    void perform('send', async () => {
      setOutput(undefined);
      const id = crypto.randomUUID();
      request.current = id;
      const result = await api.protocolSend(current.id, text, id);
      if (request.current === id) setOutput(result);
    });
  }
  return <section className="px-workspace" aria-label="协议连接">
    <div className="cb-row cb-title">
      <span className="ct-symbol"><Network size={21}/></span>
      <div className="ct-summary"><h1>{tool.name}</h1><p>协议连接器 · v{tool.version} · {runtime.tls ? 'TLS' : '明文 TCP'}</p></div>
      <Button onClick={() => navigate('tools')}><ArrowLeft/>返回工具箱</Button>
    </div>
    {controls.controls}
    <div className="px-layout">
      <aside>
        <div className="cb-row">
          <b>已保存的连接</b><span className="cb-fill"/>
          <button aria-label="刷新连接" className="ct-link" disabled={locked} onClick={() => { setError(''); void refresh(); }}><RefreshCw size={15}/></button>
        </div>
        <Button disabled={locked || !profiles} onClick={() => choose('')}><Plus/>新建连接</Button>
        {!profiles?.length && <p>{profiles ? '暂无保存的连接' : '正在读取连接…'}</p>}
        {profiles?.map(p => <button key={p.id} className="px-profile" aria-pressed={p.id === selected}
          disabled={locked} onClick={() => choose(p.id)}>
          <b>{p.name}</b><span>{p.host} · {p.port}</span>
          <span className="ex-tag" data-kind={p.connected ? 'active' : 'muted'}>{p.connected ? '已连接' : '未连接'}</span>
        </button>)}
      </aside>
      <div className="px-detail">
        {error && <div role="alert" className="ct-error">{error}</div>}
        {profiles && (!current ? <NewProfile runtime={runtime} busy={locked}
          save={config => void perform('save', async () => {
            const saved = await api.protocolSave({ ...config, pluginId:tool.id });
            setProfiles(rows => [...(rows ?? []), saved]);
            choose(saved.id);
          })}/> : <>
          <div className="cb-row">
            <div className="ct-summary">
              <h2>{current.name}</h2>
              <p>{current.host} · {current.port} · {runtime.tls ? 'TLS' : '明文 TCP'}</p>
            </div>
            {current.connected ? <Button disabled={locked}
              onClick={() => void perform('disconnect', async () => {await api.protocolDisconnect(current.id); choose(current.id);})}>断开</Button>
              : !deleting && <>
                <Button disabled={locked} onClick={() => setDeleting(true)}><Trash2/>删除</Button>
                <Button variant="primary" disabled={locked}
                  onClick={() => void perform('connect', () => api.protocolConnect(current.id))}>{busy === 'connect' ? '连接中…' : '连接'}</Button>
              </>}
          </div>
          {deleting && !current.connected && <div className="cb-row px-confirm">
            <span>将删除本机保存的连接「{current.name}」。</span><span className="cb-fill"/>
            <Button disabled={locked} onClick={() => setDeleting(false)}>取消</Button>
            <Button variant="danger" disabled={locked}
              onClick={() => void perform('delete', async () => {await api.protocolDelete(current.id);choose('');})}>确认删除</Button>
          </div>}
          <div className="px-send">
            <div className="cb-row">
              <label htmlFor="px-send-text">发送文本</label><span className="cb-fill"/>
              <span className={bytes > TEXT_LIMIT ? 'px-warning' : ''}>{bytes > TEXT_LIMIT ? '已超出 64 KiB，请缩短输入' : bytes.toLocaleString() + ' / ' + TEXT_LIMIT.toLocaleString() + ' 字节'}</span>
            </div>
            <textarea id="px-send-text" value={text} disabled={locked || !current.connected} rows={5}
              placeholder={current.connected ? '输入要交给协议插件编码的文本' : '请先连接服务器'} spellCheck={false}
              onChange={e => {setText(e.target.value);setOutput(undefined);setStopped(false);}}/>
            <div className="cb-row">
              <p>发送前请在确认窗口核对实际字节。{!runtime.tls && '明文连接，请勿发送敏感信息。'}</p>
              <span className="cb-fill"/>
              {busy === 'send' ? <Button onClick={stop}><Square/>停止</Button>
                : <Button variant="primary" disabled={locked || !current.connected || !text || bytes > TEXT_LIMIT} onClick={send}><Send/>发送</Button>}
            </div>
          </div>
          <b>响应结果</b>
          <div className="px-response" aria-live="polite">
            {output ? <ScriptOutput value={output}/> : <p className="qs-none">{busy === 'send'
              ? '等待确认或服务器响应…' : stopped ? '已停止，本次响应已丢弃。' : '发送后在此查看结果。'}</p>}
          </div>
        </>)}
      </div>
    </div>
  </section>;
}
