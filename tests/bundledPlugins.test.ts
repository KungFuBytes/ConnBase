import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { installBundledPlugins, recoverBundledPlugins } from '../src/main/tools/bundledPlugins';
import { LocalToolStore } from '../src/main/tools/localTools';

const resources = join('examples', 'optional');
const digest = (name: string) => createHash('sha256').update(readFileSync(join(resources, name))).digest('hex');
const bundles = { 'sqlite.cbp': digest('sqlite.cbp'), 'json.cbp': digest('json.cbp') };
let profile: string;
let index: string;
let plugins: string;
const install = () => installBundledPlugins(profile, index, resources);

beforeEach(() => {
  profile = mkdtempSync(join(tmpdir(), 'connbase-first-run-'));
  plugins = join(profile, 'plugins');
  index = join(profile, 'bundled-plugins.json');
  writeFileSync(index, JSON.stringify(bundles));
});
afterEach(() => rmSync(profile, { recursive: true, force: true }));

it('installs only indexed packages, including a signed driver, and respects disabled and removed plugins', async () => {
  await install();
  const store = new LocalToolStore(plugins);
  const installed = store.list();
  expect(installed.map(tool => tool.id).sort()).toEqual(['drivers.sqlite', 'tools.json']);
  expect(store.driverSource(installed.find(tool => tool.id === 'drivers.sqlite')!).length).toBeGreaterThan(0);
  expect(store.extensionFiles(installed.find(tool => tool.id === 'tools.json')!).panel).toBeTruthy();
  store.setEnabled('drivers.sqlite', false);
  store.uninstall('tools.json');
  await install();
  expect(store.list()).toMatchObject([{ id: 'drivers.sqlite', enabled: false }]);
  store.uninstall('drivers.sqlite');
  await install();
  expect(store.list()).toEqual([]);
});

it('does not publish a partial install on a mismatched package and retries with a correct bundle', async () => {
  writeFileSync(index, JSON.stringify({ ...bundles, 'json.cbp': digest('base64.cbp') }));
  await expect(install()).rejects.toThrow(/预装插件.*重启/);
  expect(readdirSync(profile)).toEqual(['bundled-plugins.json']);
  writeFileSync(index, JSON.stringify(bundles));
  await install();
  expect(new LocalToolStore(plugins).list()).toHaveLength(2);
});

it.each(['{}', '{', JSON.stringify({ '../sqlite.cbp': digest('sqlite.cbp') }), JSON.stringify({ 'json.cbp': null })])(
  'rejects invalid bundled metadata %s without populating the profile', async input => {
    writeFileSync(index, input);
    await expect(install()).rejects.toThrow(/预装插件/);
    expect(readdirSync(profile)).toEqual(['bundled-plugins.json']);
  },
);

it('preserves a corrupt existing index for recovery', async () => {
  mkdirSync(plugins);
  const file = join(plugins, 'plugins.json');
  writeFileSync(file, 'invalid');
  await install();
  expect(() => new LocalToolStore(plugins).list()).toThrow(/原文件已保留/);
  expect(readFileSync(file, 'utf8')).toBe('invalid');
});

it.each(['nexusdb-store.json', 'nexusdb-agent.json'])('leaves an existing profile with %s untouched', async name => {
  writeFileSync(join(profile, name), '{}');
  await install();
  expect(readdirSync(profile)).not.toContain('plugins');
});

const refused = '[{"id":"tools.json","version":"1.0.0"}]';
function seedRejected() {
  mkdirSync(plugins);
  writeFileSync(join(plugins, 'plugins.json'), refused);
  writeFileSync(join(plugins, 'custom.bin'), 'unmodified');
}

it('only replaces a rejected index after consent and preserves the entire directory', async () => {
  seedRejected();
  let backup = '';
  const recover = (approve: boolean) => recoverBundledPlugins(profile, index, resources,
    async path => { backup = path; return approve; }, () => true);
  await recover(false);
  expect(readFileSync(join(plugins, 'plugins.json'), 'utf8')).toBe(refused);
  expect(readdirSync(profile)).toEqual(['bundled-plugins.json', 'plugins']);
  await recover(true);
  expect(backup.startsWith(join(profile, 'plugins-backup-'))).toBe(true);
  expect(readFileSync(join(backup, 'plugins.json'), 'utf8')).toBe(refused);
  expect(readFileSync(join(backup, 'custom.bin'), 'utf8')).toBe('unmodified');
  const store = new LocalToolStore(plugins);
  expect(store.list().filter(tool => tool.enabled)).toHaveLength(2);
  store.uninstall('tools.json');
  await recoverBundledPlugins(profile, index, resources, async () => { throw new Error('unexpected prompt'); }, () => true);
  expect(store.list()).toMatchObject([{ id: 'drivers.sqlite' }]);
});

it('leaves the rejected index in place on lock, failed verification or changed configuration', async () => {
  seedRejected();
  const file = join(plugins, 'plugins.json');
  let open = true;
  await recoverBundledPlugins(profile, index, resources, async () => { open = false; return true; }, () => open);
  expect(readFileSync(file, 'utf8')).toBe(refused);
  writeFileSync(index, JSON.stringify({ ...bundles, 'json.cbp': digest('base64.cbp') }));
  await expect(recoverBundledPlugins(profile, index, resources, async () => true, () => true)).rejects.toThrow(/预装插件/);
  expect(readFileSync(file, 'utf8')).toBe(refused);
  writeFileSync(index, JSON.stringify(bundles));
  await expect(recoverBundledPlugins(profile, index, resources, async () => {
    writeFileSync(file, '[]');
    return true;
  }, () => true)).rejects.toThrow(/预装插件/);
  expect(readFileSync(file, 'utf8')).toBe('[]');
  expect(readdirSync(profile)).toEqual(['bundled-plugins.json', 'plugins']);
});

it('does not offer to replace corrupt JSON or an absent index', async () => {
  const recover = () => recoverBundledPlugins(profile, index, resources,
    async () => { throw new Error('unexpected prompt'); }, () => true);
  await recover();
  mkdirSync(plugins);
  writeFileSync(join(plugins, 'plugins.json'), '{');
  await recover();
  expect(readFileSync(join(plugins, 'plugins.json'), 'utf8')).toBe('{');
});
