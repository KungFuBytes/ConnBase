import React, { useRef, useState } from 'react';
import type {
  McpBridgeConfig, McpBridgeStatus, McpClient, McpClientChange, McpClientPolicy, McpToolOption,
} from '../../../shared/types/agent';
import { formatError } from '../../../shared/utils/formatters';
import { isProduction } from '../../../shared/utils/production';
import { Alert, Button, Field, Input, Select } from '../../design-system';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';

interface Props {
  config: McpBridgeConfig;
  status: McpBridgeStatus | null;
  busy: boolean;
  copy: (id: string, text: string, label: string) => Promise<void>;
}

function policy(client?: McpClient): McpClientPolicy {
  if (!client) return { name: '', discovery: 'auto', connections: [], tools: [] };
  const { name, discovery, connections, tools } = client;
  return { name, discovery, connections, tools };
}

function toggle(values: string[], key: string) {
  return values.includes(key) ? values.filter(value => value !== key) : [...values, key];
}

function Option({ label, checked, disabled, onChange }: {
  label: string; checked: boolean; disabled?: boolean; onChange: () => void;
}) {
  return <label className="flex items-start gap-2 py-1 cursor-pointer has-[:disabled]:opacity-60">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={onChange}
      className="mt-0.5 shrink-0 accent-[var(--cb-primary)]" />
    <span className="min-w-0 break-all">{label}</span>
  </label>;
}

function ToolScope({ options, selected, onChange }: {
  options: McpToolOption[]; selected: string[]; onChange: (next: string[]) => void;
}) {
  const plugins = [...new Set(options.flatMap(t => t.pluginId ? [t.pluginId] : []))];
  const groups = ['builtin:*', 'plugin:*', ...plugins.map(id => 'plugin:' + id + ':*')];
  const missing = selected.filter(s => !groups.includes(s) && !options.some(t => t.name === s));
  const option = (key: string, label: string, inherited = false) =>
    <Option key={key} label={label} checked={inherited || selected.includes(key)} disabled={inherited}
      onChange={() => onChange(toggle(selected, key))} />;
  return <fieldset className="min-w-0">
    <legend className="font-medium">工具</legend>
    <div className="max-h-44 overflow-y-auto pr-1">
      {option('builtin:*', '全部内置只读工具（含新增）')}
      {options.filter(t => !t.pluginId).map(t => option(t.name, t.name, selected.includes('builtin:*')))}
      {option('plugin:*', '全部获准插件工具（含新增）')}
      {plugins.map(id => {
        const group = 'plugin:' + id + ':*';
        const all = selected.includes('plugin:*');
        return <div key={id} className="pl-2">
          {option(group, id + ' 的全部工具（含新增）', all)}
          {options.filter(t => t.pluginId === id).map(t =>
            option(t.name, t.label + ' · ' + t.name, all || selected.includes(group)))}
        </div>;
      })}
      {missing.map(key => option(key, key + '（暂不可用，取消勾选可移除）'))}
    </div>
  </fieldset>;
}

function ClientSecret({ token, status, copy, done }: Pick<Props, 'status' | 'copy'> & {
  token: string; done: () => void;
}) {
  function copyConfig(kind: 'http' | 'stdio') {
    if (!status) return;
    const connbase = kind === 'http'
      ? { url: status.mcpEndpoint, headers: { Authorization: 'Bearer ' + token } }
      : { command: 'node', args: [status.cliScriptPath, 'mcp', '--bridge-file', status.bridgeFilePath],
          env: { NEXUS_BRIDGE_TOKEN: token } };
    void copy(kind, JSON.stringify({ mcpServers: { connbase } }, null, 2), '客户端配置');
  }
  return <div className="space-y-2">
    <Alert tone="warning">令牌只在这里提供一次。复制的配置含令牌，请保存在客户端本地。关闭后如有遗失，需重置令牌。</Alert>
    {!status?.running && <p>服务已停止。请先开启本机桥接，或单独复制令牌。</p>}
    {status?.running && <p className="break-all">{status.mcpEndpoint} · 使用 stdio 需安装 Node.js。</p>}
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="primary" disabled={!status?.running} onClick={() => copyConfig('http')}>复制 HTTP 配置</Button>
      <Button size="sm" disabled={!status?.running} onClick={() => copyConfig('stdio')}>复制 stdio 配置</Button>
      <Button size="sm" onClick={() => void copy('mcp-token', token, '客户端令牌')}>复制令牌</Button>
      <Button size="sm" onClick={done}>完成</Button>
    </div>
  </div>;
}

export function McpClients({ config, status, busy, copy }: Props) {
  const connections = useAppStore(s => s.connections);
  const reload = useAppStore(s => s.loadAgentConfig);
  const refresh = useAppStore(s => s.refreshMcpStatus);
  const toast = useAppStore(s => s.pushToast);
  const [id, setId] = useState(config.clients[0]?.id || '');
  const [draft, setDraft] = useState(() => policy(config.clients[0]));
  const [confirm, setConfirm] = useState<'rotate' | 'remove'>();
  const [secret, setSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const cancel = useRef<HTMLButtonElement>(null);
  const client = config.clients.find(c => c.id === id);
  const dirty = JSON.stringify(draft) !== JSON.stringify(policy(client));
  const allowed = connections.filter(c => (!config.excludeProd || !isProduction(c)) &&
    (!config.allowedConnectionIds.length || config.allowedConnectionIds.includes(c.id)));
  const all = draft.connections.includes('*');

  function select(item?: McpClient) {
    setId(item?.id || '');
    setDraft(policy(item));
    setError('');
    setConfirm(undefined);
    setSecret('');
  }

  async function submit(change: McpClientChange) {
    setSaving(true);
    setError('');
    try {
      const receipt = await getApi().mcp.changeClient(change);
      setConfirm(undefined);
      if (change.kind === 'remove') select(config.clients.find(c => c.id !== change.id));
      else {
        setId(receipt.id);
        if ('policy' in change) setDraft(change.policy);
        setSecret(receipt.token || '');
      }
      await Promise.all([reload(), refresh()]);
      if (!receipt.token) toast({ level: 'success', title: change.kind === 'remove' ? '已撤销客户端' : '已更新权限，请让客户端重新连接' });
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSaving(false);
    }
  }

  const action = confirm === 'rotate' ? '重置令牌' : '撤销客户端';
  const value = { ...draft, name: draft.name.trim() };
  return <section aria-label="MCP 客户端" className="p-4 rounded-xl border border-[var(--cb-border)] bg-[var(--cb-panel)] text-xs space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold break-all">MCP 客户端{secret && ' · ' + draft.name}</h3>
      {!secret && <Select aria-label="选择客户端" className="max-w-[60%]" size="sm" value={id}
        disabled={busy || saving || dirty || !!confirm} onChange={e => select(config.clients.find(c => c.id === e.target.value))}>
        <option value="">新建客户端</option>
        {config.clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </Select>}
    </div>
    {error && <Alert tone="danger">{error}</Alert>}
    {secret ? <ClientSecret token={secret} status={status} copy={copy} done={() => setSecret('')} /> :
      <fieldset disabled={busy || saving} className="min-w-0 space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field label="客户端名称">
            <Input size="sm" value={draft.name} maxLength={48} placeholder="例如 Cursor" disabled={!!confirm}
              onChange={e => setDraft({ ...draft, name: e.target.value })} />
          </Field>
          <Field label="插件工具发现方式">
            <Select size="sm" value={draft.discovery} disabled={!!confirm}
              onChange={e => setDraft({ ...draft, discovery: e.target.value as McpClientPolicy['discovery'] })}>
              <option value="auto">自动（超过 40 项按需加载）</option>
              <option value="flat">直接列出</option>
              <option value="lazy">按需加载</option>
              <option value="both">同时提供两种方式</option>
            </Select>
          </Field>
        </div>
        <p className="text-[var(--cb-secondary)] leading-relaxed">每项留空即无权访问。连接受全局范围限制，插件工具需先在扩展中心允许 MCP 调用。</p>
        <fieldset disabled={!!confirm} className="grid grid-cols-2 gap-3 min-w-0 border-y border-[var(--cb-border)] py-2">
          <fieldset className="min-w-0">
            <legend className="font-medium">连接</legend>
            <div className="max-h-44 overflow-y-auto pr-1">
              <Option label="全局允许的全部连接（含新增）" checked={all}
                onChange={() => setDraft({ ...draft, connections: all ? [] : ['*'] })} />
              {allowed.map(c => <Option key={c.id} label={c.name + ' · ' + c.env}
                checked={all || draft.connections.includes(c.id)} disabled={all}
                onChange={() => setDraft({ ...draft, connections: toggle(draft.connections, c.id) })} />)}
              {draft.connections.filter(k => k !== '*' && !allowed.some(c => c.id === k)).map(k =>
                <Option key={k} label={k + '（暂不可用，取消勾选可移除）'} checked
                  onChange={() => setDraft({ ...draft, connections: toggle(draft.connections, k) })} />)}
            </div>
          </fieldset>
          <ToolScope options={status?.tools ?? []} selected={draft.tools} onChange={tools => setDraft({ ...draft, tools })} />
        </fieldset>
        {confirm && client ? <div className="flex flex-wrap gap-2 items-center">
          <p className="w-full break-all" role="alert">{action}后，{client.name} 的旧令牌和当前会话将立即失效，运行中的请求会停止。</p>
          <Button size="sm" ref={cancel} onClick={() => setConfirm(undefined)}>取消</Button>
          <Button size="sm" variant="danger" onClick={() => void submit({ kind: confirm, id })}>确认{action}</Button>
        </div> : <div className="flex flex-wrap gap-2 items-center">
          <Button size="sm" variant="primary" busy={saving} disabled={!value.name || !dirty || (!!id && !client)}
            onClick={() => void submit(id ? { kind: 'update', id, policy: value } : { kind: 'create', policy: value })}>
            {id ? '保存权限' : '创建客户端'}
          </Button>
          {dirty && <Button size="sm" onClick={() => select(client)}>放弃修改</Button>}
          {client && !dirty && <>
            <Button size="sm" onClick={() => {setConfirm('rotate'); requestAnimationFrame(() => cancel.current?.focus());}}>重置令牌</Button>
            <Button size="sm" variant="ghost" onClick={() => {setConfirm('remove'); requestAnimationFrame(() => cancel.current?.focus());}}>撤销客户端</Button>
            <span className="text-[var(--cb-muted)] break-all">ID · {client.id.slice(0,8)}</span>
          </>}
        </div>}
      </fieldset>}
  </section>;
}
