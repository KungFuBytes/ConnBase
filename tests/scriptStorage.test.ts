import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { LocalToolStore } from '../src/main/tools/localTools';
import { code, fixturePackage, scriptManifest, textProfile } from './fixtures/toolPackage';

const failure = vi.hoisted(() => ({ suffix: '' }));
vi.mock('node:fs', async load => {
  const fs = await load<typeof import('node:fs')>();
  const renameSync: typeof fs.renameSync = (source, target) => {
    if (failure.suffix && String(target).endsWith(failure.suffix)) throw new Error('模拟写入失败');
    fs.renameSync(source, target);
  };
  return { ...fs, renameSync };
});

let directory: string;
afterEach(() => {
  failure.suffix = '';
  rmSync(directory, { recursive: true, force: true });
});

it.each([scriptManifest, { ...scriptManifest, ...textProfile }].flatMap(spec =>
  ['.cbp', 'plugins.json'].map(suffix => ({ spec, suffix })),
))('提交 $spec.extension.runtime.type 的 $suffix 失败，不破坏已安装脚本和原包', async ({ spec, suffix }) => {
  directory = mkdtempSync(join(tmpdir(), 'connbase-script-write-'));
  const store = new LocalToolStore(directory);
  const file = join(directory, 'input.cbp');
  writeFileSync(file, fixturePackage(spec, code));
  const initial = store.install((await store.preview(file)).token);
  const paths = readdirSync(directory).sort();
  writeFileSync(file, fixturePackage({ ...spec, version: '2.0.0' }, Buffer.from('updated')));
  const update = await store.preview(file);
  failure.suffix = suffix;
  expect(() => store.install(update.token)).toThrow(/模拟写入失败/);
  if (suffix === 'plugins.json') {
    expect(() => store.uninstall(initial[0].id)).toThrow(/模拟写入失败/);
  }
  const restarted = new LocalToolStore(directory);
  expect(restarted.list()).toEqual(initial);
  if (initial[0].script === 'extension') expect(restarted.extensionFiles(initial[0]).code).toEqual(code);
  else expect(restarted.scriptSource(initial[0])).toBe(code.toString());
  expect(readdirSync(directory).sort()).toEqual(paths);
});
