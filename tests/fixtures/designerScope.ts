import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { DesignerPreviews } from '../../plugins/workbenches/data/src/main/ipc/tableDdl';
import type { DDLChangeRequest } from '../../src/shared/types/database';

// Called only by the signed connector fixtures for the loopback cluster and a temporary SQLite file.
export async function checkDesignerScope(registry: ConnectionRegistry, connectionId: string, database: string) {
  const { config } = registry.getSession(connectionId);
  if (config.env !== 'local' || !config.connectorId || config.readOnly ||
      (config.type !== 'sqlite' && (config.type !== 'postgresql' || config.host !== '127.0.0.1' ||
      config.database !== database || registry.getSession(connectionId).tunnel))) {
    throw Error('Designer scope checks require isolated writable test connections.');
  }
  const prefix = 'cb_ddl_' + randomUUID().replaceAll('-', '');
  const sqlite = config.type === 'sqlite';
  // sql.js exports reopen a file-backed database. Keep temp and main live on a separate in-memory connection.
  const id = sqlite ? prefix : connectionId;
  if (sqlite) {
    const state = await registry.connect({ ...config, id, filePath: ':memory:', database });
    expect(state.status).toBe('connected');
  }
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;
  const table = prefix + '_t', other = prefix + '_other', schema = prefix + '_s';
  const byId = prefix + '_by_id', otherIndex = prefix + '_other_ix', pk = prefix + '_key';
  const target = sqlite ? 'main.' + table : schema + '.' + table;
  const base: DDLChangeRequest = {
    connectionId: id, database, table, ...(sqlite ? {} : { schema }), columns: [],
  };
  const drop = (name: string): DDLChangeRequest => ({
    ...base, indexes: [{ name, columns: ['id'], unique: false, status: 'deleted' }],
  });
  const previews = new DesignerPreviews(registry, async (reviewId, review) => {
    expect(reviewId).toBe(id);
    expect(review.database).toBe(database);
    expect(review.table).toBe(sqlite ? table : target);
    return true;
  });
  const guard = () => { expect(registry.getSession(id).config.readOnly).not.toBe(true); };
  const preview = (draft: DDLChangeRequest) => previews.preview(owner, 1, draft, guard);
  const apply = (token: string) => previews.apply(owner, 1, token, guard);
  try {
    const db = registry.getSqlAdapter(id);
    const sql = async (text: string) => {
      const result = await db.executeQuery(text, database);
      expect(result.hasError, result.results.find(r => r.error)?.error).toBe(false);
      return result.results.at(-1)!.rows;
    };
    if (sqlite) {
      await sql('CREATE TABLE ' + target + '(id TEXT PRIMARY KEY); INSERT INTO ' + target + " VALUES ('main')");
      await sql('CREATE TABLE main.' + other + '(id INTEGER); CREATE INDEX main.' + otherIndex + ' ON ' + other + '(id)');
      const primary = (await sql('PRAGMA main.index_list(' + table + ')')).find(r => r.origin === 'pk');
      expect(primary?.name).toBeTruthy();
      for (const name of [otherIndex, String(primary!.name)]) {
        expect((await db.applyDDL(drop(name))).success).toBe(false);
      }
      expect(await sql('SELECT name FROM main.sqlite_schema WHERE type=\'index\' ORDER BY name'))
        .toEqual([{ name: otherIndex }, { name: primary!.name }]);

      const add: DDLChangeRequest = { ...base,
        columns: [{ name: 'x', type: 'TEXT', primaryKey: false, nullable: true, defaultValue: null, status: 'added' }] };
      const expected = ['ALTER TABLE main."' + table + '" ADD COLUMN "x" TEXT'];
      expect(db.previewDDL(add)).toEqual(expected);
      await sql('CREATE TEMP TABLE ' + table + "(id TEXT PRIMARY KEY); INSERT INTO temp." + table + " VALUES ('temp')");
      expect((await db.applyDDL(add)).success).toBe(false);
      for (const scope of ['main','temp']) {
        expect((await sql('PRAGMA ' + scope + '.table_info(' + table + ')')).map(c => c.name)).toEqual(['id']);
        expect(await sql('SELECT * FROM ' + scope + '.' + table)).toEqual([{ id: scope }]);
      }
      await sql('DROP TABLE temp.' + table);
      const plan = await preview(add);
      expect(plan.statements).toEqual(expected);
      expect(await apply(plan.token)).toMatchObject({ success: true, statements: expected });
      await expect(apply(plan.token)).rejects.toThrow();
      expect((await sql('PRAGMA main.table_info(' + table + ')')).map(c => c.name)).toEqual(['id','x']);
      expect(await sql('SELECT * FROM ' + target)).toEqual([{ id: 'main', x: null }]);
      return;
    }

    const secondary = schema + '.' + other, shadow = 'public.' + table;
    await sql('CREATE SCHEMA ' + schema);
    try {
      await sql('CREATE TABLE ' + target + '(id INTEGER CONSTRAINT ' + pk + ' PRIMARY KEY); INSERT INTO ' + target + ' VALUES (11)');
      await sql('CREATE TABLE ' + secondary + '(id INTEGER); CREATE INDEX ' + otherIndex + ' ON ' + secondary + '(id)');
      await sql('CREATE INDEX ' + byId + ' ON ' + target + '(id)');
      await sql('CREATE TABLE ' + shadow + '(id INTEGER); INSERT INTO ' + shadow + ' VALUES (22)');
      await sql('CREATE INDEX ' + byId + ' ON ' + shadow + '(id)');
      const indexes = async () => (await sql('SELECT schemaname,tablename,indexname FROM pg_catalog.pg_indexes ' +
        "WHERE tablename IN ('" + table + "','" + other + "')")).map(r => [r.schemaname, r.tablename, r.indexname].join('.')).sort();
      const retained = [shadow + '.' + byId, secondary + '.' + otherIndex, target + '.' + pk].sort();
      const before = [...retained, target + '.' + byId].sort();
      expect(await indexes()).toEqual(before);
      for (const name of [otherIndex, pk]) {
        expect((await db.applyDDL(drop(name))).success).toBe(false);
        expect(await indexes()).toEqual(before);
      }
      const stale = await preview(drop(byId));
      await sql('ALTER TABLE ' + target + ' ADD COLUMN changed TEXT');
      await expect(apply(stale.token)).rejects.toThrow();
      expect(await indexes()).toEqual(before);

      const plan = await preview(drop(byId));
      expect(plan.statements).toEqual(['DROP INDEX "' + schema + '"."' + byId + '"']);
      expect(await apply(plan.token)).toMatchObject({ success: true, statements: plan.statements });
      await expect(apply(plan.token)).rejects.toThrow();
      expect(await indexes()).toEqual(retained);
      expect(await sql('SELECT * FROM ' + target)).toEqual([{ id: 11, changed: null }]);
      expect(await sql('SELECT * FROM ' + shadow)).toEqual([{ id: 22 }]);
    } finally {
      await sql('DROP TABLE IF EXISTS ' + shadow + ', ' + secondary + ', ' + target);
      await sql('DROP SCHEMA ' + schema);
    }
  } finally {
    (owner as unknown as EventEmitter).emit('destroyed');
    if (sqlite) await registry.disconnect(id);
  }
}
