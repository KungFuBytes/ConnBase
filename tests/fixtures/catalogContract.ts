import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { CatalogSearch } from '../../plugins/workbenches/data/src/main/ipc/catalogSearch';
import type { CatalogRequest, CatalogResult, SqlCatalogItem } from '../../src/shared/types/catalog';
import type { ConnectionConfig } from '../../src/shared/types/connection';
import { quoteIdent } from '../../src/shared/utils/sqlUtils';

type Action<T = CatalogRequest> = T extends CatalogRequest ? Omit<T, 'connectionId' | 'requestId'> : never;
type Search = Extract<Action, { action: 'search' }>;

// MySQL supplies the disposable cb_read credentials, not those of the active writer.
export async function checkCatalog(registry: ConnectionRegistry, connectionId: string, database: string, config: ConnectionConfig) {
  const writer = registry.getSession(connectionId);
  const engine = writer.config.type;
  if ((engine !== 'postgresql' && engine !== 'mysql' && engine !== 'sqlite') ||
      writer.config.env !== 'local' || writer.tunnel || writer.config.readOnly ||
      config.type !== engine || config.connectorId !== writer.config.connectorId || !config.connectorId ||
      config.ssh.enabled || (engine !== 'sqlite' && (writer.config.host !== '127.0.0.1' ||
        writer.config.database !== database || config.host !== writer.config.host || config.port !== writer.config.port))) {
    throw Error('Catalog checks require signed isolated test connections.');
  }
  const db = registry.getSqlAdapter(connectionId);
  const sql = async (text: string) => {
    const response = await db.executeQuery(text, database);
    expect(response.hasError).toBe(false);
    return response.results.at(-1)!.rows;
  };
  const prefix = 'cbcat' + randomUUID().replaceAll('-', '').slice(0, 12);
  const pg = engine === 'postgresql';
  const schema = prefix + 'a', second = prefix + 'b';
  const scope = pg ? { database, schema } : { database };
  const quote = (s: string) => quoteIdent(s, engine);
  const path = (name: string, ns = schema) => (pg ? quote(ns) + '.' : '') + quote(name);
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;
  const service = new CatalogSearch(registry);
  const run = (action: Action, id = connectionId, requestId = randomUUID()) =>
    service.run(owner, { ...action, connectionId: id, requestId }, 1, () => {});
  const search = (query: string, extra: Partial<Search> = {}): Search => ({
    action: 'search', ...scope, query, field: 'name', type: 'any', offset: 0, limit: 20, ...extra,
  });
  const resolve = (item: SqlCatalogItem) => ({ action: 'resolve' as const, ...item });
  const objects = async (action: Action, id = connectionId) => {
    const result = await run(action, id);
    if (result.kind !== 'objects') throw Error('Expected catalog objects, received ' + result.kind);
    return result;
  };
  const denied = async (pending: Promise<CatalogResult>) => {
    const result = await pending;
    expect(result.kind).toBe('error');
    if (result.kind === 'error') expect(result.message).toBeTruthy();
  };
  const empty = { kind: 'objects', items: [], hasMore: false };
  const name = prefix + '价格%_a';
  const decoy = prefix + '价格%xa';
  const original = prefix + '价格x_a';
  const renamed = prefix + 'renamed';
  const view = prefix + '视图';
  const names = ['单价%_One', '单价%_Two', '单价%Z', '单价Z_'];
  const definition = '(' + names.map(n => quote(n) + ' INTEGER').join(',') + ')';
  const table: SqlCatalogItem = { ...scope, name, type: 'table' };
  const projected: SqlCatalogItem = { ...scope, name: view, type: 'view' };
  const cleanup: (() => Promise<unknown>)[] = [];
  const connect = async (options: ConnectionConfig) => {
    expect((await registry.connect(options)).status).toBe('connected');
    cleanup.push(() => registry.disconnect(options.id));
    return options.id;
  };
  try {
    if (pg) {
      for (const ns of [schema, second]) {
        await sql('CREATE SCHEMA ' + quote(ns));
        cleanup.push(() => sql('DROP SCHEMA ' + quote(ns)));
      }
      await sql('CREATE TABLE ' + path(name, second) + definition);
      cleanup.push(() => sql('DROP TABLE ' + path(name, second)));
    }
    let movable = original;
    for (const item of [name, decoy, original]) {
      await sql('CREATE TABLE ' + path(item) + definition);
      cleanup.push(() => sql('DROP TABLE ' + path(item === original ? movable : item)));
    }
    await sql('CREATE VIEW ' + path(view) + ' AS SELECT ' + quote(names[0]) + ' AS ' + quote('展示列') + ' FROM ' + path(name));
    cleanup.push(() => sql('DROP VIEW ' + path(view)));

    // Include a chain and a same-named table in a different PostgreSQL schema.
    const downstream = { ...projected, name: prefix+'downstream' };
    await sql('CREATE VIEW '+path(downstream.name)+' AS SELECT * FROM '+path(view));
    try {
      const inspect = (item:SqlCatalogItem,includeSource=item.type==='view') => run({action:'references',includeSource,...item});
      const references = await inspect(projected);
      expect(references).toMatchObject({kind:'references',object:projected,incoming:[downstream],outgoing:[table],partial:false});
      if(references.kind==='references')expect(references.source).toContain(name);
      expect(await inspect(projected,false)).toEqual({kind:'references',object:projected,incoming:[downstream],outgoing:[table],partial:false});
      expect(await inspect(table)).toEqual({kind:'references',object:table,incoming:[projected],outgoing:[],partial:false});
      expect(await inspect(downstream)).toMatchObject({kind:'references',incoming:[],outgoing:[projected]});
      if(pg)expect(await inspect({...table,schema:second})).toMatchObject({kind:'references',incoming:[],outgoing:[]});
      await denied(run({action:'references',...projected,type:'table',includeSource:false}));
    } finally {await sql('DROP VIEW '+path(downstream.name))}

    expect(await run({ action: 'databases' })).toMatchObject({ kind: 'names', names: expect.arrayContaining([database]) });
    expect(await objects(search(prefix + 'absent'))).toEqual(empty);
    // Both wildcards have near matches. A LIKE search without escaping either one leaks extra objects.
    expect((await objects(search('价格%_'))).items).toEqual([table]);
    expect((await objects(search('单价%_', { field: 'column', type: 'table' }))).items)
      .toEqual(expect.arrayContaining(names.slice(0, 2).map(column => ({ ...table, column }))));
    const columns = await objects(search('单价%_', { field: 'column' }));
    expect(columns.items).toHaveLength(6);
    expect(columns.items.every(i => i.type === 'table' && names.slice(0, 2).includes(i.column!))).toBe(true);
    expect((await objects(search('展示', { field: 'column', type: 'view' }))).items)
      .toEqual([{ ...projected, column: '展示列' }]);
    expect((await objects(search(prefix, { type: 'view' }))).items).toEqual([projected]);
    expect((await objects(resolve(projected))).items).toEqual([projected]);
    const full = await objects(search(prefix));
    expect(full.items).toHaveLength(4);
    const first = await objects(search(prefix, { limit: 2 }));
    const last = await objects(search(prefix, { offset: 2, limit: 2 }));
    expect(first.hasMore).toBe(true);
    expect(last.hasMore).toBe(false);
    expect([...first.items, ...last.items]).toEqual(full.items);

    const requestId = randomUUID();
    const pending = run(search(prefix), connectionId, requestId);
    const cancel = run({ action: 'cancel' }, connectionId, requestId);
    expect((await cancel).kind).toBe('canceled');
    expect((await pending).kind).toBe('canceled');
    expect((await objects(resolve(table))).items).toEqual([table]);

    if (pg) {
      const twin = { ...table, schema: second };
      expect(await run({ action: 'schemas', database })).toMatchObject({
        kind: 'names', names: expect.arrayContaining([schema, second]),
      });
      const across = search('价格%_', { type: 'table' });
      delete across.schema;
      const twins = await objects(across);
      expect(twins.items).toHaveLength(2);
      expect(twins.items).toEqual(expect.arrayContaining([table, twin]));
      expect((await objects(resolve(twin))).items).toEqual([twin]);
      await denied(run(resolve({ database, name, type: 'table' })));

      const role = prefix + 'reader', password = randomUUID();
      const grant = 'SELECT (' + quote(names[0]) + ') ON ' + path(name);
      await sql('CREATE ROLE ' + quote(role) + " LOGIN PASSWORD '" + password + "'");
      cleanup.push(async () => {
        await sql('REVOKE ' + grant + ' FROM ' + quote(role));
        await sql('REVOKE SELECT ON ' + path(name, second) + ' FROM ' + quote(role));
        await sql('REVOKE USAGE ON SCHEMA ' + quote(schema) + ' FROM ' + quote(role));
        await sql('DROP ROLE ' + quote(role));
      });
      // The second table has SELECT but its namespace lacks USAGE. The first namespace also
      // contains a table and a view for which this role has no SELECT permission.
      await sql('GRANT USAGE ON SCHEMA ' + quote(schema) + ' TO ' + quote(role));
      await sql('GRANT ' + grant + ' TO ' + quote(role));
      await sql('GRANT SELECT ON ' + path(name, second) + ' TO ' + quote(role));
      const limited = await connect({ ...config, id: role, username: role, password, readOnly: true });
      const schemas = await run({ action: 'schemas', database }, limited);
      if (schemas.kind !== 'names') throw Error('Expected visible schemas');
      expect(schemas.names).toContain(schema);
      expect(schemas.names).not.toContain(second);
      await denied(run({action:'references',...projected,includeSource:true},limited));
      const visibleLinks=await run({action:'references',...table,includeSource:false},limited);
      expect(visibleLinks).toMatchObject({kind:'references',incoming:[],outgoing:[]});
      expect(JSON.stringify(visibleLinks)).not.toContain(view);
      expect((await objects({ ...across, type: 'any', query: prefix }, limited)).items).toEqual([table]);
      expect((await objects(search('单价', { field: 'column' }), limited)).items)
        .toEqual([{ ...table, column: names[0] }]);
      expect(await objects(search(prefix + 'absent'), limited)).toEqual(empty);
      await denied(run(search(prefix, { schema: second }), limited));
      await denied(run(resolve({ ...table, name: decoy }), limited));
      await denied(run(resolve(twin), limited));
    } else if (engine === 'mysql') {
      const mixed = prefix + 'MiXeD';
      await sql('CREATE TABLE ' + path(mixed) + ' (id INT)');
      cleanup.push(() => sql('DROP TABLE ' + path(mixed)));
      const [{ cb_mode: mode }] = await sql('SELECT @@lower_case_table_names AS cb_mode');
      const actual = Number(mode) === 1 ? mixed.toLowerCase() : mixed;
      const found = { ...table, name: actual };
      expect((await objects(search(mixed.toUpperCase()))).items).toEqual([found]);
      expect((await objects(resolve(found))).items).toEqual([found]);
      await denied(run(resolve({ ...found, name: actual.toUpperCase() })));

      expect(config.username).toBe('cb_read');
      await sql('SHOW TABLES FROM shopmirror');
      const limited = await connect({ ...config, id: prefix + 'reader', database: undefined });
      const available = await run({ action: 'databases' }, limited);
      if (available.kind !== 'names') throw Error('Expected limited database list');
      expect(available.names).toContain(database);
      expect(available.names).not.toContain('shopmirror');
      expect((await objects(resolve(table), limited)).items).toEqual([table]);
      expect(await objects(search(prefix + 'absent'), limited)).toEqual(empty);
      await denied(run(search(prefix, { database: 'shopmirror' }), limited));
      const hiddenSource=await run({action:'references',...projected,includeSource:true},limited);
      expect(hiddenSource).not.toHaveProperty('source');
      if(hiddenSource.kind==='references')expect(hiddenSource.partial).toBe(true);
    } else {
      const unusual = prefix + '.带"引号';
      await sql('CREATE TABLE ' + path(unusual) + ' (' + quote('列."甲') + ' INTEGER)');
      cleanup.push(() => sql('DROP TABLE ' + path(unusual)));
      const exact = { ...table, name: unusual };
      expect((await objects(search('带"引号'))).items).toEqual([exact]);
      expect((await objects(search('列."甲', { field: 'column' }))).items).toEqual([{ ...exact, column: '列."甲' }]);
      expect((await objects(resolve(exact))).items).toEqual([exact]);
      await denied(run(search(prefix, { database: 'unrelated.sqlite' })));

      const id = await connect({ ...config, id: prefix + 'memory', database: undefined, filePath: ':memory:' });
      const memory = registry.getSqlAdapter(id);
      const mem = async (text: string) => { expect((await memory.executeQuery(text)).hasError).toBe(false); };
      const main = { ...exact, database: 'memory' };
      await mem('CREATE TABLE main.' + quote(unusual) + ' (id INTEGER)');
      expect((await objects(resolve(main), id)).items).toEqual([main]);
      await mem('CREATE TEMP TABLE ' + quote(unusual) + ' (hidden_temp INTEGER)');
      await denied(run({action:'references',...main,includeSource:false},id));
      expect(await objects(search('hidden_temp', { database: 'memory', field: 'column' }), id)).toEqual(empty);
      await denied(run(resolve(main), id));
      await mem('DROP TABLE temp.' + quote(unusual));
      expect((await objects(resolve(main), id)).items).toEqual([main]);
    }

    // Re-resolve at the point of use. A prior table result must not bind to a replacement view.
    const prior = { ...table, name: original };
    expect((await objects(resolve(prior))).items).toEqual([prior]);
    await sql('ALTER TABLE ' + path(original) + ' RENAME TO ' + quote(renamed));
    movable = renamed;
    await denied(run(resolve(prior)));
    await sql('CREATE VIEW ' + path(original) + ' AS SELECT * FROM ' + path(renamed));
    cleanup.push(() => sql('DROP VIEW ' + path(original)));
    await denied(run(resolve(prior)));
    const replacement = { ...prior, type: 'view' as const };
    expect((await objects(resolve(replacement))).items).toEqual([replacement]);
  } finally {
    owner.emit('destroyed');
    for (const drop of cleanup.reverse()) await drop();
  }
}
