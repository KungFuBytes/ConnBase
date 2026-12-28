import type { WebContents } from 'electron';
import {
  comparisonIdleMs, comparisonPageSize, differenceTypes,
  type ComparedRow, type DifferenceFilter, type DifferenceType, type LargeComparisonRequest, type LargeComparisonResult,
} from '../../shared/types/rowComparison';
import { ComparisonError, comparisonRange } from '../../shared/utils/comparisonRows';
import { readSqlitePage } from './sqliteComparison';
import type { ConnectionRegistry } from '../drivers/registry';
import { publishFile } from './importExport';
import type { IoJob } from './jobs';
import { compareLargeTables, type ComparisonData } from './largeComparison';
import { SelectedSync, type ApproveSelection } from './selectedSync';

type Group = { index: number; count: number; hits?: Uint8Array };
type Selection = DifferenceFilter & { groups: Group[]; matched: number };
type ViewRequest = Extract<LargeComparisonRequest, { action: 'page' | 'export' }>;
const expired = '结果已过期、连接已变化或窗口已关闭，请重新对比。';

class Report {
  private readonly sync:SelectedSync;
  private cached?: Selection;
  private timer: NodeJS.Timeout;
  private active = true;
  private lastAccess = Date.now();

  constructor(readonly data: ComparisonData, private owner: WebContents, private remove: () => void,
      registry:ConnectionRegistry,approve?:ApproveSelection) {
    this.sync=new SelectedSync(data,registry,approve);
    owner.once('destroyed', this.dispose);
    owner.once('did-navigate', this.dispose);
    owner.once('render-process-gone', this.dispose);
    this.timer = setInterval(() => {
      try {
        data.check();
        if (Date.now() - this.lastAccess > comparisonIdleMs) this.dispose();
      } catch { this.dispose(); }
    }, 30_000);
    this.timer.unref();
  }

  dispose = () => {
    this.remove();
    this.active = false;
    clearInterval(this.timer);
    this.owner.removeListener('destroyed', this.dispose);
    this.owner.removeListener('did-navigate', this.dispose);
    this.owner.removeListener('render-process-gone', this.dispose);
    this.cached = undefined;
    // On window shutdown there is no caller left to receive a file removal error.
    return this.data.spool.close().catch(() => {});
  };

  private check(job: IoJob) {
    job.signal.throwIfAborted();
    if (!this.active || Date.now()-this.lastAccess>comparisonIdleMs) throw new ComparisonError(expired);
    this.data.check();
    this.lastAccess = Date.now();
  }

  // Keep one byte per candidate for the last query, never a second copy of the rows.
  private async select({ filter, query }: DifferenceFilter, job: IoJob): Promise<Selection> {
    if ((filter !== 'differences' && !differenceTypes.includes(filter)) ||
        typeof query !== 'string' || query.length > 200) throw new ComparisonError('请检查差异类型和搜索条件。');
    query = query.trim().toLowerCase();
    if (this.cached?.filter === filter && this.cached.query === query) return this.cached;
    const { summary, spool } = this.data;
    const types: readonly DifferenceType[] = filter === 'differences' ? differenceTypes : [filter];
    const total = types.reduce((sum, status) => sum + summary.counts[status], 0);
    const groups: Group[] = [];
    let scanned = 0;
    for (const status of types) {
      const index = differenceTypes.indexOf(status);
      if (!query) {
        groups.push({ index, count: summary.counts[status] });
        continue;
      }
      const hits = new Uint8Array(summary.counts[status]);
      let count = 0;
      let at = 0;
      for await (const rows of spool.blocks(index)) {
        this.check(job);
        for (const row of rows) {
          const text = JSON.stringify([row.key, row.different, row.left, row.right]);
          if (text.toLowerCase().includes(query)) { hits[at] = 1; count++; }
          at++;
        }
        scanned += rows.length;
        if (scanned % 1024 < rows.length || scanned === total) job.progress('preview', scanned, total, 3);
      }
      if (at !== hits.length) throw new ComparisonError(expired);
      groups.push({ index, count, hits });
    }
    this.check(job);
    return this.cached = { filter, query, groups, matched: groups.reduce((n, group) => n + group.count, 0) };
  }

  private async *read(s: Selection, job: IoJob, skip = 0, take = s.matched) {
    for (const group of s.groups) {
      if (!take) return;
      if (skip >= group.count) { skip -= group.count; continue; }
      for await (const rows of this.data.spool.blocks(group.index, skip, take, group.hits)) {
        this.check(job);
        take -= rows.length;
        yield rows;
      }
      skip = 0;
    }
    this.check(job);
    if (take) throw new ComparisonError(expired);
  }

  async synchronize(req: Extract<LargeComparisonRequest,{action:'syncPreview'|'syncApply'}>,job:IoJob) {
    try { return await this.sync.run(req,job,()=>this.check(job)); }
    finally { if (req.action==='syncApply') await this.dispose(); }
  }

  async view(req: ViewRequest, job: IoJob, choosePath: () => Promise<string | undefined>): Promise<LargeComparisonResult> {
    this.check(job);
    const selection = await this.select(req, job);
    const { matched } = selection;
    if (req.action === 'page') {
      const page = req.page;
      const start = (page - 1) * comparisonPageSize;
      if (!Number.isSafeInteger(page) || page < 1 || (page !== 1 && start >= matched)) {
        throw new ComparisonError('页码超出范围。');
      }
      const rows: ComparedRow[] = [];
      for await (const batch of this.read(selection, job, start, Math.min(matched - start, comparisonPageSize))) {
        rows.push(...batch);
      }
      this.check(job);
      return { kind: 'page', matched, page, rows, rowIds:rows.map(r=>this.sync.id(r)) };
    }

    if (!matched) throw new ComparisonError('没有符合条件的差异。');
    const path = await choosePath();
    if (!path) return { kind: 'canceled' };
    if (!/\.json$/i.test(path)) throw new ComparisonError('请选择 JSON 文件。');
    this.check(job);
    const { left, right, summary } = this.data;
    const { fields, keys, excluded, counts, leftRows, rightRows } = summary;
    const scope = { left, right, fields, keys, excluded, leftRows, rightRows, counts,
      consistentSnapshot: false, range: comparisonRange, filter: req.filter, searched: !!selection.query, matched };
    let written = 0;
    await publishFile(path, async file => {
      await file.writeFile('{"scope":' + JSON.stringify(scope) + ',"differences":[\n');
      for await (const batch of this.read(selection, job)) {
        await file.writeFile((written ? ',\n' : '') + batch.map(row => JSON.stringify(row)).join(',\n'));
        written += batch.length;
        if (written % 1024 < batch.length || written === matched) job.progress('export', written, matched);
      }
      if (written !== matched) throw new ComparisonError(expired);
      await file.writeFile('\n]}\n');
      this.check(job);
    }, job.signal);
    return { kind: 'export', rows: written };
  }
}

export class LargeComparisons {
  private reports = new Map<WebContents, Report>();
  private busy = new Set<WebContents>();

  constructor(private registry: ConnectionRegistry, private choosePath: () => Promise<string | undefined>,
    private approve?:ApproveSelection) {}

  async run(owner: WebContents, req: LargeComparisonRequest, job: IoJob, guard: () => void): Promise<LargeComparisonResult> {
    if (this.busy.has(owner)) throw new ComparisonError('当前窗口已有对比任务，请先停止。');
    this.busy.add(owner);
    try {
      guard();
      if (req.action === 'sqlitePage') {
        return { kind: 'sqlitePage', rows: await readSqlitePage(this.registry, req, job, guard) };
      }
      const report = this.reports.get(owner);
      if (req.action === 'compare') {
        if (Object.keys(req).some(k => !['action', 'requestId', 'left', 'right'].includes(k))) {
          throw new ComparisonError('全表对比请求无效。');
        }
        await report?.dispose();
        const data = await compareLargeTables(this.registry, req.left, req.right, job, guard);
        this.reports.set(owner, new Report(data, owner, () => this.reports.delete(owner),this.registry,this.approve));
        return structuredClone(data.summary);
      }
      if (!report || report.data.summary.token !== req.token) throw new ComparisonError(expired);
      if (req.action === 'release') {
        await report.dispose();
        return { kind: 'released' };
      }
      if (req.action==='syncPreview' || req.action==='syncApply') return await report.synchronize(req,job);
      if (req.action !== 'page' && req.action !== 'export') throw new ComparisonError('无效操作。');
      return await report.view(req, job, this.choosePath);
    } finally { this.busy.delete(owner); }
  }
}
