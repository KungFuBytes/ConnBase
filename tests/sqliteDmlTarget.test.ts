import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SqlAdapter, SqlCatalogSearch } from '../sdk/adapter';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { previewDml } from '../plugins/workbenches/data/src/main/ipc/dmlPreview';
import { sqliteDmlTarget, verifySqliteDmlTable } from '../plugins/workbenches/data/src/main/ipc/sqliteDmlTarget';
import { attachTestDriver } from './fixtures/connector';

const signal = new AbortController().signal;
const label = '库存 核对.2026.db';
const adapter = (search?: SqlCatalogSearch, read = vi.fn()) =>
  ({ capabilities: { 'sql.catalog-search': search, 'sql.bound-query': read } }) as unknown as SqlAdapter;

describe('SQLite 预览的库表范围', () => {
  it('审批前只读取唯一展示名，拒绝其他库、路径和可伪造历史的名称', async () => {
    const search = vi.fn<SqlCatalogSearch>(async () => ({ kind: 'names', names: [label] }));
    const db = adapter(search);
    for (const name of ['main', label]) expect(await sqliteDmlTarget(db, name, signal)).toBe(label);
    expect(search.mock.calls).toEqual([[{ action: 'databases' }, signal], [{ action: 'databases' }, signal]]);
    for (const requested of ['memory', ':memory:', 'MAIN', label.toUpperCase(), '../' + label]) {
      await expect(sqliteDmlTarget(db, requested, signal)).rejects.toThrow(/SQLite/);
    }
    for (const names of [[], [label, label], [''], ['..'], ['C:\\secret\\x.db'], ['/secret/db'],
      ['secret\r\nDELETE FROM x'], ['secret;DELETE'], ['secret\u202edb'], ['secret\u2028db']]) {
      search.mockResolvedValueOnce({ kind: 'names', names });
      await expect(sqliteDmlTarget(db, 'main', signal)).rejects.toThrow('无法核实当前 SQLite 主库，请重新选择数据库。');
    }
  });

  it('拒绝不可信的目录返回、取消和驱动错误，不回显路径', async () => {
    const bad = adapter(async () => { throw Error('/secret/path.db'); });
    for (const db of [adapter(), bad]) {
      await expect(sqliteDmlTarget(db, 'main', signal)).rejects.toThrow(/SQLite/);
      await expect(verifySqliteDmlTable(db, label, 'drafts', signal)).rejects.toThrow(/SQLite/);
    }
    const search = vi.fn<SqlCatalogSearch>();
    const read = vi.fn();
    const db = adapter(search, read);
    await expect(sqliteDmlTarget(db, 'main', AbortSignal.abort())).rejects.toThrow(/取消/);
    await expect(verifySqliteDmlTable(db, label, 'drafts', AbortSignal.abort())).rejects.toThrow(/取消/);
    expect(search).not.toHaveBeenCalled();
    const item = { database: label, name: 'drafts', type: 'table' as const };
    for (const extra of [{ database: 'other' }, { name: 'DRAFTS' }, { schema: 'temp' }, { type: 'view' as const }]) {
      search.mockResolvedValueOnce({ kind: 'objects', items: [{ ...item, ...extra }], hasMore: false });
      await expect(verifySqliteDmlTable(db, label, item.name, signal)).rejects.toThrow(/SQLite/);
    }
    expect(search).toHaveBeenCalledTimes(4);
    expect(read).not.toHaveBeenCalled();
    search.mockResolvedValue({ kind: 'objects', items: [item], hasMore: false });
    read.mockResolvedValue({ hasError: false, results: [{ rowCount: 0, rows: [] }] });
    await expect(verifySqliteDmlTable(db, label, item.name, signal)).rejects.toThrow(/基表/);
    expect(read).toHaveBeenCalledOnce();
  });
});

const signed = describe.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR);
signed('签名 SQLite 只读影响预览', () => {
  it.each([label, 'memory'])('核实 %s 与 main，保留两端原值和当前事务', async database => {
    const registry = new ConnectionRegistry();
    const connectionId = randomUUID();
    const folder = database === 'memory' ? undefined : await mkdtemp(join(tmpdir(), 'cb-dml-'));
    const filePath = folder ? join(folder, database) : ':memory:';
    try {
      const status = await registry.connect({
        ...attachTestDriver(registry, 'sqlite'), connectorSource: 'local', id: connectionId, type: 'sqlite',
        env: 'local', name: 'preview', filePath, productionDatabases: folder ? [database] : undefined,
        host: '', port: 0, createdAt: '', updatedAt: '',
        ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
        ssl: { enabled: false, rejectUnauthorized: true },
      });
      expect(status.status, status.error).toBe('connected');
      const db = registry.getSqlAdapter(connectionId);
      const query = async (sql: string) => {
        const response = await db.executeQuery(sql, database);
        expect(response.hasError, response.results[0]?.error).toBe(false);
        return response.results.at(-1)!.rows;
      };
      await query("CREATE TABLE main.drafts(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO main.drafts VALUES(1,'before')");
      await query('CREATE VIEW main.listed AS SELECT * FROM main.drafts');
      const original = folder && await readFile(filePath);
      const main = () => query('SELECT * FROM main.drafts');
      const guard = { check() {}, approve: vi.fn(async (_target: string, _kind: string) => true), audit: vi.fn() };
      const preview = (sql: string, requested = database) => previewDml(registry, {
        connectionId, database: requested, requestId: randomUUID(), sql, params: [],
      }, guard, signal);
      const update = "UPDATE drafts SET note='proposed' WHERE id=1";
      const remove = 'DELETE FROM main.drafts WHERE id=1';
      const insert = "INSERT INTO main.drafts(id,note) VALUES(2,'proposed'),(3,NULL)";
      await expect(sqliteDmlTarget(db, 'wrong', signal)).rejects.toThrow(/SQLite/);
      await expect(verifySqliteDmlTable(db, database, 'listed', signal)).rejects.toThrow(/基表/);
      await expect(verifySqliteDmlTable(db, database, 'DRAFTS', signal)).rejects.toThrow(/基表/);
      await expect(verifySqliteDmlTable(db, database, 'missing', signal)).rejects.toThrow(/基表/);
      if (folder) {
        // Even the main alias must be checked against the protected file name before object lookup.
        guard.approve.mockResolvedValueOnce(false);
        await expect(preview('DELETE FROM missing', 'main')).rejects.toThrow(/取消/);
        expect(guard.approve).toHaveBeenCalledWith(expect.stringContaining(database), 'DELETE');
      }
      for (const requested of [database, 'main']) {
        expect(await sqliteDmlTarget(db, requested, signal)).toBe(database);
        await verifySqliteDmlTable(db, database, 'drafts', signal);
        expect(await preview(update, requested)).toMatchObject({ kind: 'UPDATE', production: !!folder,
          matched: 1, rows: [['1','before']] });
        expect(await preview(remove, requested)).toMatchObject({ kind: 'DELETE', matched: 1, rows: [['1','before']] });
        const result = await preview(insert, requested);
        expect(result).toMatchObject({ kind: 'INSERT', proposedRows: 2, target: database+' / main.drafts', rows: [
          [{ type: 'number', value: '2', truncated: false }, { type: 'text', value: 'proposed', truncated: false }],
          [{ type: 'number', value: '3', truncated: false }, { type: 'null', value: null, truncated: false }],
        ] });
        expect(result).not.toHaveProperty('matched');
      }
      expect(guard.approve).toHaveBeenCalledTimes(folder ? 7 : 0);
      await expect(preview(update, 'wrong')).rejects.toThrow();
      await expect(preview(update, '/secret/file.db')).rejects.toThrow();
      await expect(preview('DELETE FROM listed')).rejects.toThrow();
      await expect(preview('DELETE FROM temp.drafts')).rejects.toThrow();
      await expect(preview('DELETE FROM memory.drafts')).rejects.toThrow();
      expect(JSON.stringify(guard.audit.mock.calls)).not.toMatch(/proposed|before|cb-dml-|secret/);
      expect(await main()).toEqual([{ id: 1, note: 'before' }]);
      if (folder) {
        expect(await readFile(filePath)).toEqual(original);
        return;
      }

      await query("BEGIN; UPDATE main.drafts SET note='pending' WHERE id=1");
      expect(await preview(update)).toMatchObject({ rows: [['1','pending']] });
      await query('ROLLBACK');
      expect(await main()).toEqual([{ id: 1, note: 'before' }]);
      await query("CREATE TEMP TABLE DRAFTS(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO temp.DRAFTS VALUES(1,'temporary')");
      for (const sql of [update, remove, insert]) await expect(preview(sql)).rejects.toThrow(/临时/);
      expect(await query('SELECT * FROM temp.DRAFTS')).toEqual([{ id: 1, note: 'temporary' }]);
      await query('DROP TABLE temp.DRAFTS; CREATE TEMP VIEW Drafts AS SELECT * FROM main.drafts');
      for (const sql of [update, remove, insert]) await expect(preview(sql)).rejects.toThrow(/临时/);
      expect(await main()).toEqual([{ id: 1, note: 'before' }]);
    } finally {
      await registry.disconnectAll();
      if (folder) {
        await unlink(filePath).catch(error => { if (error.code !== 'ENOENT') throw error; });
        await rmdir(folder);
      }
    }
  }, 30000);
});
