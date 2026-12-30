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

describe('loaded MySQL databases on a single connection',()=>{
  const local:CatalogTable={database:'shop',name:'items',columns:[{name:'id'},{name:'price'}]};
  const audit:CatalogTable={database:'shopmirror',name:'items',columns:[{name:'id'},{name:'archived_price'}]};
  const paired=createCatalog([local,audit,{...audit,name:'hidden'}],'shop');
  const hints=(s:string,c=paired)=>suggestSqlFields(s.replace('|',''),s.indexOf('|'),'mysql',c,undefined,true)?.options;
  const labels=(s:string,c=paired)=>hints(s,c)?.map(o=>o.label);
  const issues=(sql:string)=>inspectSql(sql,'mysql',paired);
  const from=' FROM shop.items a JOIN shopmirror.items b ON a.id=b.id';
  it('binds qualified physical sources through CTEs, nested queries, shadowing and SELECT stars',()=>{
    expect(labels('SELECT t.| FROM items t')).toEqual(['id','price']);
    expect(labels('SELECT t.| FROM hidden t')).toBeUndefined();
    expect(paired.names).toEqual({items:[]});
    expect(labels('SELECT x.| FROM `shopmirror`.`items` x')).toEqual(['id','archived_price']);
    expect(labels('SELECT shopmirror.items.| FROM shopmirror.items')).toEqual(['id','archived_price']);
    expect(labels('SELECT shopmirror.items.| FROM shopmirror.items a')).toBeUndefined();
    expect(labels('WITH items AS (SELECT shopmirror.items.* FROM shopmirror.items) SELECT x.| FROM items x')).toEqual(['id','archived_price']);
    expect(labels('SELECT * FROM items a WHERE EXISTS (SELECT a.| FROM shopmirror.items a)')).toEqual(['id','archived_price']);
    expect(labels('SELECT * FROM items a WHERE EXISTS (SELECT b.id FROM shopmirror.items b WHERE b.id=a.|)')).toEqual(['id','price']);
    expect(labels('SELECT * FROM items a WHERE EXISTS (SELECT a.| FROM unknown_db.items a)')).toBeUndefined();
    expect(issues('SELECT b.price, a.archived_price'+from).map(i=>i.message)).toEqual([
      expect.stringMatching(/shopmirror\.items.*price/),expect.stringMatching(/shop\.items.*archived_price/)]);
  });
  it('distinguishes two unaliased names and quotes every component of the chosen column',()=>{
    const join=' FROM shop.items JOIN shopmirror.items ON shop.items.id=shopmirror.items.id';
    expect(issues('SELECT id'+join)).toMatchObject([{message:expect.stringContaining('多个对象')}]);
    expect(hints('SELECT id|'+join)?.filter(x=>x.label==='id').map(x=>x.apply))
      .toEqual(['`shop`.`items`.`id`','`shopmirror`.`items`.`id`']);
    expect(labels('SELECT items.|'+join)).toBeUndefined();
    expect(labels('SELECT shop.items.|'+join)).toEqual(['id','price']);
    expect(hints('SELECT id|'+from)?.filter(x=>x.label==='id').map(x=>x.apply)).toEqual(['`a`.`id`','`b`.`id`']);
    expect(issues('SELECT id FROM shop.items i JOIN shopmirror.items i ON i.id=i.id')).toEqual([]);
    expect(issues('SELECT id FROM shop.items JOIN shopmirror.items USING(id)')).toEqual([]);
  });
  it('reports ambiguity in aggregates and filters while skipping parameter names and projection aliases',()=>{
    const sql='SELECT COUNT(id) AS id'+from+' WHERE a.id=:id AND (id > 0) ORDER BY id';
    expect(issues(sql).map(i=>i.from)).toEqual([sql.indexOf('(id')+1,sql.lastIndexOf('(id')+1]);
    expect(hints('SELECT *'+from+' WHERE id| = :id')?.filter(x=>x.label==='id').map(x=>x.apply))
      .toEqual(['`a`.`id`','`b`.`id`']);
    expect(hints('SELECT *'+from+' WHERE a.id=:id|')).toBeUndefined();
    expect(issues('SELECT a.id id'+from+' WHERE a.id=:id GROUP BY id HAVING id>0 ORDER BY id')).toEqual([]);
    expect(issues('SELECT id FROM shop.items a JOIN unknown_db.items b ON a.id=b.id WHERE id=1')).toEqual([]);
  });
  it('does not assume other protocols can access a MySQL database or bypass catalog changes',()=>{
    const sql='SELECT b. FROM shopmirror.items b';
    for(const dialect of ['postgresql','sqlite'] as const) expect(suggestSqlFields(sql,9,dialect,paired)).toBeUndefined();
    expect(labels('SELECT b.| FROM ShopMirror.items b')).toBeUndefined();
    expect(labels('USE shopmirror; SELECT b.| FROM shopmirror.items b')).toBeUndefined();
    expect(labels('SELECT b.| FROM shopmirror.items b',createCatalog([local,audit,audit],'shop'))).toBeUndefined();
    expect(labels('SELECT b.| FROM shopmirror.items b',createCatalog([audit],'shop',true))).toEqual(['id','archived_price']);
    expect(labels('SELECT b.| FROM items b',createCatalog([audit],'shop',true))).toBeUndefined();
  });
});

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
    expect(inspect("SELECT t.unknown FROM items t UNION SELECT t.unknown FROM child t").map(i=>i.message))
      .toEqual([expect.stringContaining('items'),expect.stringContaining('child')]);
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

describe('SQL query boundaries and projected columns',()=>{
  const labels=(sql:string)=>suggest(sql)?.options.map(o=>o.label);
  const bad=(sql:string)=>inspect(sql).map(i=>sql.slice(i.from,i.to));

  it('projects CTE names without leaking a shadowed physical table, including chained definitions',()=>{
    const prefix='WITH items AS (SELECT pid AS parent_id FROM child), final AS (SELECT t.* FROM items t) ';
    expect(labels(prefix+'SELECT x.| FROM final x')).toEqual(['parent_id']);
    expect(labels(prefix+'SELECT x.| FROM main.items x')).toEqual(['id','Full Name']);
    expect(labels(prefix+'SELECT i.| FROM items i; SELECT i.id FROM child i')).toEqual(['parent_id']);
    expect(labels(prefix+'SELECT i.parent_id FROM items i; SELECT i.| FROM items i')).toEqual(['id','Full Name']);
    expect(bad(prefix+'SELECT x.id, x.parent_id FROM final AS x')).toEqual(['id']);
    expect(labels('WITH v(a,b) AS (SELECT 1, 2) SELECT y.| FROM v y')).toEqual(['a','b']);
    expect(labels('WITH v(a,b) AS (SELECT 1) SELECT y.| FROM v y')).toBeUndefined();
    expect(labels('WITH RECURSIVE items AS (SELECT * FROM items) SELECT items.| FROM items')).toBeUndefined();
    expect(labels('WITH items AS (SELECT * FROM items) SELECT i.| FROM items i')).toBeUndefined();
  });

  it('exposes only named outputs of derived relations, stars and explicit or implicit aliases',()=>{
    expect(labels('SELECT x.| FROM (SELECT i.id AS order_id, i."Full Name" person, COUNT(*) AS total FROM items i) x'))
      .toEqual(['order_id','person','total']);
    expect(labels('SELECT x.| FROM (SELECT i.*, c.pid FROM items i JOIN child c ON i.id=c.pid) x'))
      .toEqual(['id','Full Name','pid']);
    expect(labels('SELECT x.| FROM (SELECT *, 1+1 FROM child) x')).toEqual(['pid']);
    expect(labels('SELECT q.| FROM (SELECT id, id, "Full Name" FROM items) q')).toEqual(['Full Name']);
    expect(labels('SELECT q.| FROM (SELECT *, c.* FROM cold u JOIN child c ON 1=1) q')).toEqual(['pid']);
    expect(bad('SELECT x.unverified FROM (SELECT id, 1+2 FROM items) x')).toEqual([]);
    expect(bad('SELECT x.hidden FROM (SELECT id FROM items) x')).toEqual(['hidden']);
    expect(suggest('SELECT q.| FROM (SELECT i.id AS "Order Key" FROM items i) q')?.options[0])
      .toMatchObject({label:'Order Key',apply:'"Order Key"',detail:'q · int'});
  });

  it('checks correlated references and isolates aliases inside scalar queries, expressions and derived tables',()=>{
    expect(labels('SELECT i.id FROM items i WHERE EXISTS (SELECT i.| FROM child i)')).toEqual(['pid']);
    expect(labels('SELECT i.id FROM items i WHERE EXISTS (SELECT c.pid FROM child c WHERE c.pid=i.|)')).toEqual(['id','Full Name']);
    expect(labels('SELECT i.id FROM items i WHERE EXISTS (SELECT i.| FROM missing i)')).toBeUndefined();
    expect(labels('SELECT (SELECT MAX(c.|) FROM child c) FROM items i')).toEqual(['pid']);
    expect(labels('SELECT COUNT(i.|) FROM items i WHERE EXISTS (SELECT 1 FROM child i)')).toEqual(['id','Full Name']);
    expect(labels('SELECT * FROM items i, (SELECT i.| FROM child c) derived')).toBeUndefined();
    expect(bad('SELECT i.pid FROM items i WHERE EXISTS (SELECT i.id FROM child i WHERE i.pid=3)')).toEqual(['pid','id']);
    expect(bad('SELECT MAX(i.missing) FROM items i WHERE (i.id=1 AND i.bad IS NULL)')).toEqual(['missing','bad']);
    expect(bad('SELECT id FROM items i WHERE EXISTS (SELECT id FROM child c)')).toEqual([]);
  });

  it('keeps aliases and source positions separate across UNION branches and statement boundaries',()=>{
    expect(labels('SELECT x.id FROM items x UNION ALL SELECT x.| FROM child x')).toEqual(['pid']);
    expect(labels('SELECT a.| FROM (SELECT id AS label FROM items UNION ALL SELECT pid FROM child) a')).toEqual(['label']);
    expect(labels('SELECT a.| FROM (SELECT id FROM items UNION SELECT pid, pid FROM child) a')).toBeUndefined();
    const sql='WITH t AS (SELECT a.miss FROM items a)\nSELECT x.unknown FROM child x;\nSELECT y.bad FROM items y;\nSELECT (1';
    expect(inspect(sql).map(i=>[sql.slice(i.from,i.to),i.line])).toEqual([['miss',1],['unknown',2],['bad',3],['(',4]]);
    expect(bad("SELECT 'u.bad, SELECT a.missing' FROM items u /* FROM child u */; SELECT q.bad FROM child q"))
      .toEqual(['bad']);
  });

  it('offers qualified alternatives for ambiguous simple projections only with complete metadata',()=>{
    const sql='SELECT id FROM items a JOIN items b ON a.id=b.id';
    expect(inspect(sql)).toMatchObject([{message:expect.stringContaining('多个对象')}]);
    const options=suggestSqlFields(sql,9,'sqlite',catalog,undefined,true)?.options.filter(o=>o.label==='id');
    expect(options?.map(o=>o.apply)).toEqual(['"a"."id"','"b"."id"']);
    expect(bad('SELECT id FROM items a JOIN items b USING(id)')).toEqual([]);
    expect(bad('SELECT id FROM items a NATURAL JOIN items b')).toEqual([]);
    expect(bad('SELECT id FROM items a JOIN cold b ON a.id=b.id')).toEqual([]);
    expect(labels('SELECT i.| FROM items i, child i')).toBeUndefined();
    expect(labels('SELECT i.| FROM other.items i')).toBeUndefined();
    expect(labels('SELECT t.| FROM items t WHERE EXISTS (SELECT t.id FROM cold t)')).toEqual(['id','Full Name']);
  });

  it('respects quoted and unquoted output names, exact aliases, and dialect quoting',()=>{
    const pg=(s:string)=>suggestSqlFields(s.replace('|',''),s.indexOf('|'),'postgresql',catalog)?.options.map(o=>o.apply);
    expect(pg('WITH v(AbC,"MiX") AS (SELECT 1,2) SELECT "T".| FROM v "T"')).toEqual(['"abc"','"MiX"']);
    expect(pg('SELECT t.| FROM items "T"')).toBeUndefined();
    expect(pg('SELECT t.| FROM "ITEMS" t')).toBeUndefined();
    expect(pg('SELECT t.| FROM (SELECT i.id AS AbC FROM ITEMS i) T')).toEqual(['"abc"']);
    const sql='SELECT t. FROM (SELECT i.id AS `Sales Price` FROM items i) t';
    expect(suggestSqlFields(sql,9,'mysql',catalog)?.options[0].apply).toBe('`Sales Price`');
  });

  it('avoids stale columns and warnings after scripts change databases, search paths or definitions',()=>{
    for (const stmt of ['USE other','SET search_path TO other','ALTER SESSION SET CURRENT_SCHEMA=other',
      'CREATE TEMP TABLE items (v int)','DROP VIEW items','ATTACH DATABASE \'x\' AS other']) {
      expect(labels(stmt+'; SELECT x.| FROM items x')).toBeUndefined();
      expect(bad('SELECT x.bad FROM child x; '+stmt+'; SELECT x.stale FROM items x')).toEqual(['bad']);
    }
    expect(labels("SELECT 'USE other'; /* DROP TABLE items */ SELECT i.| FROM items i")).toEqual(['id','Full Name']);
    expect(labels('SELECT i.| FROM items i; USE other')).toEqual(['id','Full Name']);
  });
});
