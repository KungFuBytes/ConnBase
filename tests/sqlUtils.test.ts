import { describe, expect, it } from 'vitest';
import {
  buildDDLStatements,
  buildInsertSqlExport,
  buildMutationSql,
  isDestructiveSql,
  splitSqlStatements,
} from '../src/shared/utils/sqlUtils';

describe('sqlUtils', () => {
  it('binds index operations to the selected namespace even with shadow objects', () => {
    const changes = {table:'t', columns:[], indexes:[
      {name:'i', columns:['id'], unique:false, status:'deleted' as const},
      {name:'i2', columns:['id'], unique:false, status:'added' as const},
    ]};
    expect(buildDDLStatements({...changes, dialect:'postgresql', schema:'a"b'})).toEqual([
      'DROP INDEX "a""b"."i"', 'CREATE INDEX "i2" ON "a""b"."t" ("id")',
    ]);
    expect(buildDDLStatements({...changes, dialect:'sqlite'})).toEqual([
      'DROP INDEX IF EXISTS main."i"', 'CREATE INDEX main."i2" ON "t" ("id")',
    ]);
  });

  it('splits multi-statement SQL while preserving quotes, comments, and Postgres dollar blocks', () => {
    const script = `
      -- Leading comment with ; semicolon
      SELECT 'hello;world' AS txt;
      /* block comment ; still ignored */
      CREATE FUNCTION demo() RETURNS void AS $$
      BEGIN
        PERFORM 1;
      END;
      $$ LANGUAGE plpgsql;
      SELECT 42;
    `;
    const stmts = splitSqlStatements(script);
    expect(stmts).toHaveLength(3);
    expect(stmts[0]).toContain("'hello;world'");
    expect(stmts[1]).toContain('PERFORM 1;');
    expect(stmts[2]).toBe('SELECT 42');
  });

  it('builds dialect-accurate INSERT, UPDATE, DELETE statements', () => {
    const insMysql = buildMutationSql(
      { type: 'insert', values: { name: "O'Brien", age: 30, active: true } },
      'users',
      'mysql',
      'shop'
    );
    expect(insMysql).toBe(
      "INSERT INTO `shop`.`users` (`name`, `age`, `active`) VALUES ('O\\'Brien', 30, TRUE)"
    );

    const updPg = buildMutationSql(
      { type: 'update', primaryKeys: { id: 7 }, originalValues: { tier: 'basic', note: null }, changes: { tier: 'enterprise', note: null } },
      'customers',
      'postgresql',
      'main',
      'public'
    );
    expect(updPg).toBe(
      `UPDATE "public"."customers" SET "tier" = 'enterprise', "note" = NULL WHERE "id" = 7 AND "tier" = 'basic' AND "note" IS NULL`
    );

    const delSqlite = buildMutationSql(
      { type: 'delete', primaryKeys: { id: 12 }, originalValues: { payment: null } },
      'orders',
      'sqlite'
    );
    expect(delSqlite).toBe('DELETE FROM "orders" WHERE "id" = 12 AND "payment" IS NULL');
    expect(() => buildMutationSql({type:'delete', primaryKeys:{id:12}} as never, 'orders','sqlite')).toThrow(/原值/);
  });

  it('builds CREATE TABLE and ALTER TABLE DDL statements', () => {
    const createStmts = buildDDLStatements({
      dialect: 'postgresql',
      schema: 'public',
      table: 'events',
      isNewTable: true,
      columns: [
        { name: 'id', type: 'BIGINT', nullable: false, defaultValue: null, primaryKey: true, autoIncrement: true, status: 'added' },
        { name: 'payload', type: 'JSONB', nullable: true, defaultValue: null, primaryKey: false, status: 'added' },
      ],
      indexes: [{ name: 'idx_events_id', columns: ['id'], unique: true, status: 'added' }],
    });
    expect(createStmts).toHaveLength(2);
    expect(createStmts[0]).toContain('CREATE TABLE "public"."events"');
    expect(createStmts[0]).toContain('BIGSERIAL PRIMARY KEY');
    expect(createStmts[1]).toContain('CREATE UNIQUE INDEX "idx_events_id"');
  });

  it('generates SQL INSERT export and detects destructive statements', () => {
    const sqlOut = buildInsertSqlExport(
      [{ id: 1, name: 'Alice' }],
      'customers',
      'sqlite'
    );
    expect(sqlOut).toContain(`INSERT INTO "customers" ("id", "name") VALUES (1, 'Alice');`);
    expect(isDestructiveSql('SELECT * FROM users')).toBe(false);
    expect(isDestructiveSql('DELETE FROM users WHERE id = 1')).toBe(true);
    expect(isDestructiveSql('DROP TABLE customers')).toBe(true);
  });
});
