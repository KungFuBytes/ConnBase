import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectToolPackage, LocalToolStore, parsePublishManifest } from '../src/main/tools/localTools';
import { textProfile, code, fixturePackage, scriptManifest } from './fixtures/toolPackage';
import { readCbpBytes, parseCbpBytes } from '../src/main/tools/localToolPackage';
import { driverPath } from './fixtures/workbenchContract';
import { buildToolPackage } from '../src/main/tools/buildPackage';
import { generateKeyPairSync, sign } from 'node:crypto';
import { matchesFilter } from '../src/shared/types/localTools';
import { APP_VERSION } from '../src/shared/utils/pluginCompatibility';
import { pluginCatalog } from '../src/shared/plugins/catalog';
import { isToolVersion, newer, supportsAppVersion } from '../src/shared/utils/toolVersion';
import type { BinlogEvent } from '../src/shared/types/binlog';

let directory: string;
let store: LocalToolStore;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'connbase-local-tools-'));
  store = new LocalToolStore(directory);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

const sample = (name: string) => join(process.cwd(), 'examples', 'orders-' + name);
const manifest = JSON.parse(readFileSync(sample('delete.json'), 'utf8'));
function write(name: string, contents: Buffer | string) {
  const file = join(directory, name);
  writeFileSync(file, contents);
  return file;
}
function filterSpec(filter: object) {
  return { extension: { ...manifest.extension, runtime: { type: 'binlog-filter', filter } } };
}
function custom(patch: Record<string, unknown>) {
  return write('manifest.json', JSON.stringify({ ...manifest, ...patch }));
}

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
function filterPackage(patch: Record<string, unknown>) {
  return fixturePackage({ ...manifest, ...patch });
}

describe('客户端版本与插件版本分开判断', () => {
  it('最低版本包含自身，忽略构建信息并按数值比较预发布版本', () => {
    expect(supportsAppVersion('2.0.0-beta.4+abc', '2.0.0-beta.4+xyz')).toBe(true);
    expect(supportsAppVersion('2.0.0-beta.4', '2.0.0-beta.10')).toBe(true);
    expect(supportsAppVersion('2.0.0-beta.10', '2.0.0-beta.4')).toBe(false);
    expect(supportsAppVersion('2.0.0', '2.0.0-beta.4')).toBe(false);
    expect(supportsAppVersion('2.0.0-beta.4', '2.0.0')).toBe(true);
    expect(supportsAppVersion('1', '2.0.0')).toBe(false);
    expect(supportsAppVersion('1.0.0', 'invalid')).toBe(false);
  });

  it('旧清单和无效最低版本不能打包或导入，旧索引原样保留', async () => {
    for (const patch of [
      { schemaVersion:'1.2' }, { minAppVersion:undefined }, { minAppVersion:2 },
      { minAppVersion:'^2.0.0' }, { minAppVersion:'2.0.0-beta.04' },
    ]) {
      await expect(store.preview(custom(patch))).rejects.toThrow(/1\.3|minAppVersion/);
      expect(() => buildToolPackage(Buffer.from(JSON.stringify({ ...manifest, ...patch })))).toThrow(/1\.3|minAppVersion/);
    }
    const { minAppVersion, ...old } = parsePublishManifest(manifest);
    const legacy = JSON.stringify([old]);
    const path = write('plugins.json', legacy);
    expect(() => store.list()).toThrow(/minAppVersion.*原文件已保留/);
    await expect(store.preview(custom({}))).rejects.toThrow(/原文件已保留/);
    expect(readFileSync(path, 'utf8')).toBe(legacy);
  });

  it('允许打包高版本插件，但不能覆盖正在使用的旧版', async () => {
    const first = await store.preview(custom({ minAppVersion:APP_VERSION, version:'90.0.0' }));
    const [installed] = store.install(first.token);
    const file = join(directory, 'plugins.json');
    const before = readFileSync(file, 'utf8');
    const future = { ...manifest, minAppVersion:'999.0.0', version:'90.0.1' };
    const bytes = buildToolPackage(Buffer.from(JSON.stringify(future)));
    await expect(store.preview(write('future.cbp', bytes))).rejects.toThrow(/升级客户端.*999\.0\.0/);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(store.list()).toEqual([installed]);
  });

  it('低版本客户端可查看、停用和卸载，但不能启用或加载插件代码', async () => {
    const path = write('input.cbp', fixturePackage(scriptManifest, code));
    const [installed] = store.install((await store.preview(path)).token);
    const [row] = JSON.parse(readFileSync(join(directory, 'plugins.json'), 'utf8'));
    write('plugins.json', JSON.stringify([{ ...row, minAppVersion:'999.0.0' }]));
    const [current] = store.list();
    expect(pluginCatalog([current])[0]).toMatchObject({ available:false, reason:expect.stringMatching(/升级客户端/) });
    expect(() => store.scriptSource(current)).toThrow(/升级客户端/);
    store.setEnabled(installed.id, false);
    expect(() => store.setEnabled(installed.id, true)).toThrow(/升级客户端/);
    expect(store.uninstall(installed.id)).toEqual([]);
  });
});

describe('Binlog 脚本插件', () => {
  const pack = (patch: Record<string, unknown> = {}, body = code) =>
    fixturePackage({ ...scriptManifest, ...patch }, body);
  const snapshots = () => readdirSync(directory).filter(name => name.endsWith('.cbp') && name !== 'input.cbp');

  it('限定目标、权限组合和已校验的 CBP，独立清单不能导入或自动打包', async () => {
    const script = inspectToolPackage(fixturePackage(scriptManifest, code, Buffer.from('使用说明')));
    expect(script).toEqual(parsePublishManifest(scriptManifest, code));
    expect(script).toMatchObject({ script: 'mysql-binlog', scriptHash: digest(code), author: '未署名' });
    expect(script.filter).toEqual({});
    expect(inspectToolPackage(pack(textProfile)).script).toBe('extension');
    const raw = Buffer.from(JSON.stringify(scriptManifest));
    await expect(store.preview(write('script.json', raw))).rejects.toThrow(/cbp/i);
    expect(() => buildToolPackage(raw)).toThrow(/index.mjs/i);
    expect(() => inspectToolPackage(fixturePackage(scriptManifest))).toThrow(/index.mjs/);
    for (const patch of [
      { kind: 'connector' }, { category: 'database-tool' }, { filter: {} }, { script: 'mysql-binlog' },
      { targets: undefined }, { permissions: undefined }, { targets: [] }, { permissions: ['network'] },
      { targets: ['redis'] }, { permissions: ['connector:read:mysql'] },
      { permissions: ['binlog:read:mysql', 'binlog:read:mysql'] },
      { extension: { ...scriptManifest.extension, runtime: { type: 'binlog', entry: 'script.js' } } },
      { extension: { ...scriptManifest.extension, runtime: { ...scriptManifest.extension.runtime, args: [] } } },
      { extension: { ...scriptManifest.extension, ui: true } }, { extension: { ...scriptManifest.extension, ai: true } },
      { runtime: { type: 'node', entry: 'index.mjs' } }, { market: {} }, { schemaVersion: '1.0' },
    ]) {
      expect(() => inspectToolPackage(pack(patch))).toThrow();
    }
  });

  it('对原始字节校验脚本摘要、大小、空白字符、NUL 及非法 UTF-8', () => {
    const max = Buffer.alloc(64 * 1024, 65);
    expect(inspectToolPackage(pack({}, max)).scriptHash).toBe(digest(max));
    for (const invalid of [
      Buffer.alloc(0), Buffer.from(' \t\r\n'), Buffer.from('\uFEFF'), Buffer.from('a\0b'),
      Buffer.from([0xc0, 0x80]), Buffer.alloc(65537, 65),
    ]) {
      expect(() => inspectToolPackage(pack({}, invalid))).toThrow();
      expect(() => parsePublishManifest(scriptManifest, invalid)).toThrow();
    }
    const changed = pack();
    const comment = changed.indexOf(code);
    changed[comment] ^= 1;
    expect(() => inspectToolPackage(changed)).toThrow();
  });

  it('保存审核时的不可变快照，重启后只向主进程返回已启用版本的脚本', async () => {
    const input = write('input.cbp', pack());
    const preview = await store.preview(input);
    writeFileSync(input, pack({}, Buffer.from('替换代码')));
    expect(JSON.stringify(preview)).not.toContain('仅保留在主进程');
    preview.tool.scriptHash = '0'.repeat(64);
    const installed = store.install(preview.token)[0];
    expect(installed.scriptHash).toBe(digest(code));
    expect(JSON.stringify(installed)).not.toContain('仅保留在主进程');
    expect(store.scriptSource(installed)).toBe(code.toString());
    expect(readFileSync(join(directory, 'plugins.json'), 'utf8')).not.toContain('仅保留在主进程');
    store = new LocalToolStore(directory);
    expect(store.list()).toEqual([installed]);
    expect(store.scriptSource(store.list()[0])).toBe(code.toString());
    for (const patch of [{ id: 'other' }, { version: '1.0.1' }, { scriptHash: '0'.repeat(64) }]) {
      expect(() => store.scriptSource({ ...installed, ...patch })).toThrow();
    }
    expect(() => store.scriptSource({ ...installed, script: 'extension' })).toThrow();
    store.setEnabled(installed.id, false);
    expect(() => store.scriptSource(installed)).toThrow();
    store.setEnabled(installed.id, true);
    expect(store.scriptSource(installed)).toBe(code.toString());
    store.uninstall(installed.id);
    expect(() => store.scriptSource(installed)).toThrow();
    expect(snapshots()).toEqual([]);
  });

  it('只允许同权限脚本升级，旧版本快照失效并清理', async () => {
    const initial = await store.preview(write('input.cbp', pack()));
    const old = store.install(initial.token)[0];
    const version = '1.1.0';
    const update = pack({ version }, Buffer.from('新版'));
    await expect(store.preview(write('input.cbp', pack({ version, ...textProfile })))).rejects.toThrow(/权限/);
    await expect(store.preview(custom({ id: old.id, version }))).rejects.toThrow(/类型/);
    const current = store.install((await store.preview(write('input.cbp', update))).token)[0];
    expect(() => store.scriptSource(old)).toThrow();
    expect(store.scriptSource(current)).toBe('新版');
    expect(snapshots()).toHaveLength(1);
    store.uninstall(old.id);
    store.install((await store.preview(custom({ id: old.id }))).token);
    await expect(store.preview(write('input.cbp', update))).rejects.toThrow(/类型/);
  });

  it('即使脚本未修改也拒绝替换归档或冒充其他来源', async () => {
    const preview = await store.preview(write('input.cbp', pack()));
    const installed = store.install(preview.token)[0];
    expect(store.scriptSource(installed)).toBe(code.toString());
    const forged = { ...installed, market: { origin: 'remote' } };
    expect(() => store.scriptSource(forged)).toThrow();
    const [archive] = snapshots();
    const changed = fixturePackage(scriptManifest, code, Buffer.from('替换说明'));
    write(archive, changed);
    expect(() => store.scriptSource(installed)).toThrow();
    write(archive, pack({}, Buffer.from('不同内容')));
    expect(() => store.scriptSource(installed)).toThrow();
    rmSync(join(directory, archive));
    expect(() => store.scriptSource(installed)).toThrow();
    expect(store.uninstall(installed.id)).toEqual([]);
  });

  it('不能修改本地索引来提升权限、切换来源或伪造脚本身份', async () => {
    const bytes = pack();
    const [installed] = store.install((await store.preview(write('input.cbp', bytes))).token);
    const original = JSON.parse(readFileSync(join(directory, 'plugins.json'), 'utf8'))[0];
    for (const patch of [
      { script: 'extension' }, { scriptHash: 'f'.repeat(64) }, { market: { origin: 'remote' } },
      { name: '冒用其他脚本名称' }, { filter: { table: 'orders' } },
    ]) {
      write('plugins.json', JSON.stringify([{ ...original, ...patch }]));
      expect(() => store.scriptSource(store.list()[0])).toThrow();
    }
    write('plugins.json', JSON.stringify([original]));
    expect(store.scriptSource(installed)).toBe(code.toString());
  });
});

describe('签名驱动', () => {
  const archive = driverPath('mysql');
  const raw = readFileSync(join('plugins','connectors','mysql','manifest.json'));
  const bytes = readFileSync(archive);
  const spec = JSON.parse(raw.toString());

  it('签名连接器升级拒绝更改连接类型或移除现有能力', async () => {
    store.install((await store.preview(archive)).token);
    const [row] = JSON.parse(readFileSync(join(directory, 'plugins.json'), 'utf8'));
    for (const [changes, reason] of [
      [{ capabilities:['mysql.binlog.read','db.custom'] }, /连接器能力/],
      [{ fields:[{key:'extra',label:'通行凭据',type:'password'}] }, /连接器字段类型/],
      [{ kind:'redis', capabilities:[] }, /连接器类型/],
    ] as const) {
      const connector = { ...row.connector, profile:{ ...row.connector.profile,...changes } };
      const prior = JSON.stringify([{ ...row, version:'1.0.0', connector }]);
      const file = write('plugins.json', prior);
      await expect(store.preview(archive)).rejects.toThrow(reason);
      expect(readFileSync(file, 'utf8')).toBe(prior);
    }
  });
  const {type, ...preset} = spec.extension.runtime;
  const expected = inspectToolPackage(bytes);
  const snapshots = () => readdirSync(directory).filter(name=>name.endsWith('.cbp'));

  it('只导入完整 CBP，预览无法修改安装快照，驱动不匹配 Binlog 事件', async () => {
    await expect(store.preview('plugins/connectors/mysql/manifest.json')).rejects.toThrow(/driver.cjs/);
    const preview = await store.preview(archive);
    const packaged = parseCbpBytes(bytes).manifest as typeof spec;
    const {type:runtime, ...published} = packaged.extension.runtime;
    expect(runtime).toBe('connector');
    if (process.env.CONNBASE_TEST_DEV_CBP_DIR) expect(published).toEqual(preset);
    expect(preview.tool).toMatchObject({id:'drivers.mysql', connector:published, enabled:true});
    expect(matchesFilter({position:4,endPosition:42,serverId:1,eventType:'Query',info:'SELECT 1'},preview.tool.filter)).toBe(false);
    preview.tool.connector!.profile.capabilities.length = 0;
    store.pendingPlugin(preview.token)!.connector!.defaultPort = 22;
    expect(store.pendingPlugin(preview.token)).toEqual(expected);
    expect(store.install(preview.token)).toEqual([expected]);
    const reopened = new LocalToolStore(directory);
    expect(reopened.driverSource(expected).length).toBeGreaterThan(65536);
    expect(snapshots()).toHaveLength(1);
    reopened.setEnabled(expected.id,false);
    expect(()=>store.driverSource(expected)).toThrow();
    reopened.uninstall(expected.id);
    expect(snapshots()).toHaveLength(0);
  });

  it('拒绝另一签名人，即使归档内 SHA-256 全部正确', () => {
    const {privateKey}=generateKeyPairSync('ed25519');
    expect(()=>buildToolPackage(raw,Buffer.from('module.exports = {}'),undefined,
      sums=>sign(null,sums,privateKey))).toThrow(/签名无效/);
  });

  it('只允许合法声明，不接受连接信息、混合插件或伪造来源', () => {
    const parse=(patch:object,top:object={})=>parsePublishManifest({...spec,...top,
      extension:{...spec.extension,runtime:{type,...preset,...patch}}},Buffer.from('x'),undefined,'1'.repeat(64));
    for(const patch of [
      {driver:'../other'}, {driver:'__proto__'}, {defaultPort:'3306'}, {defaultPort:0},
      {defaultPort:1.5}, {defaultPort:65536}, {defaultPort:-1}, {profile:null},
      {host:'localhost'}, {password:'forbidden'}, {entry:'index.mjs'}, {uri:'file:///test'},
      ...[{transport:'file'},{kind:'ssh'},{accentColor:'red'},{capabilities:['x','x']},
          {capabilities:['#']},{defaults:{password:'test'}}].map(p=>({profile:{...preset.profile,...p}}))
    ]) expect(()=>parse(patch)).toThrow();
    for(const patch of [{id:'connbase.example'},{id:'mysql'},{id:'test..driver'},{id:'builtin.x'},
      {permissions:['network:connection']},{targets:['mysql']},{market:{}},{filter:{}},{kind:'tool'}]){
      expect(()=>parse({},patch)).toThrow();
    }
    expect(() => parse({driver:'custom_sql'})).toThrow(/mysql.binlog.read/);
    expect(parse({driver:'custom_sql',defaultPort:65535,profile:{...preset.profile,capabilities:[]}}).connector?.driver).toBe('custom_sql');
  });

  it('拒绝重复字段和浮点数端口', async () => {
    const valid=JSON.stringify(spec);
    const duplicate=valid.replace('"runtime":','"runt\\u0069me":{"password":"omitted"},"runtime":');
    expect(()=>buildToolPackage(Buffer.from(duplicate))).toThrow(/重复字段/);
    await expect(store.preview(write('duplicate.json',duplicate))).rejects.toThrow(/重复字段/);
    for (const port of ['3306.0','3.306e3','3306.00000000000001']) {
      expect(()=>buildToolPackage(Buffer.from(valid.replace('"defaultPort":3306','"defaultPort":'+port)))).toThrow(/整数/);
    }
  });

  it('原始归档损坏或被替换后拒绝加载', async () => {
    const [plugin]=store.install((await store.preview(archive)).token);
    await expect(store.preview(archive)).rejects.toThrow(/高于/);
    const [file]=snapshots();
    write(file,readFileSync('examples/optional/redis.cbp'));
    expect(()=>store.driverSource(plugin)).toThrow(/快照/);
    write(file,bytes);
    expect(store.driverSource(plugin).length).toBeGreaterThan(0);
    store.setEnabled(plugin.id,false);
    expect(()=>store.driverSource(plugin)).toThrow();
  });

  it('拒绝混入旧预设的索引并保留原文件，重验索引和包内声明', async () => {
    const [driver]=store.install((await store.preview(archive)).token);
    const [row]=JSON.parse(readFileSync(join(directory,'plugins.json'),'utf8'));
    const legacy={...driver,id:'legacy.mysql',connector:{driver:'mysql',defaultPort:3306}};
    const mixed=JSON.stringify([legacy,row]);
    const file=write('plugins.json',mixed);
    expect(()=>store.list()).toThrow(/已保留/);
    expect(readFileSync(file,'utf8')).toBe(mixed);
    for(const patch of [{filter:{operation:'DELETE'}},{connector:null},{archiveHash:'bad'},
      {connector:{...preset,password:'forbidden'}}]){
      write('plugins.json',JSON.stringify([{...row,...patch}]));
      expect(()=>store.list()).toThrow(/已保留/);
    }
    write('plugins.json',JSON.stringify([{...row,connector:{...preset,defaultPort:3307}}]));
    expect(()=>store.driverSource(store.list()[0])).toThrow(/快照/);
  });

  it('确认时重新检查版本与类型，防止并发安装覆盖',async()=>{
    const token=(await store.preview(archive)).token;
    const other=new LocalToolStore(directory);
    other.install((await other.preview(archive)).token);
    expect(()=>store.install(token)).toThrow(/版本/);
    await expect(store.preview(archive)).rejects.toThrow(/高于当前版本/);
    const filter=filterPackage({id:spec.id,version:'3.0.0'});
    await expect(store.preview(write('filter.cbp',filter))).rejects.toThrow(/类型/);
  });
});

describe('local package boundaries', () => {
  it('keeps independent preview and pending snapshots', async () => {
    const bytes = await readCbpBytes(sample('delete.cbp'));
    expect(inspectToolPackage(new Uint8Array(bytes))).toEqual((await store.preview(sample('delete.json'))).tool);
    const preview = await store.preview(sample('delete.cbp'));
    const original = structuredClone(preview.tool);
    preview.tool.filter.table = 'changed';
    store.pendingPlugin(preview.token)!.filter.table = 'changed';
    expect(store.pendingPlugin(preview.token)).toEqual(original);
    expect(store.pendingPlugin('other')).toBeUndefined();
    expect(store.install(preview.token)).toEqual([original]);
    expect(store.pendingPlugin(preview.token)).toBeUndefined();
    expect(new LocalToolStore(directory).list()).toEqual([original]);
  });

  it('rejects invalid archive boundaries or forged authority', async () => {
    const data = filterPackage({});
    await expect(readCbpBytes(sample('delete.json'))).rejects.toThrow(/cbp/);
    await expect(readCbpBytes(write('big.cbp', Buffer.alloc(16*1024*1024+1)))).rejects.toThrow(/大小/);
    expect(() => inspectToolPackage(Buffer.alloc(16*1024*1024+1))).toThrow(/大小/);
    expect(() => inspectToolPackage(filterPackage({market:{}}))).toThrow(/字段/);
    await expect(store.preview(custom({market:{}}))).rejects.toThrow(/字段/);
    const invalidDescriptor = Buffer.from(data);
    invalidDescriptor[invalidDescriptor.indexOf(Buffer.from([0x50, 0x4b, 7, 8])) + 4] ^= 1;
    expect(() => inspectToolPackage(invalidDescriptor)).toThrow(/格式/);
    const central = data.readUInt32LE(data.length - 6);
    const hidden = Buffer.concat([data.subarray(0, central), Buffer.from('unlisted'), data.subarray(central)]);
    hidden.writeUInt32LE(central + 8, hidden.length - 6);
    expect(() => inspectToolPackage(hidden)).toThrow(/格式/);
    expect(store.list()).toEqual([]);
  });

  it('rejects non-local installs without changing the index or silently reusing a previous preview', async () => {
    const preview = await store.preview(sample('delete.cbp'));
    const tool = preview.tool;
    const saved = JSON.stringify([{ ...tool, market: {
      origin:'https://example.invalid', releaseId:'1', sha256:'a'.repeat(64), disabled:false,
    }}]);
    const file = write('plugins.json', saved);
    expect(() => store.list()).toThrow(/已保留/);
    expect(() => store.install(preview.token)).toThrow(/已保留/);
    expect(() => store.setEnabled(tool.id, true)).toThrow(/已保留/);
    expect(() => store.uninstall(tool.id)).toThrow(/已保留/);
    expect(readFileSync(file, 'utf8')).toBe(saved);
  });
});

it('compares large versions and prereleases safely and rejects malformed input', () => {
  expect(newer('9007199254740993.0.0', '9007199254740992.0.0')).toBe(true);
  expect(newer('1.0.0-x.9007199254740993', '1.0.0-x.9007199254740992')).toBe(true);
  expect(newer('1.0.0-a', '1.0.0-123')).toBe(true);
  expect(newer('1.0.0+build1', '1.0.0+build2')).toBe(false);
  for (const bad of ['broken', '1.0', '1.0.0-01', '1.00.0', '1.0.0+' + 'a'.repeat(59)]) {
    expect(isToolVersion(bad)).toBe(false);
    expect(newer(bad, '0.0.1')).toBe(false);
    expect(newer('9.9.9', bad)).toBe(false);
  }
});

describe('local tool installation', () => {
  it.each(['delete', 'update', 'insert'])('imports the shipped %s CBP and JSON equivalently', async name => {
    const raw = await store.preview(sample(name + '.json'));
    const pkg = await store.preview(sample(name + '.cbp'));
    expect(pkg.tool).toEqual(raw.tool);
    expect(pkg.tool.filter).toEqual({ operation: name.toUpperCase(), table: 'orders' });
    expect(store.list()).toEqual([]);
    expect(() => store.install(raw.token)).toThrow(/失效/);
    expect(store.install(pkg.token)).toEqual([pkg.tool]);
    expect(() => store.install(pkg.token)).toThrow(/失效/);
    expect(new LocalToolStore(directory).list()).toEqual([pkg.tool]);
  });

  it('installs the verified preview, not a later edit of the input or IPC payload', async () => {
    const preview = await store.preview(custom({}));
    preview.tool.filter.table = 'changed';
    custom(filterSpec({ table: 'different' }));
    expect(store.install(preview.token)[0].filter).toEqual(manifest.extension.runtime.filter);
    const copy = store.list();
    copy[0].filter.table = 'changed';
    expect(store.list()[0].filter).toEqual(manifest.extension.runtime.filter);
  });

  it('expires the one-use preview, including after failed input and state mutations', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const stale = await store.preview(custom({}));
    vi.setSystemTime(Date.now() + 300_000);
    expect(store.pendingPlugin(stale.token)).toBeUndefined();
    expect(() => store.install(stale.token)).toThrow(/失效/);
    const first = await store.preview(custom({}));
    await expect(store.preview(custom({ version: 'invalid' }))).rejects.toThrow();
    expect(() => store.install(first.token)).toThrow(/失效/);
    store.install((await store.preview(custom({}))).token);
    const update = await store.preview(custom({ version: '1.2.0' }));
    store.setEnabled(manifest.id, false);
    expect(() => store.install(update.token)).toThrow(/失效/);
    expect(store.list()[0].version).toBe(manifest.version);
  });

  it('supports upgrades, preserves disabled state across restarts, and removes only the selected ID', async () => {
    store.install((await store.preview(sample('insert.cbp'))).token);
    store.install((await store.preview(custom({ version: '1.0.0-rc.2' }))).token);
    store.setEnabled(manifest.id, false);
    store = new LocalToolStore(directory);
    for (const version of ['1.0.0-rc.10', '1.0.0', '1.9.0', '1.10.0']) {
      const update = await store.preview(custom({ version }));
      expect(update.tool.enabled).toBe(false);
      const installed = store.install(update.token);
      expect(installed).toHaveLength(2);
      expect(installed[0]).toMatchObject({ version, enabled: false });
    }
    for (const version of ['1.10.0+build', '1.10.0', '1.10.0-rc.2', '1.9.9']) {
      await expect(store.preview(custom({ version }))).rejects.toThrow(/高于/);
    }
    expect(store.setEnabled(manifest.id, true)[0].enabled).toBe(true);
    expect(store.uninstall(manifest.id).map(t => t.id)).toEqual(['demo.orders.insert']);
    expect(() => store.uninstall(manifest.id)).toThrow();
    expect(() => store.setEnabled('demo.orders.insert', 'true' as unknown as boolean)).toThrow();
  });

  it('leaves corrupted persisted data untouched', async () => {
    const file = write('plugins.json', '[] invalid');
    expect(() => store.list()).toThrow(/已保留/);
    await expect(store.preview(custom({}))).rejects.toThrow(/已保留/);
    expect(readFileSync(file, 'utf8')).toBe('[] invalid');
  });
});

describe('manifest & archive validation', () => {
  it.each([
    { schemaVersion: '2.0' }, { kind: 'connector' }, { id: '../bad' }, { id: 'builtin.binlog' },
    { id: 'a..b' }, { version: '1.02.0' }, { version: '1.2.0-beta.01' }, { name: 'a\u202eb' },
    { author: {} }, { runtime: { type: 'node', entry: 'index.mjs' } },
    { runtime: { type: 'binlog-filter', command: ['node'] } },
    { targets: ['mysql', 'redis'] }, { targets: [] }, { permissions: ['connector:write:mysql'] },
    { permissions: ['connector:read:mysql', 'network'] }, { optionalTargets: ['ssh'] },
    filterSpec({}), filterSpec({ operation: 'DROP' }), filterSpec({ table: '' }),
    filterSpec({ table: ['orders'] }), filterSpec({ sql: 'SELECT 1' }), { filter: manifest.extension.runtime.filter },
    { extension: { ...manifest.extension, ui: true } }, { extension: { ...manifest.extension, ai: true } },
  ])('rejects unsupported input %j', async patch => {
    await expect(store.preview(custom(patch))).rejects.toThrow();
    expect(store.list()).toEqual([]);
  });

  it('rejects broken archives, unsupported paths, forged sizes and SHA mismatch', async () => {
    const original = readFileSync(sample('delete.cbp'));
    const unsafe = Buffer.from(original.toString('latin1').replaceAll('manifest.json', '../other.json'), 'latin1');
    await expect(store.preview(write('bad.cbp', unsafe))).rejects.toThrow(/路径/);
    const small = Buffer.from(original);
    const central = original.readUInt32LE(original.length - 6);
    small.writeUInt32LE(1, 22);
    small.writeUInt32LE(1, central + 24);
    await expect(store.preview(write('bad.cbp', small))).rejects.toThrow(/损坏/);
    const damaged = Buffer.from(original);
    const checksumStart = damaged.indexOf('{"manifest.json":');
    const hex = checksumStart + 20;
    damaged[hex] = damaged[hex] === 48 ? 49 : 48;
    await expect(store.preview(write('bad.cbp', damaged))).rejects.toThrow(/损坏/);
    // A valid ZIP CRC alone does not establish that the manifest matches checksums.json.
    const changed = crc32(damaged.subarray(checksumStart, central));
    const second = damaged.indexOf(Buffer.from([0x50, 0x4b, 1, 2]), central + 4);
    damaged.writeUInt32LE(changed, second + 16);
    damaged.writeUInt32LE(changed, damaged.readUInt32LE(second + 42) + 14);
    await expect(store.preview(write('bad.cbp', damaged))).rejects.toThrow(/SHA-256/);
    await expect(store.preview(write('bad.cbp', original.subarray(0, -1)))).rejects.toThrow(/格式/);
    await expect(store.preview(write('bad.cbp', Buffer.alloc(16*1024*1024+1)))).rejects.toThrow(/大小/);
    await expect(store.preview(write('bad.json', Buffer.alloc(65537)))).rejects.toThrow(/大小/);
    await expect(store.preview(write('bad.json', Buffer.from([0xff])))).rejects.toThrow(/UTF-8/);
    await expect(store.preview(write('bad.js', '{}'))).rejects.toThrow(/清单/);
  });

  it('拒绝未授权的 Node 入口，即使文件摘要校验通过', async () => {
    const raw = fixturePackage({ ...scriptManifest, extension: { ...scriptManifest.extension, runtime: { type: 'node', entry: 'index.mjs' } } }, code);
    expect(() => inspectToolPackage(raw)).toThrow();
    await expect(store.preview(write('node.cbp', raw))).rejects.toThrow();
    expect(store.list()).toEqual([]);
  });
});

it('filters conjunctively and never infers missing table metadata', () => {
  const event: BinlogEvent = {
    position: 4, endPosition: 120, serverId: 1, info: '', eventType: 'Delete_rows',
    table: 'orders', database: 'store', operation: 'DELETE',
  };
  expect(matchesFilter(event, manifest.extension.runtime.filter)).toBe(true);
  expect(matchesFilter(event, { database: 'store' })).toBe(true);
  expect(matchesFilter(event, { table: 'Orders' })).toBe(false);
  expect(matchesFilter(event, { operation: 'INSERT' })).toBe(false);
  expect(matchesFilter({ ...event, table: undefined }, manifest.extension.runtime.filter)).toBe(false);
  expect(matchesFilter(event, { ...manifest.extension.runtime.filter, database: 'other' })).toBe(false);
});
