import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionConfig } from '../src/shared/types/connection';
import type { SqlAdapter } from '../sdk/adapter';
import { SqliteAdapter } from '../plugins/connectors/sqlite/adapter';
import { createDemoSqliteFile } from './fixtures/demoSqlite';

const tmpDirs: string[] = [];

function makeTmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusdb-sqlite-'));
  tmpDirs.push(dir);
  return path.join(dir, 'demo.sqlite');
}

function makeConfig(filePath: string, readOnly = false): ConnectionConfig {
  const now = new Date().toISOString();
  return {
    id: 'sqlite-test',
    name: 'Test SQLite',
    type: 'sqlite',
    env: 'local',
    host: 'localhost',
    port: 0,
    filePath,
    readOnly,
    ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
    ssl: { enabled: false, rejectUnauthorized: true },
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SqliteAdapter end-to-end', () => {
  it('introspects demo schema, queries, mutates transactionally, applies DDL, and persists to disk', async () => {
    const dbPath = makeTmpDbPath();
    await createDemoSqliteFile(dbPath);

    const adapter: SqlAdapter = new SqliteAdapter(makeConfig(dbPath));
    await adapter.connect();

    const ping = await adapter.ping();
    expect(ping.version).toMatch(/^SQLite 3\./);

    const tree = await adapter.getSchemaTree();
    expect(tree.databases).toHaveLength(1);
    const tableNames = tree.databases[0].tables?.map((t) => t.name) ?? [];
    const viewNames = tree.databases[0].views?.map((v) => v.name) ?? [];
    expect(tableNames).toEqual(
      expect.arrayContaining(['customers', 'orders', 'order_items', 'products', 'system_metrics'])
    );
    expect(viewNames).toContain('v_order_summary');

    // Structure introspection
    const orderStruct = await adapter.getTableStructure('demo.sqlite', 'orders');
    expect(orderStruct.columns.find((c) => c.name === 'id')?.primaryKey).toBe(true);
    expect(orderStruct.foreignKeys).toHaveLength(1);
    expect(orderStruct.foreignKeys[0].referencedTable).toBe('customers');
    expect(orderStruct.ddl).toContain('CREATE TABLE');

    // Paginated + filtered + sorted query
    const pageData = await adapter.getTableData({
      connectionId: 'sqlite-test',
      database: 'demo.sqlite',
      table: 'orders',
      page: 1,
      pageSize: 3,
      whereClause: "status = 'completed'",
      sortColumn: 'total_amount',
      sortDirection: 'DESC',
    });
    expect(pageData.totalRows).toBe(4);
    expect(pageData.rows).toHaveLength(3);
    expect(Number(pageData.rows[0].total_amount)).toBeGreaterThanOrEqual(
      Number(pageData.rows[1].total_amount)
    );

    // Transactional mutations (insert + update + delete)
    const mutRes = await adapter.applyMutations({
      connectionId: 'sqlite-test',
      database: 'demo.sqlite',
      table: 'customers',
      mutations: [
        {
          type: 'insert',
          values: {
            full_name: '测试客户',
            email: 'qa.test@example.com',
            tier: 'pro',
            city: '武汉',
            total_spent: 500,
            is_active: 1,
          },
        },
        {
          type: 'update',
          primaryKeys: { id: 1 },
          originalValues: { city: '上海' },
          changes: { city: '苏州' },
        },
      ],
    });
    expect(mutRes.success).toBe(true);

    // Apply DDL: create table + index
    const ddlRes = await adapter.applyDDL({
      connectionId: 'sqlite-test',
      database: 'demo.sqlite',
      table: 'feature_flags',
      isNewTable: true,
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, defaultValue: null, primaryKey: true, autoIncrement: true, status: 'added' },
        { name: 'flag_key', type: 'TEXT', nullable: false, defaultValue: null, primaryKey: false, status: 'added' },
        { name: 'enabled', type: 'INTEGER', nullable: false, defaultValue: '0', primaryKey: false, status: 'added' },
      ],
      indexes: [{ name: 'idx_flag_key', columns: ['flag_key'], unique: true, status: 'added' }],
    });
    expect(ddlRes.success).toBe(true);

    await adapter.disconnect();

    // Reopen file from disk to verify persistence
    const reopened = new SqliteAdapter(makeConfig(dbPath));
    await reopened.connect();
    const check = await reopened.executeQuery(
      "SELECT full_name, city FROM customers WHERE id = 1; SELECT * FROM customers WHERE email = 'qa.test@example.com';"
    );
    expect(check.hasError).toBe(false);
    expect(check.results[0].rows[0].city).toBe('苏州');
    expect(check.results[1].rows[0].full_name).toBe('测试客户');

    const tree2 = await reopened.getSchemaTree();
    expect(tree2.databases[0].tables?.map((t) => t.name)).toContain('feature_flags');
    await reopened.disconnect();
  });

  it('enforces read-only mode on write queries and mutations', async () => {
    const dbPath = makeTmpDbPath();
    await createDemoSqliteFile(dbPath);
    const roAdapter: SqlAdapter = new SqliteAdapter(makeConfig(dbPath, true));
    await roAdapter.connect();

    const qRes = await roAdapter.executeQuery('DELETE FROM customers WHERE id = 1');
    expect(qRes.hasError).toBe(true);
    expect(qRes.results[0].error).toContain('read-only');

    const mRes = await roAdapter.applyMutations({
      connectionId: 'sqlite-test',
      database: 'demo.sqlite',
      table: 'customers',
      mutations: [{ type: 'delete', primaryKeys: { id: 1 }, originalValues: {} }],
    });
    expect(mRes.success).toBe(false);
    await roAdapter.disconnect();
  });
});
