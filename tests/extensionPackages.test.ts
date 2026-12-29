import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildToolPackage } from '../src/main/tools/buildPackage';
import { parseCbpBytes } from '../src/main/tools/localToolPackage';
import { inspectToolPackage, LocalToolStore } from '../src/main/tools/localTools';
import { pluginTerms } from '../src/shared/plugins/labels';
import { extensionPermissions } from '../src/shared/types/localTools';
import { code, extensionBase, extensionExamples, fixturePackage, runtimes, scriptManifest, steps } from './fixtures/toolPackage';

const [quickjs, wasm, protocol, pipeline, stdio] = extensionExamples;
const binary = Buffer.from('0061736d01000000', 'hex');
const panel = Buffer.from('<p>面板</p>');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function build(spec: object, source?: Buffer, view?: Buffer) {
  return buildToolPackage(Buffer.from(JSON.stringify(spec)), source, view);
}

let directory: string;
let store: LocalToolStore;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'connbase-extension-'));
  store = new LocalToolStore(directory);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('更新组合成员之前明确提示受影响的精确版本，取消预览不改变旧包', async () => {
  const file = join(directory,'dependency.cbp');
  const member = {...quickjs, id:steps[0].id, version:steps[0].version};
  writeFileSync(file, build(member,code,panel));
  store.install((await store.preview(file)).token);
  writeFileSync(file, build({...pipeline,name:'组合验收'}));
  store.install((await store.preview(file)).token);
  writeFileSync(file, build({...member,version:'1.1.0'},code,panel));
  const preview = await store.preview(file);
  expect(preview.warning).toContain('组合验收');
  expect(preview.warning).toContain('v1.0.0');
  expect(store.list().find(tool=>tool.id===member.id)?.version).toBe('1.0.0');
});

it.each(extensionExamples)('校验、安装和重启后读取 $extension.runtime.type 原始文件', async spec => {
  const type = spec.extension.runtime.type;
  const source = type === 'wasm' ? binary : type === 'protocol' || type === 'quickjs' ? code : undefined;
  const view = spec.extension.ui ? panel : undefined;
  expect(extensionPermissions(spec.extension)).toEqual(spec.permissions);
  const bytes = build(spec, source, view);
  const { code: parsed, panel: parsedView } = parseCbpBytes(bytes);
  expect(parsed).toEqual(source);
  expect(parsedView).toEqual(view);
  const file = join(directory, 'input.cbp');
  writeFileSync(file, bytes);
  const preview = await store.preview(file);
  expect(preview.tool).toMatchObject({ script: 'extension', scriptHash: digest(bytes), extension: spec.extension });
  expect(preview.tool.connector).toBeUndefined();
  expect(preview.tool.filter).toEqual({});
  expect(JSON.stringify(preview)).not.toContain('<p>');
  const [installed] = store.install(preview.token);
  store = new LocalToolStore(directory);
  expect(store.list()).toEqual([installed]);
  const files = store.extensionFiles(installed);
  expect(files.code).toEqual(source);
  expect(files.panel).toBe(view?.toString());
  expect(() => store.scriptSource(installed)).toThrow();
  expect(() => store.extensionFiles({ ...installed, filter: { operation: 'INSERT' } })).toThrow();
  expect(() => store.extensionFiles({ ...installed, connector: { driver: 'mysql', defaultPort: 3306, profile:{kind:'sql',transport:'tcp',accentColor:'#123abc',capabilities:[]} } })).toThrow();
  files.code?.fill(0);
  expect(store.extensionFiles(installed).code).toEqual(source);
  store.setEnabled(installed.id, false);
  expect(() => store.extensionFiles(installed)).toThrow();
  store.uninstall(installed.id);
  expect(() => store.extensionFiles(installed)).toThrow();
});

it('拒绝所有未声明文件、额外入口和损坏的面板、脚本、Wasm 头', () => {
  const readme = Buffer.from('使用说明');
  const valid = fixturePackage(quickjs, code, readme, { 'panel.html': panel });
  expect(inspectToolPackage(valid).scriptHash).toBe(digest(valid));
  for (const bad of [Buffer.alloc(0), Buffer.from('  \n'), Buffer.from([255]), Buffer.from('a\0b'), Buffer.alloc(65537, 65)]) {
    expect(() => build(quickjs, bad, panel)).toThrow();
    expect(() => build(quickjs, code, bad)).toThrow();
  }
  for (const bytes of [
    fixturePackage(quickjs, code), fixturePackage(protocol), fixturePackage(wasm, binary),
    fixturePackage(wasm, code, undefined, { 'index.wasm': binary }),
    fixturePackage(wasm, undefined, readme, { 'index.wasm': code }),
    fixturePackage(protocol, undefined, readme, { 'index.wasm': binary }),
    fixturePackage(pipeline, code), fixturePackage(stdio, code, readme, { 'panel.html': panel }),
    fixturePackage(scriptManifest, code, readme, { 'panel.html': panel }),
    fixturePackage(quickjs, code, readme, { 'panel.html': panel, 'extra.js': code }),
  ]) expect(() => inspectToolPackage(bytes)).toThrow();
  expect(() => build(wasm, Buffer.from('0061736d02000000', 'hex'))).toThrow();
  expect(() => build(wasm, binary.subarray(0, 7))).toThrow();
  expect(() => build(wasm, binary, panel)).toThrow();
  expect(() => build(stdio, code, panel)).toThrow();
  expect(() => build(pipeline, code)).toThrow();
});

it('精确限定清单、权限顺序、驱动及本地服务字段', () => {
  for (const patch of [
    { kind: 'connector' }, { targets: ['mysql'] }, { runtime: runtimes.quickjs }, { filter: {} },
    { permissions: ['ai:tool', 'ui:panel'] }, { permissions: ['ui:panel'] }, { permissions: ['ai:tool', 'ai:tool'] },
    { extension: { ...quickjs.extension, ai: 1 } }, { extension: { ...quickjs.extension, extra: 1 } },
    { extension: { ...quickjs.extension, runtime: { type: 'quickjs', entry: '../index.mjs' } } },
  ]) expect(() => build({ ...quickjs, ...patch }, code, panel)).toThrow();
  for (const patch of [
    { defaultPort: 0 }, { defaultPort: 65536 }, { defaultPort: 3.14 }, { defaultPort: '4321' },
    { entry: 'index.wasm' }, { tls: 'true' }, { tls: undefined }, { host: 'localhost' },
  ]) expect(() => build({ ...protocol, extension: { ...protocol.extension, runtime: { ...runtimes.protocol, ...patch } } }, code)).toThrow();
  for (const service of ['', 'Service', '../demo', 'run cmd', 'a..b', 'a'.repeat(101)]) {
    expect(() => build({ ...stdio, extension: { ...stdio.extension, runtime: { type: 'stdio', service, protocolVersion:1 } } }, undefined, panel)).toThrow();
  }
  expect(() => build({ ...protocol, kind: 'tool' }, code)).toThrow();
  for (const spec of [protocol, stdio]) {
    expect(() => build({ ...spec, permissions: [...spec.permissions, 'ai:tool'], extension: { ...spec.extension, ai: true } },
      spec === protocol ? code : undefined, spec === stdio ? panel : undefined)).toThrow();
  }
  expect(() => build({ ...protocol, permissions: ['network:connection', 'ui:panel'],
    extension: { ...protocol.extension, ui: true } }, code, panel)).toThrow();
});

it('组合工具只能引用 2 至 8 个不同的外部插件和精确版本', () => {
  const combine = (items: unknown[]) => build({ ...pipeline, extension: {
    ...pipeline.extension, runtime: { type: 'pipeline', steps: items },
  } });
  const eight = Array.from({ length: 8 }, (_, i) => ({ id: 'demo.step-' + i, version: '1.0.0' }));
  expect(() => combine(eight)).not.toThrow();
  for (const invalid of [
    [], [steps[0]], [...eight, steps[0]], [steps[0], { ...steps[0], version: '2.0.0' }],
    [steps[0], { ...steps[1], id: extensionBase.id }], [steps[0], { ...steps[1], id: 'builtin.test' }],
    [steps[0], { ...steps[1], version: '^1.2' }], [steps[0], { ...steps[1], extra: true }],
  ]) expect(() => combine(invalid)).toThrow();
});

it('升级锁定完整配置，停用或包被替换后不可读取', async () => {
  const preview = (data: Buffer) => {
    const file = join(directory,'input.cbp');
    writeFileSync(file, data);
    return store.preview(file);
  };
  const initial = build(protocol, code);
  const [old] = store.install((await preview(initial)).token);
  const next = { ...protocol, version: '2.0.0' };
  for (const runtime of [{ ...runtimes.protocol, tls: false }, { ...runtimes.protocol, defaultPort: 4567 }]) {
    const changed = build({ ...next, extension: { ...protocol.extension, runtime } }, code);
    await expect(preview(changed)).rejects.toThrow();
    expect(() => store.extensionFiles({ ...old, extension: { ...protocol.extension, runtime } })).toThrow();
  }
  const upgrade = build({ ...next, extension: { ai: false, runtime: runtimes.protocol, ui: false } }, code);
  const [active] = store.install((await preview(upgrade)).token);
  expect(() => store.extensionFiles(old)).toThrow();
  expect(store.extensionFiles(active).code).toEqual(code);
  store.setEnabled(active.id, false);
  expect(() => store.extensionFiles(active)).toThrow();
  store.setEnabled(active.id, true);
  const archive = readdirSync(directory).find(name => name.startsWith('script-') && name.endsWith('.cbp'))!;
  writeFileSync(join(directory, archive), initial);
  expect(() => store.extensionFiles(active)).toThrow();
});

it('保留已校验的设备型号用于检索，不赋予其他能力', async () => {
  const runtime = { ...protocol.extension.runtime, deviceModels:['ESP32','ESP32-S3'] };
  const spec = { ...protocol, extension:{...protocol.extension,runtime} };
  const file = join(directory,'device.cbp');
  writeFileSync(file,build(spec,code));
  const preview = await store.preview(file);
  expect(preview.tool.extension?.runtime).toEqual(runtime);
  expect(extensionPermissions(preview.tool.extension!)).toEqual(['network:connection']);
  expect(pluginTerms(preview.tool)).toContain('ESP32-S3');
  store.install(preview.token);
  expect(new LocalToolStore(directory).list()[0].extension?.runtime).toEqual(runtime);
});

it('拒绝伪造标签、错误设备型号及不属于该运行方式的声明', () => {
  for (const deviceModels of [null, [], [''], ['ESP32','ESP32'], ['a'.repeat(41)], ['-a'], ['ESP32\n'],
    ['ESP 32'], [3], 'ESP32', Array.from({length:9}, (_,n) => 'model'+n)]) {
    const runtime = {...protocol.extension.runtime, deviceModels};
    expect(() => build({...protocol, extension:{...protocol.extension,runtime}},code)).toThrow(/deviceModels/);
  }
  const runtime = {...quickjs.extension.runtime, deviceModels:['ESP32']};
  expect(() => build({...quickjs,extension:{...quickjs.extension,runtime}},code,panel)).toThrow();
  expect(() => build({...protocol,tags:['mysql']},code)).toThrow();
});
