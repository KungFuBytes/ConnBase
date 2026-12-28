import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopRelease, UpdatePreferences, UpdateState, UpdateTarget } from '../../shared/types/updates';
import { newer } from '../../shared/utils/toolVersion';
import { exact, valid } from './release';
import { downloadFile, verifyFile } from './packages';
import type { UpdateSource, UpdateEvent } from './source';

function preferences(value: unknown): UpdatePreferences {
  valid(exact(value, 'channel checkAtStartup autoDownload report') &&
    (value.channel === 'stable' || value.channel === 'beta') &&
    typeof value.checkAtStartup === 'boolean' && typeof value.autoDownload === 'boolean' &&
    typeof value.report === 'boolean', '更新选项无效');
  return { channel: value.channel, checkAtStartup: value.checkAtStartup,
    autoDownload: value.autoDownload, report: value.report };
}

function writeJson(file: string, data: unknown) {
  const part = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(part, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    renameSync(part, file);
  } catch {
    try { unlinkSync(part); } catch { /* The write may not have created a file. */ }
    throw new Error('无法保存更新设置，请检查磁盘空间和权限');
  }
}

export class UpdateService {
  private readonly settings: string;
  private readonly receipt: string;
  private readonly state: UpdateState;
  private selected?: DesktopRelease;
  private file?: string;
  private operation?: AbortController;

  constructor(private profile: string, version: string, target: UpdateTarget | undefined,
    packaged: boolean, private source: UpdateSource, private notify: (value: UpdateState) => void) {
    this.settings = join(profile, 'desktop-updates.json');
    this.receipt = join(profile, 'desktop-install.json');
    this.state = {
      version, target, phase: 'idle', received: 0, reporting: !!source.origin,
      source: source.origin ? '版本服务' : 'GitHub / Gitee',
      installable: packaged && target?.variant === 'setup',
      preferences: { channel: version.includes('-') ? 'beta' : 'stable',
        checkAtStartup: packaged, autoDownload: false, report: false },
    };
    try {
      this.state.preferences = preferences(JSON.parse(readFileSync(this.settings, 'utf8')));
      if (!source.origin) this.state.preferences.report = false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.state.preferencesError = '无法读取 desktop-updates.json，已保留原文件。请修复后重启客户端。';
      }
    }
  }

  snapshot() { return structuredClone(this.state); }

  private update(patch: Partial<UpdateState>) {
    Object.assign(this.state, patch);
    this.notify(this.snapshot());
  }

  private report(event: UpdateEvent, targetVersion: string, id?: string) {
    const { version, target, preferences } = this.state;
    if (!target || !preferences.report || !this.source.origin) return Promise.resolve();
    return this.source.report(event, target, preferences.channel, version, targetVersion, id);
  }

  async start() {
    const { preferences, target, version, preferencesError } = this.state;
    if (preferencesError || !target) return;
    if (existsSync(this.receipt) && preferences.report) {
      try {
        const receipt = JSON.parse(readFileSync(this.receipt, 'utf8'));
        if (receipt.version === version && typeof receipt.id === 'string' &&
          /^[a-f0-9-]{36}$/.test(receipt.id) && this.source.origin) {
          await this.report('success', version, receipt.id);
          unlinkSync(this.receipt);
        }
      } catch { /* Keep the receipt for retry. Statistics never block startup. */ }
    }
    if (preferences.checkAtStartup && this.state.phase === 'idle') await this.check();
  }

  configure(input: unknown) {
    const next = preferences(input);
    valid(!this.operation && !this.state.preferencesError, '当前无法修改更新设置');
    valid(!next.report || this.state.reporting, '此版本不支持上报');
    const changed = next.channel !== this.state.preferences.channel;
    valid(!changed || this.selected?.policy !== 'required', '请先完成必要更新');
    writeJson(this.settings, next);
    if (changed) {
      this.selected = undefined;
      this.file = undefined;
      this.update({ preferences: next, phase: 'idle', received: 0, release: undefined, error: undefined });
    } else this.update({ preferences: next });
  }

  cancel() {
    if (this.state.phase === 'downloading' || this.state.phase === 'checking') this.operation?.abort();
  }

  private begin() {
    valid(!this.operation && !this.state.preferencesError, '当前无法执行此操作');
    this.operation = new AbortController();
    return this.operation.signal;
  }

  async check() {
    const { target, preferences, version, phase } = this.state;
    valid(target, '暂不支持此平台');
    const signal = this.begin();
    this.update({ phase: 'checking', error: undefined });
    void this.report('check', version).catch(() => {});
    let download = false;
    try {
      const result = await this.source.latest(target, preferences.channel, signal);
      signal.throwIfAborted();
      const next = result && newer(result.version, version) ? result : undefined;
      if (next && this.selected && next.version === this.selected.version) {
        valid(next.sha256 === this.selected.sha256, '相同版本的安装包内容已改变，已拦截更新');
      }
      const cached = next && this.selected?.sha256 === next.sha256 && this.file;
      this.selected = next;
      if (!cached) this.file = undefined;
      const release = next && { version: next.version, notes: next.notes, size: next.size, policy: next.policy };
      this.update({ release, received: cached ? next!.size : 0,
        phase: !next ? 'current' : cached ? 'ready' : 'available' });
      download = !!next && !cached && preferences.autoDownload;
    } catch (error) {
      this.update({ phase, error: signal.aborted ? undefined : failure(error, '检查更新失败，请检查网络后重试') });
    } finally { this.operation = undefined; }
    if (download) await this.download();
  }

  async download() {
    const release = this.selected;
    valid(release && this.state.phase === 'available', '请先检查更新');
    const signal = this.begin();
    this.update({ phase: 'downloading', received: 0, error: undefined });
    let last = 0;
    try {
      this.file = await downloadFile(join(this.profile, 'updates', release.sha256), release, signal, received => {
        if (Date.now() - last >= 200) { last = Date.now(); this.update({ received }); }
      });
      this.update({ phase: 'ready', received: release.size });
      void this.report('download', release.version).catch(() => {});
    } catch (error) {
      this.update({ phase: 'available', received: 0, error: signal.aborted ? undefined : failure(error, '下载失败') });
    } finally { this.operation = undefined; }
  }

  async install(launch: (file: string, release: DesktopRelease, installable: boolean) => Promise<void>) {
    const { target, preferences, installable } = this.state;
    const release = this.selected;
    const file = this.file;
    valid(target && release && file && this.state.phase === 'ready', '请先下载并校验安装包');
    const signal = this.begin();
    this.update({ phase: 'installing', error: undefined });
    try {
      // Recheck the live listing in case an administrator withdrew this build.
      const latest = await this.source.latest(target, preferences.channel, signal);
      valid(latest?.version === release.version && latest.sha256 === release.sha256, '发布状态已变化，请重新检查更新');
      try { await verifyFile(file, release); }
      catch { this.file = undefined; throw new Error('安装包校验失败，请重新下载'); }
      await launch(file, release, installable);
      // Revealing a portable file is not an installation attempt. An installer
      // already launched must never be retried because its receipt failed.
      if (preferences.report && installable) {
        try {
          writeJson(this.receipt, { id: randomUUID(), version: release.version });
          await this.report('install', release.version);
        } catch { /* Analytics are optional. */ }
      }
      this.update({ phase: 'ready' });
      return installable;
    } catch (error) {
      this.update({ phase: this.file ? 'ready' : 'available', error: failure(error, '安装未完成，请重试') });
      return false;
    } finally { this.operation = undefined; }
  }
}

function failure(error: unknown, fallback: string) {
  return error instanceof Error && error.name === 'Error' && /[\u4e00-\u9fff]/.test(error.message)
    ? error.message : fallback;
}
