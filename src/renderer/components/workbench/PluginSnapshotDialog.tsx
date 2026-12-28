import React, { useLayoutEffect, useRef, useState } from 'react';
import { snapshotLimits, snapshotTools, type SnapshotPreview, type SnapshotRequest } from '../../../shared/types/pluginSnapshot';
import type { ScriptResult } from '../../../shared/types/pluginScript';
import { formatError } from '../../../shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Select } from '../../design-system';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { ScriptOutput } from '../tools/ScriptRunner';

interface Props {
  source?: string;
  columns: { name: string }[];
  rows: number[];
  table?: string;
  onClose(): void;
}

type Rule = SnapshotRequest['columns'][number]['rule'];

function revoke(token: string) {
  void getApi().plugins.revokeSnapshot(token).catch(() => {});
}

export function PluginSnapshotDialog({ source, columns, rows, table, onClose }: Props) {
  const installed = useAppStore(s => s.localTools);
  const tools = snapshotTools(installed);
  const [toolId, setToolId] = useState(tools.length === 1 ? tools[0].id : '');
  const tool = tools.find(item => item.id === toolId);
  const [schema, setSchema] = useState(!!table && !rows.length);
  const [rules, setRules] = useState(new Map<number, Rule>());
  const [includeNames, setIncludeNames] = useState(false);
  const [preview, setPreview] = useState<SnapshotPreview>();
  const [result, setResult] = useState<ScriptResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<string | null>(null);
  const epoch = useRef(0);
  const selection = rows.join(',');
  const selectionIssue = !schema && rows.length > snapshotLimits.rows ? '请减少选择，每次最多传递 200 行。'
    : rules.size > snapshotLimits.columns ? '每次最多传递 32 列。' : '';

  function invalidate() {
    epoch.current++;
    if (pending.current) revoke(pending.current);
    pending.current = null;
  }
  function reset() {
    invalidate();
    setPreview(undefined);
    setResult(undefined);
    setBusy(false);
    setError('');
  }

  useLayoutEffect(() => {
    reset();
    return invalidate;
  }, [installed, source, selection]);

  async function review() {
    if (!tool?.scriptHash || !source || busy) return;
    const ticket = ++epoch.current;
    setBusy(true);
    setError('');
    try {
      const next = await getApi().plugins.previewSnapshot({
        source, kind: schema ? 'schema' : 'rows', rows: schema ? [] : rows, includeNames: !schema && includeNames,
        columns: columns.flatMap((_, index) => rules.has(index) ? [{ index, rule: rules.get(index)! }] : []),
        tool: { id: tool.id, version: tool.version, scriptHash: tool.scriptHash },
      });
      if (ticket !== epoch.current) return revoke(next.token);
      pending.current = next.token;
      setPreview(next);
    } catch (err) {
      if (ticket === epoch.current) setError(formatError(err));
    } finally {
      if (ticket === epoch.current) setBusy(false);
    }
  }

  async function run() {
    if (!preview || busy || pending.current !== preview.token) return;
    const ticket = ++epoch.current;
    setBusy(true);
    try {
      const output = await getApi().plugins.runSnapshot(preview.token);
      if (ticket === epoch.current) setResult(output);
    } catch (err) {
      if (ticket === epoch.current) {
        setPreview(undefined);
        setError(formatError(err));
      }
    } finally {
      if (ticket === epoch.current) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  const close = () => { invalidate(); onClose(); };
  return <Dialog open title={result ? '工具输出' : preview ? '核对快照' : '发送快照到工具'} width={620} onClose={close}>
    <DialogBody>
      {preview ? <>
        <p className="break-all">{preview.target}</p>
        <div className="break-all text-xs text-[var(--cb-secondary)]">
          {preview.recipients.map((name, i) => <p key={i}>{name}</p>)}
        </div>
        {result ? <div className="qs-result"><ScriptOutput value={result} /></div> : <>
          <p>{schema ? '仅表结构' : preview.rowCount + ' 行'} · {preview.columnCount} 列 · {preview.bytes} 字节</p>
          {(preview.plainCount > 0 || preview.includeNames) && <Alert tone="warning">
            {schema ? '包含 ' + preview.plainCount + ' 个原列名' : '包含 ' + preview.plainCount + ' 列原值' +
              (preview.includeNames ? '和原列名' : '')}，请核对下方完整内容。
          </Alert>}
          <pre tabIndex={0} aria-label="快照完整内容"
            className="max-h-56 overflow-auto whitespace-pre-wrap break-all select-text text-xs p-3 bg-[var(--cb-input)]">{preview.text}</pre>
          <p className="text-xs text-[var(--cb-secondary)]">授权仅本次有效，90 秒内可确认。关闭窗口即撤销。</p>
        </>}
      </> : !source ? <Alert tone="danger">当前结果缺少有效来源，请重新查询并确保列名唯一。</Alert>
        : !tools.length ? <Alert>请先在扩展中心安装并启用 QuickJS、Wasm 或组合工具。</Alert>
        : <>
          <Field label="接收工具">
            <Select value={toolId} disabled={busy} onChange={e => { setToolId(e.target.value); setError(''); }}>
              <option value="" disabled>选择工具</option>
              {tools.map(item => <option key={item.id} value={item.id}>{item.name} · {item.author} · v{item.version} · {item.id}</option>)}
            </Select>
          </Field>
          {table && <Field label="快照内容">
            <Select disabled={busy} value={schema ? 'schema' : 'rows'} onChange={e => {
              setSchema(e.target.value === 'schema');
              setRules(new Map());
              setIncludeNames(false);
              setError('');
            }}>
              <option value="rows" disabled={!rows.length}>选中行（{rows.length}）</option>
              <option value="schema">表结构 · {table}</option>
            </Select>
          </Field>}
          <p className="text-xs text-[var(--cb-secondary)]">{schema
            ? '仅传递选中列的名称或别名、基础类型、可空和主键信息。'
            : '已选 ' + rows.length + ' 行。掩码统一替换为 ***，列名默认使用 c1、c2 等别名。'}</p>
          <div className="max-h-56 overflow-y-auto divide-y divide-[var(--cb-border)]">
            {columns.map(({ name }, index) => <div className="flex gap-2 items-center py-1" key={index}>
              <label className="flex gap-2 min-w-0 flex-1 items-center">
                <input type="checkbox" disabled={busy} checked={rules.has(index)} onChange={e => {
                  const next = new Map(rules);
                  if (e.target.checked) next.set(index, 'mask');
                  else next.delete(index);
                  setRules(next);
                  setError('');
                }} />
                <span className="truncate" title={name}>{name}</span>
              </label>
              {rules.has(index) && <div className="w-32">
                <Select aria-label={name + ' 脱敏规则'} size="sm" value={rules.get(index)} disabled={busy}
                  onChange={e => { setRules(new Map(rules).set(index, e.target.value as Rule)); setError(''); }}>
                  <option value="mask">{schema ? '使用别名' : '掩码'}</option>
                  <option value="plain">{schema ? '原列名' : '原值'}</option>
                </Select>
              </div>}
            </div>)}
          </div>
          {!schema && <label className="flex items-center gap-2">
            <input type="checkbox" checked={includeNames} disabled={busy} onChange={e => setIncludeNames(e.target.checked)} />包含原列名
          </label>}
          <p className="text-xs text-[var(--cb-secondary)]">已选 {rules.size} 列 · 最多 200 行、32 列、64 KiB</p>
          {selectionIssue && <Alert tone="warning">{selectionIssue}</Alert>}
        </>}
      {error && <Alert tone="danger">{error}</Alert>}
    </DialogBody>
    <DialogFooter>
      <Button onClick={close}>{result || !tools.length || !source ? '完成' : preview ? '撤销并关闭' : '取消'}</Button>
      {preview ? <>
        {!busy && <Button onClick={reset}>{result ? '重新配置' : '返回修改'}</Button>}
        {!result && <Button variant="primary" busy={busy} onClick={run}>确认本次授权</Button>}
      </> : !!tools.length && !!source && <Button variant="primary" busy={busy} onClick={review}
        disabled={!tool || !rules.size || !!selectionIssue || (!schema && !rows.length)}>预览快照</Button>}
    </DialogFooter>
  </Dialog>;
}
