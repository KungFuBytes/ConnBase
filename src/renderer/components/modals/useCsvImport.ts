import { useLayoutEffect, useRef, useState } from 'react';
import type { IoProgress } from '../../../shared/types/transfer';
import type { ImportMapping, ImportPreview, ImportTarget } from '../../../shared/types/workspace';
import { getApi } from '../../services/api';

type CsvTarget = Omit<ImportTarget, 'format'>;
type Job = { requestId: string; phase: IoProgress['phase']; stopping: boolean; applying: boolean };

function progressText(progress: IoProgress, applying: boolean) {
  if (progress.phase === 'commit') return '正在提交，无法停止。';
  const phase = !applying ? '扫描文件' : progress.phase === 'write' ? '事务写入与回读' : '全量校验';
  const total = progress.total ? ' / ' + progress.total.toLocaleString() : '';
  return `${phase} · ${progress.rows.toLocaleString()}${total} 行`;
}

export function useCsvImport(target: CsvTarget, enabled: boolean) {
  const active = useRef<Job | null>(null);
  const grant = useRef('');
  const [progress, setProgress] = useState('');
  const [stopping, setStopping] = useState(false);
  const [committing, setCommitting] = useState(false);

  function release(token: string) {
    if (!token) return;
    void getApi().io.importCsvStream({
      ...target, format: 'csv', requestId: crypto.randomUUID(), action: 'discard', token,
    }).catch(() => {});
  }

  function discard() {
    release(grant.current);
    grant.current = '';
  }

  // ImportDialog is keyed by the target. Disabling the stream also ends its session.
  useLayoutEffect(() => {
    if (!enabled) return;
    const io = getApi().io;
    const remove = io.onProgress(event => {
      const job = active.current;
      if (!job || event.requestId !== job.requestId || job.phase === 'commit' || event.phase === 'export') return;
      job.phase = event.phase;
      setCommitting(event.phase === 'commit');
      setProgress(progressText(event, job.applying));
    });
    return () => {
      remove();
      const job = active.current;
      active.current = null;
      if (job && job.phase !== 'commit' && !job.stopping) void io.cancelJob(job.requestId).catch(() => {});
      discard();
    };
  }, [enabled]);

  async function run(preview: ImportPreview | undefined, mapping: ImportMapping[]) {
    if (!enabled || active.current || (preview && grant.current !== preview.token)) return;
    const io = getApi().io;
    const requestId = crypto.randomUUID();
    const job: Job = { requestId, phase: 'preview', stopping: false, applying: !!preview };
    active.current = job;
    setStopping(false);
    setCommitting(false);
    setProgress(preview ? '正在准备全量校验…' : '请选择 UTF-8 CSV 文件…');
    try {
      // Apply consumes the grant. Only a correctable mapping error gives it back.
      grant.current = '';
      const result = await io.importCsvStream({
        ...target, format: 'csv', requestId,
        ...(preview ? { action: 'apply', token: preview.token, mapping } : { action: 'preview' }),
      });
      const token = preview ? (result.canRemap ? preview.token : '') : result.preview?.token ?? '';
      if (active.current !== job) {
        release(token);
        return;
      }
      if (result.canceled || (job.stopping && token)) {
        release(token);
        return { success: false, canceled: true } as const;
      }
      grant.current = token;
      return result;
    } catch (error) {
      if (preview) release(preview.token);
      if (active.current === job) throw error;
    } finally {
      if (active.current === job) {
        active.current = null;
        setProgress('');
      }
    }
  }

  async function stop() {
    const job = active.current;
    if (!job || job.stopping || job.phase === 'commit') return;
    job.stopping = true;
    setStopping(true);
    try {
      await getApi().io.cancelJob(job.requestId);
    } catch {
      if (active.current !== job || active.current.phase === 'commit') return;
      job.stopping = false;
      setStopping(false);
      setProgress('停止请求失败，请重试或等待导入结果。');
    }
  }

  return { run, stop, discard, committing, stopping, progress: stopping && !committing ? '正在停止，请等待操作结果…' : progress };
}
