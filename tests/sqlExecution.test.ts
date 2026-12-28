import { describe, expect, it } from 'vitest';
import { buildExplainStatement, minifySql } from '../src/shared/utils/sqlFormatter';
import { isDestructiveSql } from '../src/shared/utils/sqlUtils';
import { sqlAtCursor } from '../src/shared/utils/sqlExecution';

describe('SQL workbench execution boundaries', () => {
  it.each(['SELECT 1; DELETE FROM t', 'SELECT 1; SELECT 2', 'EXPLAIN ANALYZE SELECT 1',
    'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x', 'SELECT 1 /*! INTO OUTFILE "out" */',
    'SELECT 1 INTO OUTFILE "out"', 'DELETE FROM t', 'SELECT 1;-- ok\rUPDATE t SET n=0'])(
    'rejects unsafe plan input %s even for writable connections', (sql) => {
      expect(() => buildExplainStatement(sql, 'mysql')).toThrow();
    });
  it('preserves quoted separators and discards trailing comments without generating another command', () => {
    expect(buildExplainStatement("SELECT ';' AS x; -- tail", 'sqlite')).toBe("EXPLAIN QUERY PLAN SELECT ';' AS x");
    expect(buildExplainStatement('SELECT 1', 'postgresql')).toBe('EXPLAIN VERBOSE SELECT 1');
    expect(() => buildExplainStatement('SELECT 1', 'mssql')).toThrow(/SHOWPLAN/);
  });
  it('targets the selection, otherwise the current statement, including its terminator', () => {
    const sql = "SELECT 'a;b';\nSELECT $$a;b$$; DELETE FROM t;";
    expect(sqlAtCursor(sql, 0)).toBe("SELECT 'a;b'");
    expect(sqlAtCursor(sql, sql.indexOf('\n'))).toBe("SELECT 'a;b'");
    expect(sqlAtCursor(sql, sql.indexOf('$$;'))).toBe('SELECT $$a;b$$');
    expect(sqlAtCursor(sql, sql.length)).toBe('DELETE FROM t');
    expect(sqlAtCursor(sql, 7, 12)).toBe("'a;b'");
    expect(sqlAtCursor('SELECT 1;SELECT 2', 9)).toBe('SELECT 2');
    expect(sqlAtCursor('SELECT 1;\n-- note', 16)).toBe('');
    expect(sqlAtCursor('SELECT 1;\n\nDROP TABLE t', 10)).toBe('');
  });
  it('retains spaces and comment markers within literals during compression', () => {
    expect(minifySql("SELECT  'a  b -- keep', '/* value */' -- tail\n FROM t")).toBe("SELECT 'a  b -- keep', '/* value */' FROM t");
  });
  it('flags production writes including those behind comments and CTEs', () => {
    expect(isDestructiveSql('WITH x AS (SELECT 1) UPDATE t SET n=1')).toBe(true);
    expect(isDestructiveSql("SELECT '--'; INSERT INTO t VALUES (1)")).toBe(true);
    expect(isDestructiveSql("SELECT 'DELETE FROM t'")).toBe(false);
  });
});
