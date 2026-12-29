import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppStore } from '../src/main/storage/appStore';
import { exportConnections } from '../src/main/storage/exportConnection';
import type { StoredTransferRecovery } from '../src/main/storage/transferRecovery';
import type { ConnectionConfig } from '../src/shared/types/connection';
import { testCrypto } from './fixtures/testCrypto';

let directory: string;
let store: AppStore;
let vault: ReturnType<typeof testCrypto>;
const file = () => join(directory, 'nexusdb-store.json');
const disk = () => fs.readFileSync(file(), 'utf8');
const restart = () => new AppStore(directory, testCrypto(directory));
const connection = (id: string): ConnectionConfig => ({
  id, name: id, type: 'postgresql', env: 'local', connectorSource: 'local', connectorId: 'drivers.postgresql',
  host: 'example.invalid', port: 5432, createdAt: '', updatedAt: '',
  ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
  ssl: { enabled: false, rejectUnauthorized: true },
});

type Entry = StoredTransferRecovery['entries'][number];
function recovery(statuses: Entry['status'][] = ['committed', 'not-run']): StoredTransferRecovery {
  return {
    id: randomUUID(), revision: randomUUID(), updatedAt: new Date().toISOString(), binding: 'a'.repeat(64),
    entries: statuses.map((status, i) => ({
      signature: 'b'.repeat(64), status,
      item: {
        mode: 'upsert',
        source: { connectionId: 'from', database: 'sales', schema: 'public', table: 'price_list_' + i },
        target: { connectionId: 'to', database: 'warehouse', schema: 'stock', table: 'inventory_' + i },
        mapping: [{ source: 'sku', target: 'code' }, { source: 'price', target: 'cost' }, { source: 'memo', target: null }],
      },
    })),
  };
}

beforeEach(() => {
  directory = fs.mkdtempSync(join(tmpdir(), 'connbase-recovery-'));
  vault = testCrypto(directory);
  store = new AppStore(directory, vault);
  for (const id of ['from', 'to']) store.saveConnection(connection(id));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

it('加密保留多轮中断进度，隔离调用方、另一工作区和连接导出', () => {
  const batch = recovery(['not-run', 'committed', 'unknown', 'stopped', 'failed', 'committed', 'not-run', 'unknown']);
  batch.entries[0].item.mode = 'append';
  batch.entries[1].item.mode = 'skip';
  batch.entries[4].item.mode = 'update';
  const expected = structuredClone(batch);
  expect(store.listTransferRecoveries()).toEqual([]);
  store.saveTransferRecovery(batch);
  batch.entries[0].item.mapping[0].target = 'edited';
  store.listTransferRecoveries()[0].entries.pop();
  expect(store.listTransferRecoveries()).toEqual([expected]);
  expect(restart().listTransferRecoveries()).toEqual([expected]);
  for (const value of [disk(), JSON.stringify(exportConnections(store.getConnections(), []))]) {
    for (const marker of ['transferRecoveries', 'price_list_', expected.id, expected.binding]) expect(value).not.toContain(marker);
  }
  const other = join(directory, 'other');
  expect(new AppStore(other, testCrypto(other)).listTransferRecoveries()).toEqual([]);
  const original = disk();
  expect(() => new AppStore(directory, testCrypto(other))).toThrow(/原文件已保留/);
  expect(disk()).toBe(original);
});

it('锁定后拒绝查看、更新和删除，重启解锁后可继续读取', async () => {
  const batch = recovery();
  store.saveTransferRecovery(batch);
  const passphrase = randomUUID();
  await vault.configure('', passphrase, 15, true, () => store.reseal());
  vault.lock();
  const original = disk();
  expect(() => store.listTransferRecoveries()).toThrow(/锁定/);
  expect(() => store.transferConnectionRevision('from')).toThrow(/锁定/);
  expect(() => store.saveTransferRecovery(recovery())).toThrow(/锁定/);
  expect(() => store.removeTransferRecovery(batch.id, batch.revision)).toThrow(/锁定/);
  expect(disk()).toBe(original);
  const reopened = testCrypto(directory);
  reopened.prepare(directory);
  expect(reopened.status().locked).toBe(true);
  await reopened.unlock(passphrase);
  expect(new AppStore(directory, reopened).listTransferRecoveries()).toEqual([batch]);
}, 20_000);

it('只有最新版本可以更新和删除，旧版本与已删除记录不会覆盖新进度', () => {
  const batch = recovery();
  const next = { ...batch, revision: randomUUID() };
  store.saveTransferRecovery(batch);
  expect(() => store.saveTransferRecovery(next)).toThrow(/变化/);
  expect(() => store.saveTransferRecovery(batch, batch.revision)).toThrow(/变化/);
  store.saveTransferRecovery(next, batch.revision);
  const before = disk();
  expect(() => store.saveTransferRecovery({ ...next, revision: randomUUID() }, batch.revision)).toThrow(/变化/);
  expect(() => store.removeTransferRecovery(batch.id, batch.revision)).toThrow(/变化/);
  expect(() => store.removeTransferRecovery(randomUUID(), next.revision)).toThrow(/变化/);
  expect(disk()).toBe(before);
  expect(restart().listTransferRecoveries()).toEqual([next]);
  store.removeTransferRecovery(next.id, next.revision);
  expect(() => store.saveTransferRecovery(batch, next.revision)).toThrow(/变化/);
  expect(() => store.removeTransferRecovery(next.id, next.revision)).toThrow(/变化/);
  expect(restart().listTransferRecoveries()).toEqual([]);
});

it('拒绝超额新增，允许更新和移除，不自动淘汰其他批次', () => {
  const batches = Array.from({ length: 20 }, () => recovery());
  for (const batch of batches) store.saveTransferRecovery(batch);
  const before = disk();
  expect(() => store.saveTransferRecovery(recovery())).toThrow(/20/);
  expect(disk()).toBe(before);
  const next = { ...batches[0], revision: randomUUID() };
  store.saveTransferRecovery(next, batches[0].revision);
  expect(restart().listTransferRecoveries()).toHaveLength(20);
  store.removeTransferRecovery(next.id, next.revision);
  store.saveTransferRecovery(recovery());
  expect(restart().listTransferRecoveries()).toEqual(expect.arrayContaining(batches.slice(1)));
});

it('严格限制整表任务、连接、映射、状态、摘要和大小，拒绝额外字段与全已提交记录', () => {
  const batch = recovery();
  const [one, two] = batch.entries;
  const { item } = two;
  const { source, target, mapping } = item;
  const mutate = (patch: object) => ({ ...batch, entries: [one, { ...two, item: { ...item, ...patch } }] });
  const huge = Array.from({ length: 512 }, (_, i) => ({ source: '列'.repeat(400) + i, target: String(i) }));
  const bad: unknown[] = [
    null, { ...batch, id: 'not-an-id' }, { ...batch, revision: '00000000-0000-1000-8000-000000000000' },
    { ...batch, binding: 'A'.repeat(64) }, { ...batch, updatedAt: '2025-02-29T00:00:00.000Z' },
    { ...batch, entries: [one] }, { ...batch, entries: Array(2) }, recovery(Array(9).fill('not-run')),
    recovery(['committed', 'committed']), { ...batch, token: 'forbidden' },
    { ...batch, entries: [one, { ...two, signature: 'abc' }] },
    { ...batch, entries: [one, { ...two, status: 'in-progress' }] },
    { ...batch, entries: [one, { ...two, sample: [] }] },
    mutate({ filter: undefined }), mutate({ filter: { whereClause: 'a = 1' } }), mutate({ requestId: randomUUID() }),
    mutate({ mode: 'replace' }), mutate({ source: { ...source, password: 'forbidden' } }),
    mutate({ source: { ...source, table: 'PRICE_LIST_0' } }), mutate({ target: { ...target, table: 'inventory_0' } }),
    mutate({ source: { ...source, database: 'other' } }), mutate({ target: { ...target, schema: 'other' } }),
    mutate({ target: { ...target, connectionId: 'unknown' } }), mutate({ source: { ...source, table: 'bad\0' } }),
    mutate({ mapping: [] }), mutate({ mapping: [mapping[2]] }), mutate({ mapping: [mapping[0]] }),
    mutate({ mapping: [...mapping, mapping[0]] }),
    mutate({ mapping: [...mapping, { source: 'new', target: 'cost' }] }),
    mutate({ mapping: [...mapping, { source: '', target: null }] }),
    mutate({ mapping: [...mapping, { source: 'new', target: '' }] }),
    mutate({ mapping: [...mapping, { source: 'new', target: null, value: 'forbidden' }] }),
    mutate({ mapping: huge }),
  ];
  for (const id of ['from', 'missing']) {
    const wrong = recovery();
    for (const entry of wrong.entries) entry.item.target.connectionId = id;
    bad.push(wrong);
  }
  const before = disk();
  for (const [index, value] of bad.entries()) {
    expect(() => store.saveTransferRecovery(value as StoredTransferRecovery), 'invalid case ' + index).toThrow();
  }
  expect(disk()).toBe(before);
  expect(store.listTransferRecoveries()).toEqual([]);
});

it('文件内恢复记录损坏时拒绝打开，保留原始密文', () => {
  const original = JSON.parse(vault.openWorkspace(disk()));
  const batch = recovery();
  for (const transferRecoveries of [null, {}, [batch, batch], [{ ...batch, binding: null }],
    Array.from({ length: 21 }, () => recovery()), [{ ...batch, requestId: randomUUID() }]]) {
    const invalid = vault.sealWorkspace(JSON.stringify({ ...original, transferRecoveries }));
    fs.writeFileSync(file(), invalid);
    expect(() => restart()).toThrow(/原文件已保留/);
    expect(disk()).toBe(invalid);
  }
});

it('加密或原子替换失败后保留版本和原文件，临时文件只包含密文', () => {
  const batch = recovery();
  store.saveTransferRecovery(batch);
  const before = disk();
  const next = { ...batch, revision: randomUUID() };
  vi.spyOn(vault, 'sealWorkspace').mockImplementationOnce(() => { throw Error('seal'); });
  expect(() => store.saveTransferRecovery(next, batch.revision)).toThrow('seal');
  expect(disk()).toBe(before);
  const written = vi.spyOn(fs, 'writeFileSync');
  vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Error('rename'); });
  expect(() => store.removeTransferRecovery(batch.id, batch.revision)).toThrow('rename');
  expect(written).toHaveBeenCalledWith(expect.any(String), expect.not.stringContaining('transferRecoveries'),
    expect.objectContaining({ mode: 0o600, flag: 'wx', flush: true }));
  expect(fs.readdirSync(directory)).toEqual(['nexusdb-store.json']);
  expect(disk()).toBe(before);
  expect(store.listTransferRecoveries()).toEqual([batch]);
  store.saveTransferRecovery(next, batch.revision);
  expect(restart().listTransferRecoveries()).toEqual([next]);
});

it.each(['from', 'to'])('删除 %s 端连接时仅清理相关续做任务，重建同名连接也不恢复旧进度', id => {
  store.saveConnection(connection('other'));
  const keep = recovery();
  for (const entry of keep.entries) {
    const side = id === 'from' ? entry.item.source : entry.item.target;
    side.connectionId = 'other';
  }
  store.saveTransferRecovery(keep);
  store.saveTransferRecovery(recovery());
  store.deleteConnection(id);
  expect(() => store.transferConnectionRevision(id)).toThrow(/不存在/);
  store.saveConnection(connection(id));
  expect(restart().listTransferRecoveries()).toEqual([keep]);
});

it('连接和共享跳板机配置变化会更新绑定版本，其他连接版本不变', () => {
  const jump = store.saveConnection({ ...connection('jump'), ssh: {
    enabled: true, host: 'jump.invalid', port: 22, username: 'test', authMethod: 'password',
    share: true, hostFingerprint: 'SHA256:' + 'A'.repeat(43),
  } });
  store.saveConnection({ ...connection('from'), ssh: { ...jump.ssh, share: undefined, sharedFrom: jump.id } });
  const source = store.transferConnectionRevision('from'), target = store.transferConnectionRevision('to');
  expect(source).toMatch(/^[0-9a-f]{64}$/);
  expect(restart().transferConnectionRevision('from')).toBe(source);
  store.saveConnection({ ...jump, name: 'renamed jump' });
  expect(store.transferConnectionRevision('from')).not.toBe(source);
  expect(store.transferConnectionRevision('to')).toBe(target);
  store.saveConnection({ ...connection('to'), database: 'new_target' });
  expect(store.transferConnectionRevision('to')).not.toBe(target);
});
