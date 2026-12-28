import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SlowLogFormat, SlowLogIssue, SlowLogProgress, SlowLogReport } from '../../../shared/types/slowLog';
import { formatError } from '../../../shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Select } from '../../design-system';
import { getApi } from '../../services/api';

const issueText: Record<SlowLogIssue, string> = {
  encoding:'非 UTF-8 或二进制行', large:'超长行或语句', metrics:'计时或计数无效',
  statement:'语句缺失、不完整或格式不支持', timing:'仅有计时，无法归类', json:'JSON 记录无效',
};
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
const bytes = (n: number) => number.format(n / 1048576) + ' MiB';
const formats = { mysql: 'MySQL 文本慢日志', postgresql: 'PostgreSQL 文本 / JSON 行日志' };
const sorts = { totalMs:'累计耗时', maxMs:'最大耗时', count:'执行次数', lockMs:'累计锁耗时', examined:'扫描行数', sent:'返回行数' };
type Sort = keyof typeof sorts;

export function SlowLogDialog({ initial, onClose }: { initial: SlowLogFormat; onClose(): void }) {
  const [format, setFormat] = useState(initial);
  const [report, setReport] = useState<SlowLogReport>();
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [progress, setProgress] = useState<SlowLogProgress>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const choose = useRef<HTMLButtonElement>(null);
  const pending = useRef<string | null>(null);
  const stopped = useRef(false);
  useEffect(() => {
    const api = getApi().sql;
    const unsubscribe = api.onSlowLogProgress(next => {
      if (pending.current === next.requestId) setProgress(next);
    });
    return () => {
      unsubscribe();
      if (pending.current) void api.cancelQuery(pending.current).catch(() => {});
      pending.current = null;
    };
  }, []);

  async function load() {
    if (pending.current) return;
    const requestId = crypto.randomUUID();
    pending.current = requestId;
    stopped.current = false;
    setError(''); setProgress(undefined); setBusy(true); setStopping(false);
    try {
      const next = await getApi().sql.slowLog({ requestId, format });
      if (pending.current !== requestId || !next || stopped.current) return;
      setReport(next);
      setRevision(value => value + 1);
    } catch (err) {
      if (pending.current === requestId && !stopped.current) setError(formatError(err));
    } finally {
      if (pending.current === requestId) {
        if (stopped.current) setError('本次分析已取消。');
        pending.current = null;
        setBusy(false);
      }
    }
  }
  function cancel() {
    if (!pending.current) return;
    stopped.current = true;
    setStopping(true);
    void getApi().sql.cancelQuery(pending.current).catch(() => {});
  }

  return <Dialog open title="历史慢日志" width={1000} onClose={onClose} initialFocusRef={choose}>
    <DialogBody>
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="日志格式">
            <Select disabled={busy} value={format} onChange={e => setFormat(e.target.value as SlowLogFormat)}>
              <option value="mysql">{formats.mysql}</option>
              <option value="postgresql">{formats.postgresql}</option>
            </Select>
          </Field>
          <p className="text-[var(--cb-secondary)] flex-1 min-w-48">
            选择已轮换的 UTF-8 本地文件，最多 1 GiB。统计覆盖整份文件，可能包含其他库。SQL 原文、标识符和参数留在本机。
          </p>
        </div>
        {error && <Alert tone={stopped.current ? 'warning' : 'danger'}>{error}{report && ' 下方保留上次成功读取的结果。'}</Alert>}
        {busy && <p role="status">{stopping ? '正在取消…' : progress
          ? '已读取 ' + bytes(progress.read) + ' / ' + bytes(progress.size) : '等待选择或读取文件…'}</p>}
        {report && <Results key={revision} report={report}/>}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button onClick={onClose}>关闭日志</Button>
      {busy && <Button onClick={cancel} disabled={stopping}>取消读取</Button>}
      <Button ref={choose} variant="primary" busy={busy} onClick={() => void load()}>{report ? '另选慢日志' : '选择慢日志文件'}</Button>
    </DialogFooter>
  </Dialog>;
}

function Results({report}: {report: SlowLogReport}) {
  const [sort, setSort] = useState<Sort>('totalMs');
  const [operation, setOperation] = useState('');
  const [page, setPage] = useState(0);
  const groups = useMemo(() => report.groups.filter(g => !operation || operation === g.operation)
    .sort((a,b) => (b[sort] ?? 0) - (a[sort] ?? 0)), [report, sort, operation]);
  const warnings = (Object.keys(issueText) as SlowLogIssue[]).filter(key => report.issues[key]);
  const mysql = report.format === 'mysql';
  return <>
    <p><strong>{formats[report.format]}</strong> · {bytes(report.size)} · {report.lines} 行 · {report.count} 条语句 · {report.groups.length} 种指纹 · 累计 {number.format(report.totalMs)} ms</p>
    {!!warnings.length && <Alert tone="warning">
      <div>未纳入指纹统计的记录或行<br/>{warnings.map(key => issueText[key] + ' ' + report.issues[key]).join(' · ')}
        {report.issues.timing > 0 && '（累计 ' + number.format(report.timingOnlyMs) + ' ms）'}
        <details><summary>查看前 20 个问题位置</summary>
          {report.examples.map(({line,issue},i) => <p key={i}>第 {line} 行 · {issueText[issue]}</p>)}
        </details>
      </div>
    </Alert>}
    <p className="text-[var(--cb-secondary)]">另有 {report.ignoredLines} 行未参与解析，可能包含文件头、普通日志或不支持的格式。
      {!mysql && ' PostgreSQL 仅统计 duration 中的 statement 和 execute，不提供锁耗时或行数。'}</p>
    {!report.count ? <Alert tone="warning">没有识别到可归类的语句，请核对日志格式和采集设置。</Alert> : <>
      <div className="flex flex-wrap gap-2 items-end">
        <Field label="语句类型">
          <Select size="sm" value={operation} onChange={e => {setOperation(e.target.value); setPage(0);}}>
            <option value="">全部</option>
            {[...new Set(report.groups.map(g => g.operation))].sort().map(op => <option key={op}>{op}</option>)}
          </Select>
        </Field>
        <Field label="降序排列">
          <Select size="sm" value={sort} onChange={e => {setSort(e.target.value as Sort); setPage(0);}}>
            {(Object.keys(sorts) as Sort[]).slice(0,mysql ? 6 : 3).map(key => <option value={key} key={key}>{sorts[key]}</option>)}
          </Select>
        </Field>
        <span className="ml-auto">{page+1}–{Math.min(page+50,groups.length)} / {groups.length} 组</span>
        {groups.length > 50 && <>
          <Button size="sm" disabled={!page} onClick={() => setPage(page-50)}>上一页</Button>
          <Button size="sm" disabled={page+50>=groups.length} onClick={() => setPage(page+50)}>下一页</Button>
        </>}
      </div>
      <div className="max-h-[40vh] overflow-auto border border-[var(--cb-border)]">
        <table className="cbui-table tabular-nums whitespace-nowrap" aria-label="慢日志指纹">
          <thead className="sticky top-0"><tr>
            <th>指纹 / 脱敏结构</th><th>次数</th><th>累计 ms</th><th>平均 ms</th><th>最大 ms</th>
            {mysql && <><th>锁耗时 ms</th><th>扫描行</th><th>返回行</th></>}
            <th>首条行号</th><th>最慢行号</th>
          </tr></thead>
          <tbody>{groups.slice(page,page+50).map(group => <tr key={group.fingerprint}>
            <td className="max-w-64 whitespace-normal"><code className="select-text">{group.fingerprint.slice(0,12)}</code>
              <p className="text-[var(--cb-secondary)]">{group.pattern}</p></td>
            <td>{group.count}</td><td>{number.format(group.totalMs)}</td>
            <td>{number.format(group.totalMs/group.count)}</td><td>{number.format(group.maxMs)}</td>
            {mysql && <><td>{number.format(group.lockMs!)}</td><td>{group.examined}</td><td>{group.sent}</td></>}
            <td>{group.firstLine}</td><td>{group.slowestLine}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p className="text-[var(--cb-secondary)]">指纹仅在本次分析中有效。结构最多显示 32 个词元，… 代表标识符或省略内容，? 代表值。按行号回查原文件。</p>
    </>}
  </>;
}
