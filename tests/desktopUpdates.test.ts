import { describe, test, vi, afterEach, expect } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { downloadFile } from '../src/main/updates/packages';
import { verifiedRelease } from '../src/main/updates/release';
import { UpdateService } from '../src/main/updates/service';
import { UpdateSource } from '../src/main/updates/source';
import trust from '../src/main/updates/trust.json';
import type { DesktopRelease, UpdateTarget } from '../src/shared/types/updates';

const target: UpdateTarget = { platform: 'win32', arch: 'x64', variant: 'setup' };
const bytes = Buffer.from('fixture');
const prefix = trust.edition === 'public' ? 'ConnBase-' : 'ConnBase-Market-';
const relative = 'v2.1.0/' + prefix + 'Setup-2.1.0-x64.exe';
const release: DesktopRelease = { ...target, version: '2.1.0', notes: '修复连接问题', channel: 'stable',
  policy: 'recommended', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  urls: [trust.github + relative, trust.gitee + relative] };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
function envelope(data: unknown) {
  const value = Buffer.from(JSON.stringify(data));
  return { payload: value.toString('base64'), signature: sign(null, value, privateKey).toString('base64') };
}
let dir: string;
function prepare() {
  dir = mkdtempSync(join(tmpdir(), 'connbase-updates-'));
  const source = new UpdateSource('https://example.org');
  const latest = vi.spyOn(source, 'latest').mockResolvedValue(release);
  const report = vi.spyOn(source, 'report').mockResolvedValue();
  const start = (version = '2.0.0-beta.4') => new UpdateService(dir, version, target, true, source, () => {});
  vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes)));
  return { start, latest, report };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('signed desktop updates', () => {
  test('offline command signs the exact asset, refuses overwrites and keeps the private key off the wire', () => {
    prepare();
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'src/main/updates'), { recursive: true });
    copyFileSync('scripts/sign-update.mjs', join(dir, 'scripts/sign-update.mjs'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: release.version }));
    writeFileSync(join(dir, 'src/main/updates/trust.json'), JSON.stringify({ ...trust, publicKey: key }));
    const keyPath = join(dir, 'temporary-key');
    writeFileSync(keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    const asset = relative.split('/')[1];
    writeFileSync(join(dir, asset), bytes);
    writeFileSync(join(dir, 'notes.md'), release.notes);
    const run = () => spawnSync(process.execPath, ['scripts/sign-update.mjs', 'win32', 'x64', 'setup',
      asset, 'notes.md', 'recommended'], { cwd: dir, env: { ...process.env, CONNBASE_UPDATE_KEY: keyPath } });
    expect(run().status).toBe(0);
    const result = JSON.parse(readFileSync(join(dir, 'ConnBase-win32-x64-setup.update.json'), 'utf8'));
    expect(verifiedRelease(result, target, 'stable', key)).toEqual(release);
    expect(run().status).not.toBe(0);
  });

  test('uses only the configured service, respects withdrawals and avoids public mirror fallback', async () => {
    const source = new UpdateSource('https://example.org');
    const get = vi.fn().mockResolvedValueOnce(Response.json({ code: 10000, data: null }))
      .mockResolvedValueOnce(Response.json({ code: 10000, data: envelope(release) }));
    vi.stubGlobal('fetch', get);
    expect(await source.latest(target, 'stable', new AbortController().signal)).toBeUndefined();
    await expect(source.latest(target, 'stable', new AbortController().signal)).rejects.toThrow(/签名/);
    expect(get.mock.calls.map(call => new URL(call[0]).hostname)).toEqual(['example.org', 'example.org']);
  });

  test('only trusts the configured key, exact target, release location and channel', () => {
    const signed = envelope(release);
    expect(verifiedRelease(signed, target, 'beta', key)).toEqual(release);
    expect(() => verifiedRelease(signed, target, 'stable')).toThrow(/签名/);
    expect(() => verifiedRelease({ ...signed, payload: envelope({ ...release, policy: 'required' }).payload },
      target, 'stable', key)).toThrow(/签名/);
    for (const patch of [{ arch: 'arm64' }, { platform: 'linux' }, { variant: 'portable' },
      { urls: ['https://example.org/' + relative] }, { version: '2.1.0-beta.1', channel: 'beta' },
      { channel: 'beta' }, { extra: true }, { version: 'bad' }, { size: 0 }, { policy: 'urgent' }]) {
      expect(() => verifiedRelease(envelope({ ...release, ...patch }), target, 'stable', key)).toThrow();
    }
  });

  test('preserves invalid preferences, refuses writes, makes no request', async () => {
    const { start, latest } = prepare();
    const file = join(dir, 'desktop-updates.json');
    writeFileSync(file, 'broken');
    const svc = start();
    await svc.start();
    expect(svc.snapshot().preferencesError).toMatch(/保留/);
    expect(() => svc.configure(svc.snapshot().preferences)).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('broken');
    expect(latest).not.toHaveBeenCalled();
  });

  test('keeps signed metadata in main and checks again before launch', async () => {
    const { start, latest, report } = prepare();
    const svc = start();
    svc.configure({ ...svc.snapshot().preferences, autoDownload: true, channel: 'stable' });
    expect(start().snapshot().preferences.channel).toBe('stable');
    await svc.start();
    expect(svc.snapshot().phase).toBe('ready');
    expect(svc.snapshot().release).not.toHaveProperty('urls');
    const launch = vi.fn();
    latest.mockResolvedValueOnce(undefined);
    expect(await svc.install(launch)).toBe(false);
    expect(launch).not.toHaveBeenCalled();
    expect(svc.snapshot().error).toContain('变化');
    await svc.check();
    const file = join(dir, 'updates', release.sha256, relative.split('/')[1]);
    writeFileSync(file, 'changed');
    expect(await svc.install(launch)).toBe(false);
    expect(launch).not.toHaveBeenCalled();
    expect(svc.snapshot().phase).toBe('available');
    expect(report).not.toHaveBeenCalled();
  });

  test('does not install automatically, records success only on the new version and with consent', async () => {
    const { start, report } = prepare();
    const svc = start();
    svc.configure({ ...svc.snapshot().preferences, report: true });
    await svc.check();
    await svc.download();
    expect(report.mock.calls.map(call => call[0])).toEqual(['check','download']);
    const launch = vi.fn();
    expect(await svc.install(launch)).toBe(true);
    expect(launch).toHaveBeenCalledTimes(1);
    await start().start();
    expect(report.mock.calls.some(call => call[0] === 'success')).toBe(false);
    const upgraded = start(release.version);
    await upgraded.start();
    expect(upgraded.snapshot().phase).toBe('current');
    await start(release.version).start();
    expect(report.mock.calls.filter(call => call[0] === 'success')).toHaveLength(1);
  });

  test('rejects invalid digest, oversized data and untrusted redirects without leaving a partial download', async () => {
    prepare();
    for (const reply of [
      () => new Response('damaged'), () => new Response('longer than declared'),
      () => new Response(null, { status: 302, headers: { Location: 'https://example.org/other' } }),
    ]) {
      const get = vi.fn(async () => reply());
      vi.stubGlobal('fetch', get);
      await expect(downloadFile(dir, release, new AbortController().signal, () => {})).rejects.toThrow();
      expect(get).toHaveBeenCalledTimes(2);
      expect(readdirSync(dir)).toEqual([]);
    }
  });

  test('disallows downgrades and concurrent checks, blocks switching away from a required update', async () => {
    const { start, latest } = prepare();
    const newer = start('3.0.0');
    await newer.check();
    expect(newer.snapshot().phase).toBe('current');
    const svc = start();
    latest.mockResolvedValueOnce({ ...release, policy: 'required' });
    const first = svc.check();
    await expect(svc.check()).rejects.toThrow();
    await first;
    expect(() => svc.configure({ ...svc.snapshot().preferences, channel: 'stable' })).toThrow();
  });
});
