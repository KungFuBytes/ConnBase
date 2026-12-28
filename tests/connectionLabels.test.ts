import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { testCrypto } from './fixtures/testCrypto';
import { AppStore } from '../src/main/storage/appStore';
import { exportConnections, parseConnectionExport } from '../src/main/storage/exportConnection';
import type { ConnectionConfig } from '../src/shared/types/connection';

let dir: string;
let store: AppStore;
const open = () => new AppStore(dir, testCrypto(dir));
const disk = () => fs.readFileSync(path.join(dir, 'nexusdb-store.json'), 'utf8');
const connection: ConnectionConfig = {
  id: 'one', name: '主库', type: 'mysql', env: 'prod', host: 'localhost', port: 3306,
  ssh: { enabled: false, host: '', username: '', port: 22, authMethod: 'password' },
  ssl: { enabled: false, rejectUnauthorized: true }, createdAt: '', updatedAt: '',
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connbase-labels-'));
  store = open();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('connbase-labels-')) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('新建连接时同批保存分组和多标签，再次打开沿用名称与原始拼写', () => {
  const first = store.saveConnection({ ...connection, tags: [' CRM ', '北区', 'crm'] }, ' 订单 API ');
  expect(first.tags).toEqual(['CRM', '北区']);
  expect(first.env).toBe('prod');
  expect(store.getGroups().find(g => g.id === first.groupId)?.name).toBe('订单 API');
  first.tags?.push('未保存');
  expect(store.getConnectionById(first.id)?.tags).toEqual(['CRM', '北区']);

  store = open();
  expect(store.getTagNames()).toEqual(['CRM', '北区']);
  const second = store.saveConnection({ ...connection, id: 'two', tags: ['crm', '只读'] }, '订单 api');
  expect(second.groupId).toBe(first.groupId);
  expect(second.tags).toEqual(['CRM', '只读']);
  expect(store.saveGroup({ name: '订单 Api', id: 'other', color: '#fff', order: 7 }).id).toBe(first.groupId);
  expect(store.getGroups().filter(g => g.name.startsWith('订单'))).toHaveLength(1);
  expect(store.saveConnection({ ...second, tags: [] }).groupId).toBe(first.groupId);
  expect(store.saveConnection({ ...first, tags: [] }, '').groupId).toBeUndefined();
  store.deleteConnection(second.id);
  store = open();
  expect(store.getTagNames()).toEqual(['CRM', '北区', '只读']);
  expect(store.getGroups().some(g => g.id === first.groupId)).toBe(true);
  expect(store.getConnectionById(first.id)?.tags).toEqual([]);
  expect(store.getConnectionById(first.id)?.groupId).toBeUndefined();
});

it('保存失败时连接、分组和标签全部维持原值，重试只写入一次', () => {
  const raw = disk();
  const groups = store.getGroups();
  const saves = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('写入失败'); });
  const save = () => store.saveConnection({ ...connection, tags: ['新标签'] }, '新分组');
  expect(save).toThrow('写入失败');
  expect(disk()).toBe(raw);
  expect(fs.readdirSync(dir).some(name => name.endsWith('.tmp'))).toBe(false);
  expect(store.getConnections()).toEqual([]);
  expect(store.getGroups()).toEqual(groups);
  expect(store.getTagNames()).toEqual([]);
  saves.mockClear();
  save();
  expect(saves).toHaveBeenCalledTimes(1);
  expect(open().getTagNames()).toEqual(['新标签']);
});

it('拒绝无效标签和分组，读取损坏的历史标签时保留原始文件', () => {
  const raw = disk();
  for (const invalid of [' ', '\t', 'No\nLine', '空\u0000字符']) {
    expect(() => store.saveConnection({ ...connection, tags: [invalid] }, '新分组')).toThrow(/标签/);
    expect(() => store.saveConnection(connection, invalid)).toThrow(/分组/);
    expect(() => store.saveGroup({ name: invalid, id: 'test', color: '#fff', order: 7 })).toThrow(/分组/);
  }
  expect(disk()).toBe(raw);
  const crypto = testCrypto(dir);
  const state = JSON.parse(crypto.openWorkspace(raw));
  const malformed = crypto.sealWorkspace(JSON.stringify({ ...state, tagNames: [null] }));
  fs.writeFileSync(path.join(dir, 'nexusdb-store.json'), malformed);
  expect(open).toThrow(/原文件已保留/);
  expect(disk()).toBe(malformed);
});

it('导入时按名称复用本地分组与标签，异名但编号相同的分组分开保存', () => {
  const local = store.saveConnection({ ...connection, tags: ['VIP'] }, 'Billing');
  const groups = [
    { name: ' billing ', id: 'remote', color: '#fff', order: 7 },
    { name: '支付', id: local.groupId!, color: '#fff', order: 8 },
  ];
  const file = exportConnections([
    { ...connection, id: 'a', groupId: 'remote', tags: ['vip', '账单'], password: 'hidden' },
    { ...connection, id: 'b', groupId: local.groupId, tags: ['账单', '退款'] },
  ], groups);
  const raw = JSON.stringify(file);
  expect(raw).not.toContain('hidden');
  expect(parseConnectionExport(raw).connections[1].tags).toEqual(['账单', '退款']);
  expect(store.importConnections(raw)).toBe(2);
  store = open();
  const [, same, other] = store.getConnections();
  expect(same.groupId).toBe(local.groupId);
  expect(same.tags).toEqual(['VIP', '账单']);
  expect(other.groupId).not.toBe(local.groupId);
  expect(store.getGroups().find(g => g.id === other.groupId)?.name).toBe('支付');
  expect(store.getTagNames()).toEqual(['VIP', '账单', '退款']);
});

it('批量导入遇到非法标签或缺少分组时不留下半份配置', () => {
  const raw = disk();
  const groups = [{ name: '新分组', id: 'new', color: '#fff', order: 7 }];
  const first = { ...connection, groupId: 'new', tags: ['新标签'] };
  for (const invalid of [{ tags: [123] }, { tags: 'abc' }, { tags: ['\n'] }, { groupId: 'unknown' }]) {
    const file = exportConnections([first, { ...connection, id: 'two' }], groups);
    Object.assign(file.connections[1], invalid);
    expect(() => store.importConnections(JSON.stringify(file))).toThrow();
    expect(store.getConnections()).toEqual([]);
    expect(store.getGroups().some(g => g.id === 'new')).toBe(false);
    expect(store.getTagNames()).toEqual([]);
    expect(disk()).toBe(raw);
  }
});
