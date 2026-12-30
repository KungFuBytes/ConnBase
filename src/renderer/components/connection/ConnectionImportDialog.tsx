import { useMemo, useRef, useState } from 'react';
import { enabledConnectors } from '../../../shared/plugins/catalog';
import { driverLabel } from '../../../shared/plugins/labels';
import { ENV_META, type ConnectionConfig, type EnvTag } from '../../../shared/types/connection';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Select } from '../../design-system';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { addressPreview, checkInput, safeInputError } from './sqlAddress';
import { planMigration, readForeignConnections, type ConflictAction, type ForeignSource, type ImportRow } from './foreignConnections';

const formats = {
  DBeaver: { label: 'DBeaver · data-sources.json', accept: '.json' },
  Navicat: { label: 'Navicat · 连接导出文件 (.ncx)', accept: '.ncx' },
  DataGrip: { label: 'DataGrip · dataSources.xml', accept: '.xml' },
};

export function ConnectionImportDialog() {
  const [source, setSource] = useState<'ConnBase' | ForeignSource>('ConnBase');
  const restore = useAppStore(s => s.importConnectionBackup);
  const [busy, setBusy] = useState(false);
  const close = () => { if (!busy) useAppStore.setState({ connectionImportOpen: false }); };
  return <Dialog open title="导入连接配置" onClose={close} width={source === 'ConnBase' ? 480 : 740}>
    <div className="px-5 pt-3">
      <Field label="配置来源">
        <Select value={source} disabled={busy} onChange={e => setSource(e.target.value as typeof source)}>
          <option value="ConnBase">ConnBase · 脱敏配置 JSON</option>
          {Object.entries(formats).map(([key, format]) => <option key={key} value={key}>{format.label}</option>)}
        </Select>
      </Field>
    </div>
    {source === 'ConnBase' ? <>
      <DialogBody>选择当前版本导出的 JSON 文件后，将直接新增其中的连接和分组。</DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={close}>取消</Button>
        <Button variant="primary" onClick={() => { close(); void restore(); }}>选择并导入</Button>
      </DialogFooter>
    </> : <ForeignImport key={source} source={source} busy={busy} setBusy={setBusy} close={close} />}
  </Dialog>;
}

function ForeignImport({ source, busy, setBusy, close }: {
  source: ForeignSource; busy: boolean; setBusy: (value: boolean) => void; close: () => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const plugins = useAppStore(s => s.plugins);
  const connections = useAppStore(s => s.connections);
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [policy, setPolicy] = useState<ConflictAction>('skip');
  const [excluded, setExcluded] = useState(new Set<number>());
  const [saved, setSaved] = useState(new Map<number, string>());
  const [env, setEnv] = useState<EnvTag>('local');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const plan = useMemo(() => planMigration(rows, connections.map(c => c.name), enabledConnectors(plugins), policy,
    new Set([...excluded, ...saved.keys()]), env), [rows, connections, plugins, policy, excluded, saved, env]);
  const pending = plan.filter(item => item.config);
  const read = async (file: File) => {
    setBusy(true);
    setProgress('正在读取配置…');
    setError('');
    setRows([]);
    setExcluded(new Set());
    setSaved(new Map());
    try {
      checkInput(file.size <= 4 * 1024 * 1024, '文件不能超过 4 MB。');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      setRows(readForeignConnections(source, text));
    } catch (err) { setError(safeInputError(err)); }
    finally { setBusy(false); setProgress(''); }
  };
  const save = async () => {
    if (busy || !pending.length) return;
    setBusy(true);
    setError('');
    const added: ConnectionConfig[] = [];
    const completed = new Map(saved);
    try {
      for (const item of pending) {
        if (added.length % 10 === 0 || added.length === pending.length - 1)
          setProgress(`正在迁入 ${added.length + 1} / ${pending.length}`);
        const result = await getApi().connections.save(item.config!);
        added.push(result);
        completed.set(item.index, result.name);
      }
    } catch {
      const next = pending[added.length];
      setError(`第 ${next.index + 1} 条保存失败，已停止。请检查连接器、工作台锁定状态和磁盘空间后重试。`);
    } finally {
      // Retain all confirmed successes on partial failure. Retrying only submits remaining rows.
      if (added.length) {
        useAppStore.setState(state => ({ connections: [...state.connections, ...added], sidebarVisible: true }));
        setSaved(completed);
      }
      setBusy(false);
      setProgress('');
    }
  };
  return <>
    <DialogBody>
      <div className="cbui-stack">
        <div className="cbui-row">
          <input type="file" hidden ref={fileInput} accept={formats[source].accept} onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void read(file);
          }} />
          <Button disabled={busy} onClick={() => fileInput.current?.click()}>选择文件</Button>
          <span className="text-[var(--cb-secondary)]">UTF-8 · 最多 4 MB、1000 条 MySQL / PostgreSQL 直连</span>
        </div>
        <p>仅新增只读连接，不覆盖或自动连接。请核对目标和 TLS，迁入后在编辑连接中补填凭据。</p>
        {!!rows.length && <>
          <div className="cbui-row">
            <Field label="运行环境" className="flex-1">
              <Select disabled={busy} value={env} onChange={e => setEnv(e.target.value as EnvTag)}>
                {Object.entries(ENV_META).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
              </Select>
            </Field>
            <Field label="名称冲突" className="flex-1">
              <Select disabled={busy} value={policy} onChange={e => setPolicy(e.target.value as ConflictAction)}>
                <option value="skip">跳过重名连接</option>
                <option value="rename">自动添加序号</option>
              </Select>
            </Field>
          </div>
          <div className="overflow-x-auto">
            <table className="cbui-table min-w-[480px] table-fixed">
              <thead><tr><th className="w-16">序号</th><th>名称</th><th className="w-2/5">目标</th><th>处理结果</th></tr></thead>
              <tbody>{plan.map(({ index, info, config }) => {
                const row = rows[index];
                const name = saved.get(index);
                return <tr key={index} aria-selected={!!config}>
                  <td>{index + 1}</td>
                  {'error' in row ? <td colSpan={3} className="text-[var(--cb-danger)]">{info}</td> : <>
                    <td><label className="cbui-row">
                      {!name && <input type="checkbox" className="cb-connection-check" disabled={busy}
                        checked={!excluded.has(index)} onChange={e => {
                          const next = new Set(excluded);
                          if (e.target.checked) next.delete(index); else next.add(index);
                          setExcluded(next);
                        }} />}
                      {row.name}
                    </label></td>
                    <td>{driverLabel(row.address.type)} · {addressPreview(row.address)}</td>
                    <td>{name ? '已迁入 ' + name : info}</td>
                  </>}
                </tr>;
              })}</tbody>
            </table>
          </div>
        </>}
      </div>
    </DialogBody>
    {error && <Alert tone="danger" className="cb-connection-notice">{error}</Alert>}
    <DialogFooter>
      <span className="mr-auto" role="status">{progress || (!!rows.length &&
        `共 ${rows.length} 条 · 已迁入 ${saved.size} · 待迁入 ${pending.length} · 跳过 ${rows.length - saved.size - pending.length}`)}</span>
      <Button variant="ghost" disabled={busy} onClick={close}>关闭</Button>
      <Button variant="primary" disabled={busy || !pending.length} onClick={save}>迁入 {pending.length} 条</Button>
    </DialogFooter>
  </>;
}
