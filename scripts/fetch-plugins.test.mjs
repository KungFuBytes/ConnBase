import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { download, install, readPluginLock } from './fetch-plugins.mjs';

const bytes = Buffer.from('same artifact');
const digest = createHash('sha256').update(bytes).digest('hex');
const plugin = { ...readPluginLock()[0], sha256: digest };

test('all desktop targets ship the same locked packages and third-party notices', () => {
  const config = JSON.parse(readFileSync(new URL('../electron-builder.json', import.meta.url), 'utf8'));
  const files = config.extraResources.find(entry => entry.to === 'bundled-plugins');
  assert.equal(files.from, 'examples/optional');
  assert.deepEqual([...files.filter].sort(), readPluginLock().map(entry => entry.file).sort());
  assert.ok(config.extraResources.some(entry => entry.from === 'dist-electron/THIRD-PARTY-NOTICES.txt'
    && entry.to === 'THIRD-PARTY-NOTICES.txt'));
  for (const platform of ['win', 'mac', 'linux']) {
    assert.equal(config[platform].extraResources, undefined);
  }
});

test('release pins must agree with the installer allowlist, version and both official URLs', () => {
  const entries = readPluginLock();
  assert.equal(entries.length, 16);
  assert.throws(() => readPluginLock({plugins: entries.slice(1)}));
  for (const change of [{file: '../driver.cbp'}, {file: 'dameng.cbp'}, {version: 'latest'},
    {id: 'tools.unrelated'}, {sha256: ''}, {urls: ['https://example.invalid/plugin.cbp']}]) {
    assert.throws(() => readPluginLock({plugins: [{...entries[0], ...change}, ...entries.slice(1)]}));
  }
});

test('use a mirror for unavailability, reject inconsistent content without trying another server', async () => {
  const seen = [];
  const result = await download(plugin, async (url, opts) => {
    seen.push(url);
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.redirect, 'manual');
    return seen.length === 1 ? new Response(null, {status: 503}) : new Response(bytes);
  });
  assert.deepEqual(seen, plugin.urls);
  assert.deepEqual(result, bytes);
  let attempts = 0;
  await assert.rejects(download(plugin, async () => { attempts++; return new Response('corrupt'); }), /SHA-256/);
  assert.equal(attempts, 1);
});

test('reject unexpected redirects and credentials before sending a second request', async () => {
  for (const target of ['http://gitee.com/download', 'https://example.invalid/test', 'https://a@github.com/']) {
    let calls = 0;
    await assert.rejects(download(plugin, async () => { calls++; return Response.redirect(target); }), /不受信任/);
    assert.equal(calls, 1);
  }
});

test('a failed update preserves the original CBP', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cbp-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const previous = join(dir, plugin.file);
  writeFileSync(previous, bytes);
  await assert.rejects(install([{...plugin, sha256: '0'.repeat(64), urls: []}], dir), /无法/);
  assert.deepEqual(readFileSync(previous), bytes);
});
