import { useEffect, useMemo, useRef, useState } from 'react';
import { FileSearch } from 'lucide-react';
import type { LocalBinlogPreview, LocalBinlogRow, RowImage } from '../../../shared/types/localBinlog';
import { formatError } from '../../../shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Input, Select } from '../../design-system';
import { getApi } from '../../services/api';
import { matchesTable, type BinlogTable } from './binlogScope';
import './localBinlog.css';

type Scope = { target?: BinlogTable };
const pageSize = 25;

export function LocalBinlogButton({target}: Scope) {
  const [open, setOpen] = useState(false);
  return <>
    <Button onClick={() => setOpen(true)}><FileSearch size={15}/>本地行预览</Button>
    {open && <LocalViewer target={target} close={() => setOpen(false)}/>}
  </>;
}

function LocalViewer({target, close}: Scope & {close: () => void}) {
  const choose = useRef<HTMLButtonElement>(null);
  const [result, setResult] = useState<LocalBinlogPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<string | undefined>(undefined);
  useEffect(() => () => {
    const id = pending.current;
    pending.current = undefined;
    if (id) void getApi().tools.cancelLocalBinlog(id).catch(() => {});
  }, []);
  async function pick() {
    if (pending.current) return;
    const id = crypto.randomUUID();
    pending.current = id;
    setBusy(true); setError('');
    try {
      const next = await getApi().tools.openLocalBinlog(id);
      if (next && pending.current === id) setResult(next);
    } catch (err) {
      if (pending.current === id) setError(formatError(err).replace(/^Error invoking remote method '[^']+': (?:\w+Error: |Error: )?/, ''));
    } finally {
      if (pending.current === id) { pending.current = undefined; setBusy(false); }
    }
  }
  return <Dialog open onClose={close} title="本地 Binlog 行预览" width={1050} initialFocusRef={choose}
    description="只读查看已轮换的 MySQL 8 原始文件。行值可能敏感，仅在本窗口显示，不传给插件或 AI。">
    <DialogBody>
      <div className="bl-local">
        {error && <Alert tone="danger">{error}{result && '。下方仍显示上次读取的文件。'}</Alert>}
        {busy && <p role="status">等候文件选择或校验日志中…</p>}
        {!result ? <p>选择启用 CRC32 的未加密文件，最大 32 MiB。仅读取 ROW 行镜像，最多 1 万行。不会执行恢复操作。</p>
          : <Preview key={result.file + '/' + result.size} preview={result} target={target}/>}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button onClick={close}>{busy ? '取消并关闭' : '关闭预览'}</Button>
      <Button variant="primary" ref={choose} busy={busy} onClick={() => void pick()}>{result ? '另选文件' : '选择日志文件'}</Button>
    </DialogFooter>
  </Dialog>;
}

function Preview({preview, target}: Scope & {preview: LocalBinlogPreview}) {
  const [query, setQuery] = useState('');
  const [operation, setOperation] = useState('');
  const [scoped, setScoped] = useState(Boolean(target));
  const [selected, setSelected] = useState(0);
  const term = query.trim().toLowerCase();
  const rows = useMemo(() => preview.rows.filter(row =>
    (!scoped || matchesTable(row, target)) && (!operation || row.operation === operation) &&
    (!term || [row.database + '.' + row.table, String(row.position), row.xid].some(value => value?.toLowerCase().includes(term)))
  ), [preview, scoped, target, operation, term]);
  const index = selected < rows.length ? selected : 0;
  const row = rows[index];
  const offset = index - index % pageSize;
  return <>
    <div className="bl-local-source">
      <b>{preview.file}</b> · MySQL {preview.version} · CRC32 已通过 · 位置 [4, {preview.size})
      <p>全文件 {preview.events} 个事件 · {preview.rowEvents} 个行事件 · {preview.rows.length} 行变更 · {preview.missing} 个列值未记录</p>
      {preview.otherQueries > 0 && <Alert tone="warning">{preview.otherQueries} 个语句事件未展开，行数仅统计可解码的 ROW 事件。</Alert>}
    </div>
    <div className="bl-local-filters">
      <Input type="search" aria-label="筛选本地行" placeholder="库表、起始位置或 XID" value={query}
        onChange={e => { setQuery(e.target.value); setSelected(0); }}/>
      <Select aria-label="本地变更类型" value={operation} onChange={e => { setOperation(e.target.value); setSelected(0); }}>
        <option value="">全部变更</option>
        {['INSERT', 'UPDATE', 'DELETE'].map(op => <option key={op}>{op}</option>)}
      </Select>
      {target && <label><input type="checkbox" checked={scoped}
        onChange={e => { setScoped(e.target.checked); setSelected(0); }}/> 仅 {target.database}.{target.table}</label>}
    </div>
    {!row ? <p role="status">{preview.rows.length ? '没有匹配的行，请调整筛选条件。' : '此文件没有可预览的行事件。'}</p> :
      <div className="bl-local-results">
        <div>
          <div className="bl-local-table" key={offset}>
            <table className="cbui-table" aria-label="本地行变更">
              <thead><tr><th>位置 · 事件内行号</th><th>操作</th><th>库表</th></tr></thead>
              <tbody>{rows.slice(offset, offset + pageSize).map((item, n) =>
                <tr key={n} aria-selected={item === row} onClick={() => setSelected(offset + n)}>
                  <td><button className="ct-link" onClick={() => setSelected(offset + n)}>{item.position} · #{item.ordinal}</button></td>
                  <td>{item.operation}</td><td>{item.database}.{item.table}</td>
                </tr>)}</tbody>
            </table>
          </div>
          <div className="bl-local-pages">
            <span>{offset + 1}–{Math.min(rows.length, offset + pageSize)} / {rows.length} 行</span>
            <Button size="sm" disabled={!offset} onClick={() => setSelected(offset - pageSize)}>上一页</Button>
            <Button size="sm" disabled={offset + pageSize >= rows.length} onClick={() => setSelected(offset + pageSize)}>下一页</Button>
          </div>
        </div>
        <Details key={row.position + '/' + row.ordinal} row={row}/>
      </div>}
  </>;
}

function display(image: RowImage | undefined, i: number) {
  if (!image) return <em>不适用</em>;
  if (image[i] === undefined) return <em>未记录</em>;
  if (image[i] === null) return <em>NULL</em>;
  return <code>{image[i]}</code>;
}

function Details({row}: {row: LocalBinlogRow}) {
  return <section className="bl-local-detail">
    <b>{row.operation} · {row.database}.{row.table}</b>
    <p>{row.position} → {row.endPosition} · 第 {row.ordinal} 行 · XID {row.xid} · Server ID {row.serverId}</p>
    <p>{new Date(row.timestamp * 1000).toISOString().replace('T', ' ').replace('.000Z', ' UTC')}</p>
    <div className="bl-local-table">
      <table className="cbui-table" aria-label="行镜像">
        <thead><tr><th>列序号</th><th>变更前</th><th>变更后</th></tr></thead>
        <tbody>{row.columns.map((column, i) =>
          <tr key={i}>
            <td>@{i + 1} {column.name}{column.primary && ' · 主键'}<small>{column.type}</small></td>
            <td>{display(row.before, i)}</td><td>{display(row.after, i)}</td>
          </tr>)}</tbody>
      </table>
    </div>
    <small>列序号来自日志中的表映射。未记录的值无法推断。文本带引号，0x 表示原始字节。</small>
  </section>;
}
