import { attachTestDriver } from './fixtures/connector';
import { createRequire } from 'node:module';
import type { Pool } from 'mysql2/promise';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriverLogin } from '../src/shared/types/connection';
import type { BinlogRequest } from '../src/shared/types/binlog';
import { createAdapter } from '../plugins/connectors/mysql';
import { createAdapter as createOceanbase } from '../plugins/connectors/oceanbase';
import type { BaseAdapter } from '../sdk/adapter';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { checkBinlog, listBinlogs, readBinlog } from '../plugins/workbenches/data/src/main/tools/binlog';

// The driver workspace has its own mysql2 dependency. Intercept its pool, not the desktop test client.
const mysql = createRequire(new URL('../plugins/drivers/mysql/package.json', import.meta.url))('mysql2/promise') as typeof import('mysql2/promise');
const file = 'mysql-bin.000002';
const request: BinlogRequest = { connectionId: 'mysql-1', file, position: 4, limit: 2 };
const files = [
  { Log_name: 'mysql-bin.000001', File_size: '128001' },
  { Log_name: file, File_size: 9800, Encrypted: 'No' },
];

function event(pos: number, kind: string, info: string) {
  return {
    Log_name: file, Pos: pos, End_log_pos: pos + 100, Event_type: kind, Server_id: 17, Info: info,
  };
}

function testConnection(): DriverLogin {
  return {
    id: request.connectionId, name: 'MySQL', type: 'mysql', env: 'dev', readOnly: true,
    host: 'test.invalid', port: 3306, createdAt: '', updatedAt: '',
    ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
    ssl: { enabled: false, rejectUnauthorized: true },
  };
}

async function setup() {
  const config = testConnection();
  // Exercise the actual connector down to the mysql2 wire boundary, without a database.
  const query = vi.fn();
  const pool = { query, getConnection: async () => ({ release() {} }) };
  vi.spyOn(mysql, 'createPool').mockReturnValue(pool as unknown as Pool);
  const adapter: BaseAdapter = createAdapter(config, config.host, config.port, false);
  await adapter.connect();
  const driver = {driver:'mysql', profile:{capabilities:['mysql.binlog.read']}};
  const session = { adapter, config, driver, state: { status: 'connected' } };
  const getSession = vi.fn(() => session);
  const registry = { getSession } as unknown as ConnectionRegistry;
  return { query, session, registry, getSession };
}

afterEach(() => vi.restoreAllMocks());

describe('MySQL binlog preflight', () => {
  it('lists files once, checks precisely one event and never returns its contents', async () => {
    const {query, registry} = await setup();
    const authorize = vi.fn(async () => {});
    query.mockResolvedValueOnce([files]).mockResolvedValueOnce([[event(4, 'Query', 'sensitive')]]);
    expect(await checkBinlog(registry, request.connectionId, authorize)).toEqual({ok:true, files:[
      {name:'mysql-bin.000001',size:128001}, {name:file,size:9800},
    ]});
    expect(query.mock.calls).toEqual([
      [{sql:'SHOW BINARY LOGS', timeout:15000}],
      [{sql:'SHOW BINLOG EVENTS IN ? FROM ? LIMIT ?', values:[file, 4, 1], timeout:15000}],
    ]);
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  it.each([
    [false, {errno:1381}, 'logging', 'log_bin'],
    [false, {errno:1227}, 'access', 'REPLICATION CLIENT'],
    [true, {errno:1142}, 'access', 'REPLICATION SLAVE'],
    [true, {errno:1373}, 'logging', '文件已变化'],
    [false, {errno:1045}, 'connection', '身份验证'],
    [true, {code:'ECONNRESET'}, 'connection', '断开'],
    [true, {code:'ETIMEDOUT'}, 'connection', '超时'],
    [false, {errno:9999}, 'logging', '获取二进制日志列表'],
    [true, {errno:9999}, 'access', '验证日志事件读取能力'],
  ] as const)('maps eventQuery=%s and %o to safe guidance', async (eventQuery, error, stage, expected) => {
    const {query, registry} = await setup();
    if (eventQuery) query.mockResolvedValueOnce([files]);
    query.mockRejectedValueOnce({...error, message:'sensitive payload'});
    const result = await checkBinlog(registry, request.connectionId, async () => {});
    expect(result).toMatchObject({ok:false, stage});
    expect(JSON.stringify(result)).toContain(expected);
    expect(JSON.stringify(result)).not.toMatch(/sensitive|mysql-bin/);
    expect(query).toHaveBeenCalledTimes(eventQuery ? 2 : 1);
  });

  it('does not query absent files or interpolate an unsafe server-provided file name', async () => {
    const {query, registry} = await setup();
    query.mockResolvedValueOnce([[]]).mockResolvedValueOnce([[{Log_name:"invalid'file.000001", File_size:128}]]);
    await expect(checkBinlog(registry, request.connectionId, async () => {})).resolves.toMatchObject({
      ok:false, stage:'logging', reason:expect.stringContaining('没有可读取'),
    });
    await expect(checkBinlog(registry, request.connectionId, async () => {})).resolves.toMatchObject({ok:false});
    expect(query).toHaveBeenCalledTimes(2);
  });

  it.each([1, 2, 3])('rejects a replacement session during authorization %i', async changeOn => {
    const {query, registry, session} = await setup();
    query.mockResolvedValueOnce([files]).mockResolvedValueOnce([[event(4,'Query','hidden')]]);
    let checks = 0;
    const result = await checkBinlog(registry, request.connectionId, async () => {
      if (++checks === changeOn) session.adapter = createAdapter(session.config, 'other.invalid', 3306, false);
    });
    expect(result).toMatchObject({ok:false, stage:'connection'});
    expect(query).toHaveBeenCalledTimes(changeOn - 1);
  });

  it('rejects an obsolete reader even if it declares the capability', async () => {
    const legacy = {list:vi.fn(), read:vi.fn(), scan:vi.fn()};
    const adapter = {capabilities:{'mysql.binlog.read':legacy}};
    const driver = {driver:'mysql', profile:{capabilities:['mysql.binlog.read']}};
    const session = {adapter, driver, state:{status:'connected'}};
    const registry = {getSession:()=>session} as unknown as ConnectionRegistry;
    await expect(checkBinlog(registry, request.connectionId, async () => {})).resolves.toMatchObject({ok:false,stage:'capability'});
    await expect(readBinlog(registry, request)).rejects.toThrow('读取能力');
    expect(legacy.read).not.toHaveBeenCalled();
    expect(legacy.list).not.toHaveBeenCalled();
  });
});

describe('MySQL binlog tool', () => {
  it('resolves only the session-bound read capability, without importing the driver class', async () => {
    const list = vi.fn(async () => [{name:file, size:104}]);
    const read = vi.fn(async () => ({events:[], nextPosition:null}));
    const adapter = {capabilities:{'mysql.binlog.read':{probe:vi.fn(), list, read, scan:vi.fn()}}};
    const driver = {driver:'mysql', profile:{capabilities:['mysql.binlog.read']}};
    const session = {adapter, config:testConnection(), driver, state:{status:'connected'}};
    const registry = {getSession:()=>session} as unknown as ConnectionRegistry;
    expect(await listBinlogs(registry,request.connectionId)).toEqual([{name:file,size:104}]);
    expect(await readBinlog(registry,request)).toEqual({events:[],nextPosition:null});
    expect(read).toHaveBeenCalledWith({file, position:4, limit:2}, expect.any(Object));
    // Only permissions declared by this signed connector may be used.
    driver.profile.capabilities = [];
    await expect(readBinlog(registry,request)).rejects.toThrow('读取能力');
    driver.profile.capabilities = ['mysql.binlog.read'];
    driver.driver = 'another';
    await expect(readBinlog(registry,request)).rejects.toThrow('读取能力');
    driver.driver = 'mysql';
    // A valid SQL adapter without this capability must not receive any Binlog query.
    Object.assign(adapter, {capabilities:{}});
    await expect(readBinlog(registry,request)).rejects.toThrow('读取能力');
    expect(read).toHaveBeenCalledOnce();
  });
  it.each([1, 2])('pins the MySQL adapter across permission check %i', async (changeOn) => {
    const { query, registry, session } = await setup();
    query.mockResolvedValueOnce([files]).mockResolvedValueOnce([[]]);
    let checks = 0;
    const check = async () => {
      if (++checks === changeOn) session.adapter = createAdapter(session.config, 'other.invalid', 3306, false);
    };
    await expect(readBinlog(registry, request, check)).rejects.toThrow('已切换');
    expect(query).toHaveBeenCalledTimes(changeOn === 1 ? 0 : 2);
  });

  it.each([1, 2])('never returns a file list from a different session after permission check %i', async changeOn => {
    const { session, registry, query } = await setup();
    query.mockResolvedValueOnce([files]);
    let checks = 0;
    const check = async () => {
      if (++checks === changeOn) session.adapter = createAdapter(session.config, 'other.invalid', 3306, false);
    };
    await expect(listBinlogs(registry, request.connectionId, check)).rejects.toThrow('已切换');
    expect(query).toHaveBeenCalledTimes(changeOn === 1 ? 0 : 1);
  });

  it('reads a loopback protocol fixture through a real ConnectionRegistry and mysql2 pool', async () => {
    const { ConnectionRegistry } = await import('../src/main/drivers/registry');
    const { startBinlogServer } = createRequire(import.meta.url)('./fixtures/mysql-binlog.cjs');
    const server = await startBinlogServer();
    const registry = new ConnectionRegistry();
    const config = { ...testConnection(), ...attachTestDriver(registry,'mysql'), host: '127.0.0.1', port: server.port, username: 'demo', password: 'demo' };
    try {
      expect((await registry.testConnection(config)).success).toBe(true);
      expect((await registry.connect(config)).status).toBe('connected');
      const schema = await registry.getSqlAdapter(config.id).getSchemaTree();
      expect(schema.databases[0].name).toBe('shop');
      expect(schema.databases[0].tables?.[0].name).toBe('orders');
      expect((await registry.getSqlAdapter(config.id).executeQuery('SELECT 1')).hasError).toBe(false);
      const [first] = await listBinlogs(registry, config.id);
      expect(first).toEqual({ name: 'mysql-bin.000001', size: 606 });
      const page = await readBinlog(registry, { ...request, file: first.name, limit: 3 });
      expect(page.nextPosition).toBe(249);
      const last = await readBinlog(registry, {
        ...request, file: first.name, position: page.nextPosition!, limit: 6,
      });
      expect(last.nextPosition).toBeNull();
      const changes = last.events.filter(e => e.operation);
      expect(changes.map(e => e.operation)).toEqual(['INSERT', 'UPDATE', 'DELETE']);
      expect(changes.every(e => e.database === 'shop' && e.table === 'orders')).toBe(true);
      await expect(readBinlog(registry, { ...request, file: first.name, position: 5 })).rejects.toThrow('位置无效');
    } finally {
      await registry.disconnectAll();
      await server.close();
    }
    await expect(listBinlogs(registry, config.id)).rejects.toThrow('断开');
  });

  it('uses the existing read-only adapter and paginates at the next event position', async () => {
    const { query, registry, getSession } = await setup();
    const first = event(4, 'Format_desc', 'MySQL');
    const second = event(104, 'Table_map', 'table_id: 42 (shop.orders)');
    const third = event(204, 'Delete_rows', 'table_id: 42 flags: STMT_END_F');
    const fourth = event(304, 'Xid', 'COMMIT');
    query.mockResolvedValueOnce([files])
      .mockResolvedValueOnce([[first, second, third]])
      .mockResolvedValueOnce([[third, fourth]]);
    expect(await listBinlogs(registry, request.connectionId)).toEqual([
      { name: 'mysql-bin.000001', size: 128001 }, { name: file, size: 9800 },
    ]);
    expect(getSession).toHaveBeenCalledWith(request.connectionId);
    const page = await readBinlog(registry, request);
    expect(page.events).toHaveLength(2);
    expect(page.events[1]).toMatchObject({ table: 'orders', database: 'shop', eventType: 'Table_map' });
    expect(page.nextPosition).toBe(204);
    const last = await readBinlog(registry, { ...request, position: page.nextPosition! });
    expect(last.events[0]).toEqual({
      position: 204, endPosition: 304, serverId: 17, eventType: 'Delete_rows', info: third.Info,
      database: 'shop', table: 'orders', operation: 'DELETE',
    });
    expect(last.nextPosition).toBeNull();
    expect(query.mock.calls.map(([opts]) => mysql.format(opts.sql, opts.values))).toEqual([
      'SHOW BINARY LOGS',
      "SHOW BINLOG EVENTS IN 'mysql-bin.000002' FROM 4 LIMIT 3",
      "SHOW BINLOG EVENTS IN 'mysql-bin.000002' FROM 204 LIMIT 3",
    ]);
  });

  it('scopes table maps to statements and does not guess unseen table IDs', async () => {
    const { registry, query } = await setup();
    query.mockResolvedValueOnce([files]).mockResolvedValueOnce([[
      event(4, 'Table_map', 'table_id: 10 (db.t1)'),
      event(104, 'Table_map', 'table_id: 11 (db.t2)'),
      event(204, 'Write_rows', 'table_id: 11 flags: '),
      event(304, 'Partial_update_rows', 'table_id: 10 flags: STMT_END_F'),
      event(404, 'Update_rows', 'table_id: 11 flags: STMT_END_F'),
      event(504, 'Query', 'use \x60db\x60; delete from t1 where id = 3'),
      event(604, 'Rows_query', 'insert into x values (1)'),
      event(704, 'Query', 'x'.repeat(10000)),
    ]]);
    const page = await readBinlog(registry, { ...request, limit: 500 });
    expect(page.events[2]).toMatchObject({ operation: 'INSERT', table: 't2' });
    expect(page.events[3]).toMatchObject({ operation: 'UPDATE', table: 't1' });
    expect(page.events[4].table).toBeUndefined();
    expect(page.events[5].operation).toBe('DELETE');
    expect(page.events[6].operation).toBeUndefined();
    expect(page.events[7].info).toContain('已截断');
    expect(page.events[7].info.length).toBeLessThan(4200);
  });

  it('rejects invalid IPC values before issuing a query', async () => {
    const { registry, query } = await setup();
    for (const input of [
      null, {}, { ...request, connectionId: '' },
      ...['../mysql-bin.000002', 'bin\\name.000001', "bin'log.000001", 'a.0001;SELECT 1', ['a.001']]
        .map(file => ({ ...request, file })),
      ...[0, 3, -1, 4.5, '4', NaN, 2 ** 32].map(position => ({ ...request, position })),
      ...[0, -1, 501, Infinity, '5', 2.3].map(limit => ({ ...request, limit })),
    ]) {
      await expect(readBinlog(registry, input as BinlogRequest)).rejects.toThrow();
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a disconnected, non-MySQL, or replaced session', async () => {
    const { session, registry, getSession, query } = await setup();
    getSession.mockImplementationOnce(() => { throw new Error('session missing'); });
    await expect(listBinlogs(registry, request.connectionId)).rejects.toThrow('断开');
    const adapter = session.adapter;
    session.adapter = createOceanbase({...session.config,type:'oceanbase'}, 'test.invalid', 2881, false);
    expect(session.adapter).not.toHaveProperty('showBinaryLogs');
    expect(session.adapter).not.toHaveProperty('showBinlogEvents');
    await expect(readBinlog(registry, request)).rejects.toThrow('读取能力');
    expect(query).not.toHaveBeenCalled();
    session.adapter = adapter;
    query.mockResolvedValueOnce([files]).mockImplementationOnce(async () => {
      session.adapter = createAdapter(session.config, 'test.invalid', 3306, false);
      return [[]];
    });
    await expect(readBinlog(registry, request)).rejects.toThrow('切换');
  });

  it('checks the server file list and handles rotation between list and read', async () => {
    const { registry, query } = await setup();
    query.mockResolvedValueOnce([files]).mockRejectedValueOnce({ errno: 1220 });
    await expect(readBinlog(registry, { ...request, file: 'bin.000099' })).rejects.toThrow('不在列表');
    expect(query).toHaveBeenCalledOnce();
    await expect(readBinlog(registry, request)).rejects.toThrow('已轮换');
  });

  it('returns actionable errors without leaking driver text', async () => {
    const { registry, query } = await setup();
    query.mockRejectedValueOnce({ errno: 1381 })
      .mockRejectedValueOnce({ errno: 1227 })
      .mockResolvedValueOnce([files])
      .mockRejectedValueOnce({ errno: 1227 })
      .mockRejectedValueOnce({ code: 'PROTOCOL_SEQUENCE_TIMEOUT' })
      .mockRejectedValueOnce({ code: 'ECONNRESET' })
      .mockRejectedValueOnce(new Error('secret'));
    await expect(listBinlogs(registry, request.connectionId)).rejects.toThrow('未开启');
    await expect(listBinlogs(registry, request.connectionId)).rejects.toThrow('REPLICATION CLIENT');
    await expect(readBinlog(registry, request)).rejects.toThrow('REPLICATION SLAVE');
    await expect(readBinlog(registry, request)).rejects.toThrow('超时');
    await expect(readBinlog(registry, request)).rejects.toThrow('断开');
    await expect(readBinlog(registry, request)).rejects.not.toThrow('secret');
  });

  it('never loops on a compressed transaction or skips over an overlapping page', async () => {
    const { registry, query } = await setup();
    const compressed = event(104, 'Transaction_payload', '');
    const child = event(104, 'Write_rows', 'table_id: 10');
    query.mockResolvedValueOnce([files])
      .mockResolvedValueOnce([[event(4, 'Format_desc', ''), compressed, child]])
      .mockResolvedValueOnce([[compressed, child]])
      .mockResolvedValueOnce([[]]);
    const page = await readBinlog(registry, request);
    expect(page.events).toHaveLength(1);
    expect(page.nextPosition).toBe(104);
    await expect(readBinlog(registry, { ...request, position: 104, limit: 1 })).rejects.toThrow('共享日志位置');
    expect(await readBinlog(registry, request)).toEqual({ events: [], nextPosition: null });
  });
});
