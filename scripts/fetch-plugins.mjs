import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const readJson = file => JSON.parse(readFileSync(join(root, file), 'utf8'));
const hash = data => createHash('sha256').update(data).digest('hex');
const maxBytes = 32 * 1024 * 1024;
const origins = ['https://github.com/KungFuBytes/ConnBase-Plugins', 'https://gitee.com/chaolemen/connbase-plugins'];
const downloadHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'gitee.com', 'foruda.gitee.com']);

export function readPluginLock(lock = readJson('bundled-plugins.lock.json')) {
  const files = readJson('electron-builder.json').win.extraResources.find(entry => entry.to === 'bundled-plugins').filter;
  const entries = lock.plugins;
  assert.deepEqual(entries.map(p => p.file).sort(), [...files].sort(), '发行清单与安装包不一致');
  assert.equal(new Set(files).size, entries.length);
  for (const { id, file, version, sha256, urls } of entries) {
    assert.match(file, /^[a-z][a-z0-9-]*\.cbp$/);
    assert.notEqual(file, 'dameng.cbp');
    assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    assert.match(sha256, /^[a-f0-9]{64}$/);
    const name = file.slice(0, -4);
    assert.ok(id === 'drivers.' + name || id === 'tools.' + name);
    assert.deepEqual(urls, origins.map(url => url + '/releases/download/' + id + '-v' + version + '/' + file));
  }
  return entries;
}

async function get(url, request) {
  const signal = AbortSignal.timeout(45000);
  for (let count = 0; count < 5; count++) {
    const target = new URL(url);
    assert.ok(target.protocol === 'https:' && !target.port && !target.username && !target.password &&
      downloadHosts.has(target.hostname), '下载地址不受信任');
    const response = await request(url, { credentials: 'omit', redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const next = response.headers.get('location');
      if (!next) return;
      url = new URL(next, url).href;
      continue;
    }
    if (!response.ok) { await response.body?.cancel(); return; }
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('插件包过大');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
}

export async function download(plugin, request = fetch) {
  for (const url of plugin.urls) {
    let bytes;
    try { bytes = await get(url, request); }
    catch (error) {
      if (error instanceof TypeError || error.name === 'TimeoutError') continue;
      throw error;
    }
    if (!bytes) continue;
    assert.equal(hash(bytes), plugin.sha256, plugin.file + ' 的 SHA-256 不匹配');
    return bytes;
  }
  throw new Error('无法从 GitHub 或 Gitee 下载 ' + plugin.file);
}

function check(path, plugin) {
  assert.ok(lstatSync(path).isFile());
  assert.equal(hash(readFileSync(path)), plugin.sha256);
  const metadata = JSON.parse(execFileSync(process.execPath, [join(root, 'dist-sdk/cli.cjs'), 'check', path],
    { encoding: 'utf8', windowsHide: true }));
  assert.equal(metadata.id, plugin.id);
  assert.equal(metadata.version, plugin.version);
}

export async function install(entries, directory) {
  mkdirSync(directory, { recursive: true });
  assert.ok(lstatSync(directory).isDirectory());
  const stage = mkdtempSync(join(directory, '.fetch-'));
  const pending = [];
  let backup;
  try {
    // Validate all bytes, including cached CBPs and connector signatures, before changing installed files.
    for (const plugin of entries) {
      const target = join(directory, plugin.file);
      if (existsSync(target)) {
        assert.ok(lstatSync(target).isFile());
        if (hash(readFileSync(target)) === plugin.sha256) {
          check(target, plugin);
          continue;
        }
      }
      const temp = join(stage, plugin.file);
      writeFileSync(temp, await download(plugin), { flag: 'wx' });
      check(temp, plugin);
      pending.push({ temp, target, file: plugin.file });
    }
    for (const { temp, target, file } of pending) {
      let original;
      if (existsSync(target)) {
        backup ??= mkdtempSync(join(directory, '.previous-'));
        original = join(backup, file);
        renameSync(target, original);
      }
      try { renameSync(temp, target); }
      catch (error) {
        if (original) renameSync(original, target);
        throw error;
      }
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
    if (backup) console.log('已保留旧包', backup);
  }
  console.log('已校验 ' + entries.length + ' 个插件，新下载 ' + pending.length + ' 个。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await install(readPluginLock(), join(root, 'examples/optional'));
}
