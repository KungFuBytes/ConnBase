import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { version } from '../../../package.json';
import { diagnosticLabels, type DiagnosticEvent, type DiagnosticState } from '../../shared/types/diagnostics';
import { isToolVersion } from '../../shared/utils/toolVersion';
import { exact, valid } from '../updates/release';
import { checkServiceOrigin, json } from '../updates/source';

type Payload = {
  source: DiagnosticEvent['source']; code: DiagnosticEvent['code'];
  platform: string; arch: string; version: string; pluginId: string; pluginVersion: string;
};
type Entry = { id: string; at: number; sent: boolean; body: Payload };

function allowed(data: Payload) {
  const { source, code, platform, arch, version, pluginId, pluginVersion } = data;
  return typeof source === 'string' && Object.hasOwn(diagnosticLabels, source) &&
    typeof code === 'string' && Object.hasOwn(diagnosticLabels[source], code) &&
    ['win32', 'linux', 'darwin'].includes(platform) && ['x64', 'arm64'].includes(arch) &&
    isToolVersion(version) && !version.includes('+') &&
    (source === 'plugin' ? typeof pluginId === 'string' && pluginId.length <= 100 &&
      /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(pluginId) && isToolVersion(pluginVersion)
      : pluginId === '' && pluginVersion === '');
}

const LIMIT = 50;
// Keep retries strictly within the server's 24-hour idempotency window.
const TTL = 23 * 3600000;
const invalid = '无法读取 diagnostics.json，已停止收集并保留原文件。请检查文件后重启。';

function load(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  valid(stat.isFile() && stat.size <= 65536, invalid);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  valid(exact(state, 'enabled destination rows') && typeof state.enabled === 'boolean' &&
    typeof state.destination === 'string' && Array.isArray(state.rows) &&
    state.rows.length <= LIMIT && (state.enabled || !state.rows.length), invalid);
  const ids = new Set<string>();
  for (const row of state.rows) {
    valid(exact(row, 'id at sent body') && typeof row.id === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.id) && !ids.has(row.id) &&
      typeof row.at === 'number' && Number.isSafeInteger(row.at) && row.at > 0 && row.at <= 8640000000000000 &&
      typeof row.sent === 'boolean' && exact(row.body, 'source code platform arch version pluginId pluginVersion') &&
      allowed(row.body as Payload), invalid);
    ids.add(row.id);
  }
  return { enabled: state.enabled, destination: state.destination, rows: state.rows as Entry[] };
}

export class DiagnosticService {
  private readonly file: string;
  private enabled = false;
  private rows: Entry[] = [];
  private error?: string;
  private blocked = false;
  private running?: AbortController;
  private timer?: NodeJS.Timeout;
  private expiry?: NodeJS.Timeout;
  private backoff = 0;

  constructor(profile: string, private origin: string,
    private unlocked: () => boolean, private notify: (state: DiagnosticState) => void) {
    checkServiceOrigin(origin);
    this.file = join(profile, 'diagnostics.json');
    try {
      const state = load(this.file);
      if (!state || !state.enabled) return;
      if (state.destination !== origin) {
        this.error = '异常接收地址已变更。收集已停用，重新开启将清除原记录。';
        return;
      }
      this.enabled = true;
      this.rows = state.rows.filter(row => row.at <= Date.now() && Date.now() - row.at < TTL);
      if (this.rows.length !== state.rows.length) this.save(true, this.rows);
    } catch {
      this.blocked = true;
      this.enabled = false;
      this.error = invalid;
    }
  }

  snapshot(): DiagnosticState {
    const recent = this.rows.slice(-5).reverse().map(({ at, body }) => ({
      at, label: (diagnosticLabels[body.source] as Record<string, string>)[body.code],
      plugin: body.pluginId ? body.pluginId + ' v' + body.pluginVersion : '',
    }));
    return { enabled: this.enabled, destination: this.origin, recent, blocked: this.blocked, error: this.error,
      pending: this.origin ? this.rows.filter(row => !row.sent).length : 0 };
  }

  private save(enabled: boolean, rows: Entry[]) {
    const part = this.file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(part, JSON.stringify({ enabled, destination: this.origin, rows }), { flag: 'wx', mode: 0o600 });
      renameSync(part, this.file);
    } catch {
      try { unlinkSync(part); } catch { /* No temporary file. */ }
      throw new Error('无法写入异常记录，请检查磁盘空间和目录权限。');
    }
    this.enabled = enabled;
    this.rows = rows;
    this.emit();
  }

  private emit() {
    try { if (this.unlocked()) this.notify(this.snapshot()); }
    catch { /* The window may be closing. */ }
  }

  configure(enabled: boolean) {
    valid(typeof enabled === 'boolean', '异常收集选项无效');
    valid(!this.blocked, invalid);
    if (enabled !== this.enabled) {
      this.pause();
      this.error = undefined;
      try { this.save(enabled, []); }
      catch (error) {
        if (enabled) throw error;
        // Revocation takes effect in memory even on a read-only or full disk.
        this.enabled = false;
        this.rows = [];
        this.blocked = true;
        this.error = '本次运行已停止收集。无法保存关闭设置或清理原记录，请在重启前检查 diagnostics.json 和目录权限。';
        this.emit();
      }
    }
    return this.snapshot();
  }

  capture(event: DiagnosticEvent) {
    if (!this.enabled || !this.unlocked()) return;
    const body: Payload = {
      source: event.source, code: event.code, platform: process.platform, arch: process.arch, version,
      pluginId: event.source === 'plugin' ? event.pluginId : '',
      pluginVersion: event.source === 'plugin' ? event.pluginVersion : '',
    };
    if (!allowed(body)) return;
    try {
      const at = Date.now();
      const rows = this.rows.filter(row => at - row.at < TTL);
      if (rows.filter(row => at - row.at < 60000).length >= 20 ||
          rows.some(r => at - r.at < 10000 && r.body.source === body.source && r.body.code === body.code &&
            r.body.pluginId === body.pluginId && r.body.pluginVersion === body.pluginVersion)) return;
      this.save(true, [...rows.slice(-(LIMIT - 1)), { id: randomUUID(), at, sent: false, body }]);
      this.schedule();
    } catch {
      this.error = '异常记录写入失败，原文件已保留。';
      this.emit();
    }
  }

  schedule() {
    if (this.enabled && this.rows.length && !this.expiry) {
      const deadline = Math.min(...this.rows.map(row => row.at)) + TTL;
      this.expiry = setTimeout(() => {
        this.expiry = undefined;
        if (!this.enabled || !this.unlocked()) return;
        try {
          this.save(true, this.rows.filter(row => Date.now() - row.at < TTL));
          this.schedule();
        } catch {
          this.error = '无法清理已过期的异常记录，请检查目录权限。';
          this.emit();
        }
      }, Math.max(0, deadline - Date.now()));
      this.expiry.unref();
    }
    if (!this.enabled || !this.origin || this.timer || this.running || !this.rows.some(r => !r.sent)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.backoff || 1000);
    this.timer.unref();
  }

  async flush() {
    if (!this.enabled || !this.unlocked() || !this.origin || this.running) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const controller = this.running = new AbortController();
    const active = () => !controller.signal.aborted && this.unlocked() && this.enabled;
    try {
      while (active()) {
        const now = Date.now();
        const current = this.rows.filter(r => r.at <= now && now - r.at < TTL);
        if (current.length !== this.rows.length) this.save(true, current);
        const row = current.find(r => !r.sent);
        if (!row) break;
        const result = await json(await fetch(this.origin + '/api/client/diagnostics', {
          method: 'POST', redirect: 'error', credentials: 'omit',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': row.id },
          body: JSON.stringify(row.body),
        }), 4096);
        if (!active()) return;
        valid(result?.code === 10000, '异常上报未确认');
        this.error = undefined;
        this.backoff = 0;
        this.save(true, this.rows.map(r => r === row ? { ...r, sent: true } : r));
      }
    } catch {
      if (!active()) return;
      this.error = '上报未完成，将自动重试。';
      this.backoff = Math.min(300000, this.backoff * 2 || 15000);
      this.emit();
    } finally {
      if (this.running === controller) this.running = undefined;
      if (active()) this.schedule();
    }
  }

  pause() {
    clearTimeout(this.expiry);
    this.expiry = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.running?.abort();
    this.running = undefined;
    this.backoff = 0;
  }
}
