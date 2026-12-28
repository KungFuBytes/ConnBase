import { describe, expect, it } from 'vitest';
import { createCatalog, inspectSql, suggestSqlFields, type CatalogTable } from '../src/renderer/components/common/sqlSemantics';

const one: CatalogTable = {
  name:'items', schema:'main', columns:[
    {name:'id',type:'int',primaryKey:true,nullable:false},
    {name:'Full Name',type:'text'},
  ],
};
const tables: CatalogTable[] = [
  one, {name:'child',schema:'main',columns:[{name:'pid',type:'varchar'}]},
  {name:'cold',schema:'main'},
  {name:'ambiguous',schema:'one',columns:[{name:'x'}]},
  {name:'ambiguous',schema:'two',columns:[{name:'y'}]},
];
const catalog = createCatalog(tables);
const inspect = (sql:string)=>inspectSql(sql,'sqlite',catalog);
const suggest = (sql:string)=>suggestSqlFields(sql.replace('|',''),sql.indexOf('|'),'sqlite',catalog);

describe('local SQL schema assistance',()=>{
  it('resolves aliases per statement, JOIN side, schema and caret position',()=>{
    const result=suggest('SELECT i.id FROM child i; SELECT i.| FROM main.items AS i JOIN child c ON i.id=c.pid');
    expect(result?.options.map(c=>c.label)).toEqual(['id','Full Name']);
    expect(result?.options[0].detail).toMatch(/items.*int.*主键/);
    expect(result?.options[1].apply).toBe('"Full Name"');
    expect(suggest('SELECT "z".p| FROM main.child "z"')?.options[0].label).toBe('pid');
    expect(suggest('SELECT t.| FROM two.ambiguous t')?.options[0].label).toBe('y');
    expect(suggest('SELECT main.items.| FROM main.items')?.options[0].label).toBe('id');
    expect(suggest('SELECT items.| FROM items')?.options[0].label).toBe('id');
  });
  it('skips incomplete metadata, ambiguous aliases, comments, derived tables and literals',()=>{
    for (const text of [
      'SELECT t.| FROM cold t','SELECT t.| FROM missing t','SELECT t.| FROM ambiguous t',
      'SELECT t.| FROM items t JOIN child t ON 1=1','SELECT t.| FROM (SELECT 1) t',
      "SELECT 't.|' FROM items t", 'SELECT 1 FROM items t -- t.|',
      'WITH items AS (SELECT 1) SELECT t.| FROM items t',
    ]) {
      expect(suggest(text)).toBeUndefined();
      expect(inspect(text.replace('|','not_here'))).toEqual([]);
    }
  });
  it('reports only concrete simple projections and qualified fields, preserving source offsets',()=>{
    const sql="SELECT a.id, b.nope, a.* FROM items a JOIN child b ON a.id=b.pid;\nSELECT missing FROM items";
    const issues=inspect(sql);
    expect(issues.map(i=>sql.slice(i.from,i.to))).toEqual(['nope','missing']);
    expect(issues.map(i=>i.line)).toEqual([1,2]);
    expect(issues[0].message).toContain('child');
    expect(inspect("SELECT id AS label, :n, x.rowid, x.\"Full Name\", COUNT(*) FROM items x WHERE x.id=:id ORDER BY label")).toEqual([]);
    expect(inspect("SELECT t.unknown FROM items t UNION SELECT t.unknown FROM child t")).toEqual([]);
    expect(inspect("SELECT id FROM items WHERE id IN (SELECT bad FROM items)")).toEqual([]);
    expect(inspect("SELECT 't.unknown' FROM items t /* t.unknown */")).toEqual([]);
    expect(inspect('SELECT x.id FROM items x JOIN missing t ON x.id=t.n')).toEqual([]);
  });
  it('recognizes quoted names and avoids warning for invisible system fields',()=>{
    expect(inspectSql('SELECT "q"."Full Name", q.ctid FROM "main"."items" AS "q"','postgresql',catalog)).toEqual([]);
    expect(inspectSql('SELECT i.bad FROM main.items AS i','mysql',catalog)).toHaveLength(1);
    expect(inspectSql('SELECT i.* FROM main.items AS i','mysql',catalog)).toEqual([]);
  });
  it('flags provable syntax mistakes and ignores punctuation in quoted data and comments',()=>{
    expect(inspect("SELECT '(' /* ) */ FROM items")).toEqual([]);
    expect(inspect('SELECT (1+2 FROM items')[0].message).toContain('括号');
    expect(inspect('SELECT id) FROM items')[0].message).toContain('括号');
    expect(inspect("SELECT 'unterminated")[0].message).toContain('引号');
    expect(inspect("SELECT id, FROM items")[0].message).toContain('逗号');
    expect(inspect("SELECT id FROM items /* pending")[0].message).toContain('注释');
    expect(inspect("SELECT 'a''b', '--' FROM items; SELECT id FROM items")).toEqual([]);
  });
  it('avoids large-document scans and limits diagnostic volume',()=>{
    expect(inspect(' '.repeat(200000)+'SELECT unknown FROM items')).toEqual([]);
    expect(inspect('SELECT unknown FROM items;\n'.repeat(200)).length).toBeLessThanOrEqual(20);
  });
});
