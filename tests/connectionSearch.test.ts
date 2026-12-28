import { expect, it } from 'vitest';
import type { ConnectionConfig } from '../src/shared/types/connection';
import { filterConnections } from '../src/renderer/components/common/connectionSearch';

const groups = [{ id: 'g1', name: '华北 结算', color: '#333', order: 0 }];
const common: ConnectionConfig = {
  id: 'db', name: '订单', host: 'localhost', type: 'mysql', port: 3306, database: 'shop', env: 'prod',
  ssh: { enabled: false, host: '', username: '', port: 22, authMethod: 'password' },
  ssl: { enabled: false, rejectUnauthorized: true }, createdAt: '', updatedAt: '',
};
const tagged = { ...common, groupId: 'g1', tags: ['一线', 'Ops组'] };
const other = { ...common, id: 'other', name: '账单', env: 'dev' } as const;
const find = (query: string) => filterConnections([tagged, other], groups, query);

it('按真实分组名和任意标签定位连接，支持多字段、大小写和全角输入', () => {
  expect(find('华北').matches).toEqual([tagged]);
  expect(find('一线').matches).toEqual([tagged]);
  expect(find(' ＯＰＳ 结算 一线 订单 PROD ').matches).toEqual([tagged]);
  expect(find('结算 账单').matches).toEqual([]);
  expect(find('Ops').labelMatch).toBe(true);
});

it('未分组、无标签和原有主机或库名搜索不受影响', () => {
  expect(find('  ').matches).toEqual([tagged, other]);
  expect(find('未分组').matches).toEqual([other]);
  expect(find('LOCALHOST SHOP').matches).toEqual([tagged, other]);
  expect(find('shop').labelMatch).toBe(false);
  expect(find('未命中的表名').labelMatch).toBe(false);
});

it('连接换组或删除分组后使用当前分组目录', () => {
  const result = filterConnections([tagged], [], '华北');
  expect(result.groupTitle(tagged)).toBeUndefined();
  expect(result.matches).toEqual([]);
  expect(filterConnections([tagged], [], '未分组').matches).toEqual([tagged]);
});
