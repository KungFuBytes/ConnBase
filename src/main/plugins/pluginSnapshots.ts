import { randomUUID } from 'node:crypto';
import type { LocalTool } from '../../shared/types/localTools';
import { snapshotTools, type SnapshotPreview, type SnapshotRequest } from '../../shared/types/pluginSnapshot';
import { isRecord, requireValid } from '../tools/localToolPackage';
import { resolveMembers } from './extensionProgram';
import { identity } from './extensionGrants';
import type { ScriptHost } from './scriptHost';
import type { SnapshotSources } from './snapshotSources';

interface Approval {
  token: string;
  check(): void;
  run(): ReturnType<ScriptHost['run']>;
  message: string;
  timer: ReturnType<typeof setTimeout>;
  running: boolean;
}

const expired = '快照预览已失效，请重新预览。';
const changed = '插件或组合依赖已变更、停用或不可用，请重新选择。';

function recipients(tool: SnapshotRequest['tool'], installed: LocalTool[]) {
  requireValid(isRecord(tool) && Object.keys(tool).length === 3, '插件参数无效。');
  const root = snapshotTools(installed).find(item => item.id === tool.id);
  requireValid(root && root.version === tool.version && root.scriptHash === tool.scriptHash, changed);
  return [root, ...resolveMembers(root, installed)];
}

/** Exactly one pending or running grant per workspace. Confirmation consumes it even on failure. */
export class PluginSnapshots {
  private pending?: Approval;

  constructor(readonly sources: SnapshotSources, private scripts: Pick<ScriptHost, 'run' | 'cancel'>,
    private list: () => LocalTool[], private verify: (tool: LocalTool) => void,
    private owner: () => object | undefined, private confirm: (detail: string) => Promise<boolean>) {}

  revoke(token?: string) {
    const current = this.pending;
    if (!current || (token !== undefined && current.token !== token)) return;
    this.pending = undefined;
    clearTimeout(current.timer);
    if (current.running) this.scripts.cancel(current.token);
  }

  invalidate() {
    try { this.pending?.check(); }
    catch { this.revoke(); }
  }

  preview(request: SnapshotRequest): SnapshotPreview {
    requireValid(!this.pending?.running, '请等待或撤销当前快照任务。');
    this.revoke();
    const owner = this.owner();
    requireValid(owner, expired);
    const { check: checkSource, preview } = this.sources.prepare(request);
    const ref = { ...request.tool };
    const tools = recipients(ref, this.list());
    tools.forEach(tool => this.verify(tool));
    const names = tools.map(tool => tool.name + ' · ' + tool.id + ' v' + tool.version + ' · ' + tool.author);
    const token = randomUUID();
    const expires = Date.now() + 90_000;
    const check = () => {
      requireValid(this.pending?.token === token && Date.now() < expires && this.owner() === owner, expired);
      checkSource();
      const current = recipients(ref, this.list());
      requireValid(current.length === tools.length && current.every((t, i) => identity(t) === identity(tools[i])), changed);
    };
    const action = preview.rowCount
      ? preview.rowCount + ' 行 · ' + preview.plainCount + ' 列原值 · ' + (preview.includeNames ? '包含原列名' : '使用别名')
      : '仅表结构 · ' + preview.plainCount + ' 个原列名';
    const message = [
      ...names, '', preview.target, action + ' · 共 ' + preview.columnCount + ' 列 · ' + preview.bytes + ' 字节',
      '仅本次运行可使用刚才预览的 JSON。工具无法访问数据库或本机文件。',
    ].join('\n');
    const timer = setTimeout(() => this.revoke(token), 90_000);
    timer.unref();
    this.pending = { token, check, message, timer, running: false, run: () => {
      tools.forEach(tool => this.verify(tool));
      return this.scripts.run({ ...ref, requestId: token, text: preview.text }, check);
    } };
    return { ...preview, recipients: names, token };
  }

  async run(token: string) {
    const current = this.pending;
    requireValid(current && current.token === token && !current.running, expired);
    current.running = true;
    try {
      current.check();
      requireValid(await this.confirm(current.message), '已取消本次授权。');
      current.check();
      const { result } = await current.run();
      current.check();
      return result;
    } finally {
      this.revoke(token);
    }
  }
}
