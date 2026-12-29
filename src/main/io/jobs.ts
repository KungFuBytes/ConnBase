import type { WebContents } from 'electron';
import type { IoProgress } from '../../shared/types/transfer';
import type {PanelEvents} from '../plugins/panelEvents';

export interface IoJob {
  signal: AbortSignal;
  progress: (phase: IoProgress['phase'], rows: number, total?: number, tableIndex?: number) => void;
  nextTable?: () => void;
}

export class IoJobs {
  constructor(private readonly events?:PanelEvents){}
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
    let stopAfterCommit = false;
    const stop = () => {
      if (committing) stopAfterCommit = true;
      else controller.abort();
    };
    owner.once('destroyed',stop);
    owner.once('render-process-gone',stop);
    owner.once('did-navigate',stop);
    this.active.set(id,{owner,stop});
    const report=this.events?.transfer();
    try {
      return await work({signal: controller.signal,nextTable() {
        committing=false;
        if (stopAfterCommit) controller.abort();
      },progress(phase,rows,total,tableIndex) {
        controller.signal.throwIfAborted();
        if (phase === 'commit') committing = true;
        report?.(phase,rows,total,tableIndex);
        if (!owner.isDestroyed()) owner.send('io:progress',{requestId:id,phase,rows,total,tableIndex});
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
