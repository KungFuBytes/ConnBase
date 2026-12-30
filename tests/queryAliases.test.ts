import { describe, expect, it } from 'vitest';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { SnapshotSources } from '../src/main/plugins/snapshotSources';
import { simpleSelection } from '../src/main/ipc/querySelection';
import { bindParameters } from '../src/shared/utils/sqlParameters';

describe('one-table query aliases', () => {
  it('retains only the physical target across capture and exact result-label checks', () => {
    for (const [engine, from] of [
      ['mysql', 'shop.items'], ['postgresql', 'inventory.items'], ['sqlite', 'main.items'],
    ] as const) {
      const target = { database: 'shop', table: 'items', ...(engine === 'postgresql' && { schema: 'inventory' }) };
      const labels = ['id', 'note'];
      for (const text of [
        'SELECT p.* FROM ' + from + ' AS p',
        'SELECT * FROM ' + from + ' p ORDER BY p.id',
        'SELECT p.id,note FROM ' + from + ' p WHERE p.note IS NOT NULL AND id>=1 ORDER BY p.id DESC LIMIT 2;',
        'SELECT items.id,items.note FROM ' + from + ' ORDER BY items.note, id ASC',
      ]) {
        expect(simpleSelection(text, engine, 'shop')).toEqual(target);
        expect(simpleSelection(text, engine, 'shop', labels)).toEqual(target);
      }
      const template = 'SELECT p.id,p.note FROM ' + from + ' AS p WHERE p.id>=:lo AND id<>:lo ORDER BY p.note';
      const { sql, values } = bindParameters(template, engine, [{ name: 'lo', type: 'number', value: '7' }]);
      expect(simpleSelection(sql, engine, 'shop', labels, values.length)).toEqual(target);
      expect(simpleSelection(sql, engine, 'shop', ['note', 'id'], values.length)).toBeUndefined();
      expect(simpleSelection(sql, engine, 'shop', labels, 1)).toBeUndefined();
      expect(simpleSelection(sql, engine, 'shop', labels)).toBeUndefined();
    }
  });

  it('uses dialect identifier rules and never infers the database from a qualifier', () => {
    const pg = 'SELECT P.id, p."Note" FROM "Sales".Items AS P ORDER BY p.id';
    expect(simpleSelection(pg, 'postgresql', 'db', ['id', 'Note']))
      .toEqual({ database: 'db', schema: 'Sales', table: 'items' });
    expect(simpleSelection('SELECT "P".* FROM public.t "P"', 'postgresql', 'db')?.table).toBe('t');
    expect(simpleSelection('SELECT p.* FROM public.t "P"', 'postgresql', 'db')).toBeUndefined();
    expect(simpleSelection('SELECT p.* FROM t p', 'postgresql', 'db')).toBeUndefined();
    expect(simpleSelection('SELECT p FROM public.t AS p', 'postgresql', 'db')).toBeUndefined();
    expect(simpleSelection('SELECT p.id FROM public.t p WHERE p IS NULL', 'postgresql', 'db')).toBeUndefined();
    expect(simpleSelection('SELECT p.id,p."ID" FROM public.t p', 'postgresql', 'db', ['id', 'ID'])?.table).toBe('t');
    for (const engine of ['mysql', 'sqlite']) {
      expect(simpleSelection('SELECT p.id,ID FROM t p', engine, 'db', ['id', 'ID'])).toBeUndefined();
    }
    expect(simpleSelection('SELECT `p`.* FROM `db`.`t` AS `p`', 'mysql', 'db')?.table).toBe('t');
    expect(simpleSelection('SELECT P.* FROM db.t p', 'mysql', 'db')).toBeUndefined();
    expect(simpleSelection('SELECT p.* FROM db.t p', 'mysql', 'db2')).toBeUndefined();
    expect(simpleSelection('SELECT p.* FROM db.t p', 'mysql', undefined)).toBeUndefined();
    expect(simpleSelection('SELECT "P".id FROM main.t AS p', 'sqlite', 'file.db', ['id']))
      .toEqual({ database: 'file.db', table: 't' });
    expect(simpleSelection('SELECT p.id FROM temp.t AS p', 'sqlite', 'file.db')).toBeUndefined();
    expect(simpleSelection('SELECT p.* FROM other.t p', 'sqlite', 'file.db')).toBeUndefined();
  });

  it('keeps clause keywords, joins, output aliases and wrong qualifiers out of edit proofs', () => {
    for (const word of ['AS', 'WHERE', 'AND', 'ORDER', 'BY', 'LIMIT', 'UNION', 'INTERSECT', 'OFFSET',
      'LEFT', 'INNER', 'CROSS', 'NATURAL', 'JOIN', 'STRAIGHT_JOIN', 'ON', 'USING', 'GROUP', 'HAVING',
      'WINDOW', 'FOR', 'LOCK', 'INDEXED', 'ONLY', 'PARTITION', 'TABLESAMPLE', 'RETURNING', 'DISTINCT']) {
      for (const as of ['', 'AS ']) {
        const sql = 'SELECT * FROM items ' + as + word;
        expect(simpleSelection(sql, 'mysql', 'shop'), sql).toBeUndefined();
      }
    }
    for (const sql of [
      'SELECT x.* FROM items p', 'SELECT x.id,p.note FROM items p', 'SELECT items.id FROM items AS p',
      'SELECT p.id FROM items p WHERE x.id=2', 'SELECT p.id FROM items p ORDER BY items.id',
      'SELECT p.id AS note FROM items p', 'SELECT p.note id FROM items AS p', 'SELECT id,p.id FROM items p',
      'SELECT p.*,note FROM items p', 'SELECT p.id,p.* FROM items p', 'SELECT p.* FROM items p(q)',
      'SELECT p.id FROM items p JOIN x ON p.id=x.id', 'SELECT p.id FROM items p,items q',
      'SELECT p.id FROM (SELECT id FROM items) p', 'SELECT p.id FROM items p UNION SELECT id FROM items',
      'SELECT DISTINCT p.id FROM items AS p', 'SELECT sum(p.id) FROM items AS p',
      'SELECT p.id FROM items p WHERE p.id=q.id', 'SELECT shop.p.id FROM items p',
      'SELECT p.id FROM items AS __proto__', 'SELECT p.id FROM items /*!12345 JOIN x */ p',
      'SELECT p.id FROM items AS p; SELECT id FROM items', 'SELECT p.id FROM items AS p -- extra',
    ]) expect(simpleSelection(sql, 'mysql', 'shop'), sql).toBeUndefined();
    for (const sql of [
      'SELECT ?.id FROM items AS p', 'SELECT p.? FROM items p', 'SELECT p.* FROM items AS ?',
      'SELECT p.* FROM items p WHERE ?.id=7', 'SELECT p.* FROM items p ORDER BY p.?', 'SELECT p.* FROM items p LIMIT ?',
    ]) expect(simpleSelection(sql, 'sqlite', 'main', undefined, 1), sql).toBeUndefined();
  });
});

it('matches a single driver statement before granting edits and never substitutes a similar result', () => {
  const session = { config: { id: 'local', type: 'mysql', name: 'local', readOnly: false } } as unknown as
    ReturnType<ConnectionRegistry['getSession']>;
  const sources = new SnapshotSources({ getSession: () => session }, () => false);
  const statement = "SELECT p.id,p.note FROM items p WHERE p.note='x;y'";
  function edit(issued: string, echoed: string, boundCount?: number) {
    const page = sources.query(session, 'shop', { hasError: false, totalDurationMs: 1, results: [{
      sql: echoed, columns: [{ name: 'id' }, { name: 'note' }], rows: [{ id: 2, note: 'x;y' }],
      rowCount: 1, durationMs: 1,
    }] }, undefined, { sql: issued, stamp: 'd'.repeat(64), boundCount });
    return sources.editSource(page.results[0].snapshotSource!);
  }
  try {
    const issued = '  ' + statement + ' ;\n';
    expect(edit(issued, statement).table).toEqual({ database: 'shop', table: 'items' });
    for (const echoed of ['', statement.replace('items', 'other'), statement.replace('x;y', 'x;Y'),
      statement.replace('p.id,p.note', 'p.note,p.id'), statement + '; DELETE FROM items']) {
      expect(() => edit(issued, echoed)).toThrow(/单表/);
    }
    const bound = "SELECT p.id,p.note FROM items AS p WHERE p.id=?;";
    expect(edit(bound, bound, 1).names).toEqual(['id', 'note']);
    expect(() => edit(bound, bound.slice(0, -1), 1)).toThrow(/单表/);
    expect(() => edit(bound, bound.replace('?', ':id'), 1)).toThrow(/单表/);
  } finally {
    sources.clear();
  }
});
