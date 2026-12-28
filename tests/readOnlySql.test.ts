import {describe,expect,it} from 'vitest';
import {assertReadOnlySql} from '../src/main/agent/guardrails';

describe('桌面、AI、MCP 共用只读 SQL 边界',()=>{
  it.each([
    "SELECT 'delete; update' AS label, MAX(id) FROM orders",
    " /* notes */ SELECT COUNT(*) FROM `drop` WHERE id IN (1,2)",
    'WITH totals AS (SELECT 1 AS n) SELECT SUM(n) FROM totals',
    'EXPLAIN SELECT VERSION()', 'SHOW CREATE TABLE `shop`.`orders`',
    'DESCRIBE orders', 'SELECT DATABASE(), VERSION();', 'SELECT @@version',
    'SELECT id FROM t WHERE (price > 3) GROUP BY id ORDER BY id DESC',
  ])('允许 %s',sql=>expect(()=>assertReadOnlySql(sql,'mysql')).not.toThrow());
  it.each([
    'UPDATE orders SET price=3', 'SELECT 1; DELETE FROM t', 'CALL action()', 'SELECT custom_fn(42)',
    'SELECT shop.unknown_fn(1)', 'SELECT GET_LOCK(1,2)', "SELECT id INTO OUTFILE 'data' FROM orders",
    'SELECT * FROM orders FOR UPDATE', 'SELECT 1 INTO @n', 'SELECT @x:=42', "SELECT 'unclosed",
    'WITH a AS (SELECT 1) DELETE FROM t', 'EXECUTE query', 'SET SESSION TRANSACTION READ WRITE',
    '/*!40101 SET names utf8 */', 'EXPLAIN ANALYZE SELECT 1', 'SELECT 1 /* unterminated',
    'SELECT `side_effect`(42)', 'SELECT ⓐ(3)', 'SHOW CREATE PROCEDURE demo', 'LOAD DATA LOCAL INFILE x',
  ])('拒绝不确定写入 %s',sql=>expect(()=>assertReadOnlySql(sql,'mysql')).toThrow(/只读/));
});
