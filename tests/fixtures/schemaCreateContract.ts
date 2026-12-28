import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { SchemaDeployments } from '../../src/main/ipc/schemaDeployment';
import type { DeploymentPlan, SchemaDeploymentRequest, SchemaPair } from '../../src/shared/types/schemaDeployment';

export async function checkSchemaCreate(registry: ConnectionRegistry, connectionId: string, database: string) {
  const { config, tunnel } = registry.getSession(connectionId);
  const pg = config.type === 'postgresql', sqlite = config.type === 'sqlite';
  if (config.env !== 'local' || config.readOnly || !config.connectorId || tunnel ||
      (!sqlite && ((!pg && config.type !== 'mysql') || config.host !== '127.0.0.1' || config.database !== database))) {
    throw Error('Table creation checks require a writable isolated connection.');
  }
  const db = registry.getSqlAdapter(connectionId);
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;
  const host = new SchemaDeployments(registry, async () => false);
  const run = (request: SchemaDeploymentRequest) => host.run(owner, request, 1, () => {});
  const prefix = 'cb_make_' + randomUUID().replaceAll('-', '').slice(0, 16);
  const scope = { connectionId, database, ...(pg && { schema: 'public' }) };
  const pairs: SchemaPair[] = ['one','two'].map(key => ({
    mode: 'create',
    source: { ...scope, table: prefix + '_src_' + key },
    target: { ...scope, table: prefix + '_dst_' + key },
  }));
  const bad = { ...scope, table: prefix + '_unsupported' };
  const name = (table: string) => (pg ? 'public.' : sqlite ? 'main.' : '') + table;
  const [src1, src2] = pairs.map(p => name(p.source.table));
  const [dst1, dst2] = pairs.map(p => name(p.target.table));
  async function query(sql: string) {
    const result = await db.executeQuery(sql, database);
    expect(result.hasError, result.results[0]?.error).toBe(false);
    return result.results[0].rows;
  }
  // Verify absence independently of the driver's own missing-table proof.
  const targets = () => query((pg
    ? "SELECT relname AS obj FROM pg_catalog.pg_class WHERE relnamespace='public'::regnamespace AND relname"
    : sqlite ? 'SELECT name AS obj FROM main.sqlite_schema WHERE name'
      : 'SELECT TABLE_NAME AS obj FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME') +
    " IN ('" + pairs.map(p => p.target.table).join("','") + "') ORDER BY obj");
  const preview = async () => {
    const response = await run({ action: 'preview', requestId: randomUUID(), pairs });
    if (response.kind !== 'preview') throw Error(JSON.stringify(response));
    const { plan } = response;
    expect(plan.tables).toHaveLength(2);
    for (const [i, table] of plan.tables.entries()) {
      expect(table).toMatchObject({ mode: 'create', sourceTable: pairs[i].source.table,
        targetTable: pairs[i].target.table, blocked: [] });
      expect(table.steps).toHaveLength(1);
      expect(table.steps[0]).toMatchObject({ kind: 'table', dependsOn: [] });
      expect(table.steps[0].sql).toMatch(/^CREATE TABLE /i);
      expect(table.steps[0].sql).not.toMatch(/IF NOT EXISTS|SELECT|source-only|;/i);
    }
    expect(await targets()).toEqual([]);
    return plan;
  };
  const apply = (plan: DeploymentPlan) => run({ action: 'apply', requestId: randomUUID(), token: plan.token,
    selected: plan.tables.map(t => t.steps[0].id), confirmTables: pairs.map(p => p.target.table) });
  try {
    await query('CREATE TABLE ' + src1 + ' (id INTEGER PRIMARY KEY, label TEXT)');
    await query("INSERT INTO " + src1 + " VALUES (71,'source-only')");
    await query('CREATE TABLE ' + src2 +
      ' (tenant INTEGER NOT NULL, seq INTEGER NOT NULL, note TEXT, PRIMARY KEY(seq,tenant))');
    await query('CREATE TABLE ' + name(bad.table) + ' (id INTEGER PRIMARY KEY, flag INTEGER DEFAULT 9)');
    const invalid = await run({ action: 'preview', requestId: randomUUID(),
      pairs: [pairs[0], { ...pairs[1], source: bad }] });
    expect(invalid.kind).toBe('error');
    expect(await targets()).toEqual([]);

    if (pg) {
      // PostgreSQL might otherwise rename an implicit primary-key index and fail
      // only after an earlier table in the batch was created.
      const index=pairs[1].target.table+'_pkey';
      await query('CREATE INDEX '+index+' ON '+name(bad.table)+' (flag)');
      expect((await run({action:'preview',requestId:randomUUID(),pairs})).kind).toBe('error');
      expect(await targets()).toEqual([]);
      await query('DROP INDEX public.'+index);
    }

    // The last pair is now occupied. The first must not be created even on MySQL.
    const stale = await preview();
    await query('CREATE TABLE ' + dst2 + ' (marker INTEGER)');
    await query('INSERT INTO ' + dst2 + ' VALUES (93)');
    expect((await apply(stale)).kind).toBe('error');
    expect(await targets()).toEqual([{ obj: pairs[1].target.table }]);
    expect(await query('SELECT * FROM ' + dst2)).toEqual([{ marker: 93 }]);
    await query('DROP TABLE ' + dst2);
    expect((await apply(stale)).kind).toBe('error');
    expect(await targets()).toEqual([]);

    const approved = await preview();
    const result = await apply(approved);
    if (result.kind !== 'report') throw Error(JSON.stringify(result));
    expect(result.report.steps).toMatchObject(pairs.map(p => ({
      targetTable: p.target.table, kind: 'table', status: 'applied',
    })));
    expect(await query('SELECT * FROM ' + src1)).toEqual([{ id: 71, label: 'source-only' }]);
    for (const { source, target } of pairs) {
      expect(await query('SELECT * FROM ' + name(target.table))).toEqual([]);
      const original = await db.getTableStructure(database, source.table, source.schema);
      const created = await db.getTableStructure(database, target.table, target.schema);
      expect(created.columns).toEqual(original.columns);
      if (target.table === pairs[1].target.table) {
        expect(created.indexes.find(index => index.primary)?.columns).toEqual(['seq','tenant']);
      }
    }

    // Restore the exact missing-name precondition so object collisions cannot mask a replay.
    await query('DROP TABLE ' + dst1);
    await query('DROP TABLE ' + dst2);
    expect((await apply(approved)).kind).toBe('error');
    expect(await targets()).toEqual([]);
  } finally {
    owner.emit('destroyed');
    for (const table of [dst1, dst2, src1, src2, name(bad.table)]) {
      await query('DROP TABLE IF EXISTS ' + table);
    }
  }
}
