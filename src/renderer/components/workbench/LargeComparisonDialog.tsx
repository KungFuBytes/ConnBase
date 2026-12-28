import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, ChevronLeft, ChevronRight, Download } from 'lucide-react';
import {
  comparisonIdleMs, comparisonLabels, comparisonPageSize, differenceTypes, type ComparisonPage, type ComparisonSummary,
  type DifferenceFilter, type LargeComparisonRequest,
} from '../../../shared/types/rowComparison';
import type { IoProgress } from '../../../shared/types/transfer';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Input, Select } from '../../design-system';
import { getApi } from '../../services/api';
import { ComparisonRows } from './ComparisonRows';
import type { CompareTable } from './rowComparison';

const path = (t: CompareTable) => [t.connectionName, t.database, t.schema, t.table].filter(Boolean).join(' / ');
const reference = ({ connectionId, database, schema, table }: CompareTable) => ({ connectionId, database, schema, table });
const initialFilter: DifferenceFilter = { query: '', filter: 'differences' };
const stages = ['读取左方', '读取右方', '按主键核对', '搜索差异'];

interface Props {
  left: CompareTable;
  right: CompareTable;
  onBack: () => void;
  onClose: () => void;
}

export function LargeComparisonDialog({ left, right, onBack, onClose }: Props) {
  const [report, setReport] = useState<ComparisonSummary>();
  const [page, setPage] = useState<ComparisonPage>();
  const [filter, setFilter] = useState(initialFilter);
  const [query, setQuery] = useState('');
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [stopping, setStopping] = useState(false);
  const alive = useRef(false);
  const active = useRef('');
  const token = useRef('');
  const busy = !!progress;
  const changed = filter.query !== query;
  const pages = Math.max(1, Math.ceil((page?.matched ?? 0) / comparisonPageSize));

  function release() {
    if (!token.current) return;
    void getApi().io.compareRows({ action: 'release', token: token.current, requestId: crypto.randomUUID() }).catch(() => {});
    token.current = '';
  }

  useEffect(() => {
    alive.current = true;
    const remove = getApi().io.onProgress((event: IoProgress) => {
      if (event.requestId !== active.current) return;
      const phase = event.phase === 'export' ? '导出差异' : stages[event.tableIndex ?? 0];
      setProgress(phase + ' · ' + event.rows + ' / ' + event.total + ' 行');
    });
    return () => {
      alive.current = false;
      remove();
      if (active.current) void getApi().io.cancelJob(active.current).catch(() => {});
      else release();
    };
  }, []);

  useEffect(() => {
    if (!report || busy) return;
    const timer = setTimeout(() => {
      release();
      setReport(undefined);
      setPage(undefined);
      setQuery('');
      setFilter(initialFilter);
      setError('');
      setNotice('闲置 15 分钟，已清理对比结果。');
    }, comparisonIdleMs);
    return () => clearTimeout(timer);
  }, [report, busy]);

  function stop() {
    if (!active.current) return;
    setStopping(true);
    void getApi().io.cancelJob(active.current).catch(() => {
      setStopping(false);
      setError('取消请求未送达，请重试。');
    });
  }

  async function run(req: LargeComparisonRequest) {
    if (active.current) return;
    active.current = req.requestId;
    setError('');
    setNotice('');
    setProgress(req.action === 'export' ? '准备导出…' : '正在核对…');
    if (req.action === 'compare') {
      setReport(undefined);
      setPage(undefined);
      setFilter(initialFilter);
      setQuery('');
    }
    try {
      let result = await getApi().io.compareRows(req);
      if (result.kind === 'report') {
        token.current = result.token;
        if (!alive.current) return;
        setReport(result);
        req = { action: 'page', token: result.token, page: 1, requestId: req.requestId, ...initialFilter };
        result = await getApi().io.compareRows(req);
      }
      if (!alive.current) return;
      if (result.kind === 'error') setError(result.message);
      if (result.kind === 'canceled') setNotice('操作已取消。');
      if (result.kind === 'page' && req.action === 'page') {
        setFilter({ query: req.query, filter: req.filter });
        setPage(result);
      }
      if (result.kind === 'export') setNotice('已导出 ' + result.rows + ' 条差异。');
    } catch {
      if (alive.current) setError('对比请求未完成，请检查连接与工作空间。');
    } finally {
      active.current = '';
      if (!alive.current) release();
      else {
        setStopping(false);
        setProgress('');
      }
    }
  }

  function load(page: number, status = filter.filter) {
    if (report) void run({ action: 'page', requestId: crypto.randomUUID(), token: report.token, query, filter: status, page });
  }

  return (
    <Dialog open title="大表全量对比" icon={<ArrowLeftRight size={16} />} width={970}
      onClose={() => { if (!busy) onClose(); }}>
      <DialogBody>
        <div className="cbui-stack text-xs">
          <div className="grid gap-1 break-all">
            <span>左方 · {path(left)}</span>
            <span>右方 · {path(right)}</span>
          </div>
          <p className="text-[var(--cb-secondary)]">
            读取各自会话可见的数据，忽略筛选和草稿。两表没有共同快照，行数不变的并发更新可能影响结果。
            {left.dialect === 'sqlite' && 'SQLite 只比较 main，可能包含未提交的修改。'}
            每侧最多 100 万行、256 MiB，单行最多 64 KiB。临时文件加密，返回或闲置 15 分钟后清理。
          </p>
          {progress && <Alert>{stopping ? '正在停止，等待当前操作结束…' : progress}</Alert>}
          {error && <Alert tone="danger">{error}</Alert>}
          {notice && <Alert>{notice}</Alert>}
          {report && <>
            <div className="break-all">
              已核对左方 {report.leftRows} 行、右方 {report.rightRows} 行 · 主键 {report.keys.join('、')} ·
              比较 {report.fields.length} 个非主键字段
            </div>
            {!!report.excluded.length && <Alert tone="warning">名称或类型不同，已排除 {report.excluded.join('、')}。</Alert>}
            <div className="flex flex-wrap gap-4 tabular-nums" aria-label="全表对比统计">
              {[...differenceTypes, 'same' as const].map(s =>
                <span key={s}>{comparisonLabels[s]} <strong>{report.counts[s]}</strong></span>)}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select aria-label="差异类型" size="sm" className="max-w-40" disabled={busy} value={filter.filter}
                onChange={e => load(1, e.target.value as DifferenceFilter['filter'])}>
                <option value="differences">全部差异</option>
                {differenceTypes.map(s => <option key={s} value={s}>{comparisonLabels[s]}</option>)}
              </Select>
              <Input aria-label="搜索全表差异" size="sm" className="max-w-60" disabled={busy} maxLength={200}
                placeholder="主键、字段名或值" value={query} onChange={e => setQuery(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) load(1); }} />
              <Button size="sm" disabled={busy} onClick={() => load(1)}>搜索差异</Button>
              {page && <>
                <span>{changed ? '按回车应用搜索条件' : '匹配 ' + page.matched + ' 条'}</span>
                <div className="ml-auto flex gap-2 items-center">
                  <Button size="sm" aria-label="差异上一页" disabled={busy || changed || page.page === 1}
                    onClick={() => load(page.page - 1)}><ChevronLeft size={14} /></Button>
                  {page.page} / {pages}
                  <Button size="sm" aria-label="差异下一页" disabled={busy || changed || page.page >= pages}
                    onClick={() => load(page.page + 1)}><ChevronRight size={14} /></Button>
                </div>
              </>}
            </div>
            {page && <>
              <div className="flex flex-wrap gap-2 items-center">
                <Button size="sm" disabled={busy || changed || !page.matched}
                  onClick={() => run({ action: 'export', requestId: crypto.randomUUID(), token: report.token, ...filter })}>
                  <Download size={14} />导出匹配差异 JSON ({page.matched})
                </Button>
                <span className="text-[var(--cb-secondary)]">含所有匹配页的原始行值，请核对敏感字段。</span>
              </div>
              <ComparisonRows rows={page.rows} />
            </>}
          </>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button disabled={busy} onClick={onBack}>返回选表</Button>
        <Button disabled={busy} onClick={onClose}>返回表格</Button>
        {busy ? <Button variant="primary" disabled={stopping} onClick={stop}>停止任务</Button> :
          <Button variant="primary" onClick={() => run({
            action: 'compare', requestId: crypto.randomUUID(), left: reference(left), right: reference(right),
          })}>{report ? '重新全表对比' : '开始全表对比'}</Button>}
      </DialogFooter>
    </Dialog>
  );
}
