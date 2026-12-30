import { buildSync } from 'esbuild';
import { createHash } from 'node:crypto';
import { parseCbpBytes } from '../src/main/tools/localToolPackage';
import { driverPath } from './fixtures/workbenchContract';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { LocalToolStore } from '../src/main/tools/localTools';
import { runScript } from '../src/main/plugins/scriptRunner';
import type { ScriptInput } from '../src/shared/types/pluginScript';

const dir = mkdtempSync(join(tmpdir(), 'connbase-optional-'));
const worker = join(dir, 'sandbox.cjs');
const packages = 'examples/optional';
beforeAll(() => {
  buildSync({ entryPoints: ['src/main/plugins/sandbox.ts'], outfile: worker, bundle: true, platform: 'node' });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('installs only the explicitly imported archive in each fresh profile', async () => {
  const connectors = [
    'clickhouse','elasticsearch','kingbase','mongodb','mssql','mysql','oceanbase',
    'opengauss','postgresql','redis','sqlite','ssh',
  ];
  const names = [...connectors, 'binlog', 'json', 'base64', 'url'];
  const lock: {plugins:{file:string;id:string;version:string;sha256:string}[]} =
    JSON.parse(readFileSync('bundled-plugins.lock.json','utf8'));
  expect(readdirSync(packages).filter(name => name.endsWith('.cbp')).sort()).toEqual(names.map(n => n + '.cbp').sort());
  for (const name of names) {
    const store = new LocalToolStore(join(dir, name));
    expect(store.list()).toEqual([]);
    // Stable artifacts are checked against the release lock. Dev tests separately exercise
    // signed candidates from the pinned submodule without replacing the release cache.
    const file = name + '.cbp';
    const pinned = lock.plugins.find(p => p.file === file)!;
    expect(createHash('sha256').update(readFileSync(join(packages,file))).digest('hex')).toBe(pinned.sha256);
    const path = driverPath(name);
    const preview = await store.preview(path);
    expect(store.list()).toEqual([]);
    const [tool] = store.install(preview.token);
    const category = connectors.includes(name) ? 'connectors' : 'tools';
    const source = JSON.parse(readFileSync(join('plugins', category, name, 'manifest.json'), 'utf8'));
    expect(pinned.id).toBe(source.id);
    const stable = path === join(packages,file);
    const version = stable ? pinned.version : source.version;
    const spec = stable && pinned.version !== source.version
      ? parseCbpBytes(readFileSync(path),pinned.sha256).manifest : source;
    expect(spec).toMatchObject({id:source.id,version});
    expect(tool).toMatchObject({ id: spec.id, version, minAppVersion: spec.minAppVersion });
    if (category === 'connectors') {
      expect(tool.id).toBe('drivers.' + name);
      const {defaultPort, profile} = spec.extension.runtime;
      expect(tool.connector).toEqual({driver: name, defaultPort, profile});
      expect(store.driverSource(tool).byteLength).toBeGreaterThan(0);
      expect(tool.script).toBeUndefined();
    } else {
      expect(tool.id).toBe('tools.' + name);
      if (name === 'binlog') expect(tool.script).toBe('mysql-binlog');
      else {
        expect(tool.extension).toMatchObject({ runtime: { type: 'quickjs' }, ui: true, ai: false });
        expect(store.extensionFiles(tool).panel).toContain('connbase.run');
      }
    }
    expect(store.uninstall(tool.id)).toEqual([]);
  }
});

async function runner(name: string) {
  const store = new LocalToolStore(join(dir, 'run-' + name));
  const [tool] = store.install((await store.preview(join(packages, name + '.cbp'))).token);
  const source = tool.script === 'mysql-binlog' ? store.scriptSource(tool) : store.extensionFiles(tool).code!.toString();
  return (input: ScriptInput) => runScript(worker, source, input);
}

it.each([
  ['json', '{"id":9223372036854775807}', '{\n  "id": 9223372036854775807\n}', '!compact'],
  ['base64', '中文🥝', Buffer.from('中文🥝').toString('base64'), '!decode'],
  ['url', 'a+ 你', 'a%2B%20%E4%BD%A0', '!decode'],
])('%s runs both directions in a QuickJS process', async (name, text, result, reverse) => {
  const run = await runner(name);
  expect(await run({ text })).toEqual({ type: 'text', text: result });
  expect(await run({ text: reverse + '\n' + result })).toEqual({ type: 'text', text });
});

it('summarizes real Binlog event fields and applies the optional search term', async () => {
  const run = await runner('binlog');
  const event = { database:'shop', table:'stock', serverId:1, eventType:'Update_rows', operation:'UPDATE' as const };
  const events = [
    {...event, position:4, endPosition:24},
    {...event, position:24, endPosition:49},
    {...event, table:'other', position:49, endPosition:55},
  ];
  expect(await run({text:'stock',events})).toMatchObject({type:'table', rows:[['shop.stock','UPDATE',2,45,4,49]]});
});
