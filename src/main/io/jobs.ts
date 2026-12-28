import type { WebContents } from 'electron';
import type { IoProgress } from '../../shared/types/transfer';

export interface IoJob {
  signal: AbortSignal;
  progress: (phase: IoProgress['phase'], rows: number, total?: number) => void;
}

export class IoJobs {
  private active = new Map<string,{owner: WebContents; stop: () => void}>();

  cancel(owner: WebContents,id: string) {
    const entry = this.active.get(id);
    if (entry?.owner === owner) entry.stop();
  }

  async run<T>(owner: WebContents,id: string,work: (job: IoJob) => Promise<T>): Promise<T> {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id) || this.active.has(id) ||
        owner.isDestroyed() || this.active.size >= 4) throw Error('任务无效或过多，请稍后再试。');
    const controller = new AbortController();
    let committing = false;
    const stop = () => { if (!committing) controller.abort(); };
    owner.once('destroyed',stop);
    owner.once('render-process-gone',stop);
    owner.once('did-navigate',stop);
    this.active.set(id,{owner,stop});
    try {
      return await work({signal: controller.signal,progress(phase,rows,total) {
        controller.signal.throwIfAborted();
        if (phase === 'commit') committing = true;
        if (!owner.isDestroyed()) owner.send('io:progress',{requestId:id,phase,rows,total});
      }});
    } catch (error) {
      if (controller.signal.aborted) throw new DOMException('操作已取消。','AbortError');
      throw error;
    } finally {
      this.active.delete(id);
      owner.removeListener('destroyed',stop);
      owner.removeListener('render-process-gone',stop);
      owner.removeListener('did-navigate',stop);
    }
  }
}
