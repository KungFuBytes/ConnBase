import { describe, it, expect, vi } from 'vitest';
import { previewDml } from '../plugins/workbenches/data/src/main/ipc/dmlPreview';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { assertReadOnlySql } from '../sdk/readOnlySql';

function fixture(env='prod') {
  const executeQuery=vi.fn(async (sql:string)=>{
    assertReadOnlySql(sql,'mysql');
    if (!sql.startsWith('SELECT ') || !sql.includes('COUNT(*) OVER') || !sql.endsWith('LIMIT 20')) throw Error('invalid');
    return {hasError:false,results:[{columns:['cb_total','cb_0','cb_1'].map(name=>({name})),rows:[{cb_total:'1',cb_0:'1',cb_1:'old'}]}]};
  });
  const getTableStructure=vi.fn(async()=>({database:'db',table:'items',columns:[
    {name:'id',type:'INT',primaryKey:true},{name:'val',type:'text',primaryKey:false}]}));
  const adapter={getTableStructure,executeQuery};
  const config={type:'mysql',env,readOnly:true,name:'sample',id:'a'};
  const registry={getSqlAdapter:()=>adapter,getSession:()=>({config,adapter})} as unknown as ConnectionRegistry;
  const approve=vi.fn(async()=>true);
  const audit=vi.fn();
  const check=vi.fn();
  const run=(sql:string)=>previewDml(registry,{connectionId:'a',database:'db',sql,params:[],requestId:'x'},{approve,audit,check});
  return {run,registry,approve,audit,check,getTableStructure,executeQuery};
}

describe('read-only DML impact checks',()=>{
  it('inspects typed INSERT input locally without sending values or touching rows',async()=>{
    const f=fixture();
    const value='😀'.repeat(512)+'end';
    const preview=await previewDml(f.registry,{connectionId:'a',database:'db',requestId:'input',
      sql:"INSERT INTO db.items (val,id) VALUES ('001',12.30),(:secret,FALSE),(NULL,-4),('NULL',NULL),('',:n),('O''Neil',:n);",
      params:[{name:'secret',type:'text',value},{name:'n',type:'number',value:'12'}]},f);
    expect(preview.kind).toBe('INSERT');
    if (preview.kind!=='INSERT') throw Error();
    expect(preview).toMatchObject({production:true,readOnly:true,proposedRows:6,target:'db.items',omittedColumns:0,
      columns:[{name:'val',primaryKey:false},{name:'id',primaryKey:true}]});
    expect(preview).not.toHaveProperty('unfiltered');
    expect(preview).not.toHaveProperty('matched');
    expect(preview.rows[0]).toEqual([{type:'text',value:'001',truncated:false},{type:'number',value:'12.30',truncated:false}]);
    expect(preview.rows[1]).toEqual([{type:'text',value:'😀'.repeat(512),truncated:true},{type:'boolean',value:'FALSE',truncated:false}]);
    expect(preview.rows.slice(2).map(row=>row.map(c=>c.value))).toEqual([[null,'-4'],['NULL',null],['','12'],["O'Neil",'12']]);
    expect(f.approve).toHaveBeenCalledExactlyOnceWith('sample / db.items','INSERT');
    expect(f.getTableStructure).toHaveBeenCalledOnce();
    expect(f.executeQuery).not.toHaveBeenCalled();
    expect(JSON.stringify(f.audit.mock.calls)).not.toMatch(/Neil|secret|001|😀|VALUES|rowCount/);
    expect(f.audit.mock.calls[0][0].statement).toMatch(/INSERT.*items.*拟新增 6 行/);
  });
  it('checks every tuple while returning only twenty rows and refuses malformed tails',async()=>{
    const sql='INSERT INTO items (val) VALUES '+Array.from({length:100},(_,n)=>'('+n+')').join(',');
    const f=fixture('dev');
    const result=await f.run(sql);
    expect(result).toMatchObject({kind:'INSERT',proposedRows:100,omittedColumns:1});
    expect(result.rows).toHaveLength(20);
    await expect(f.run(sql+', (101)')).rejects.toThrow();
    await expect(f.run(sql.slice(0,-4)+'(1,2)')).rejects.toThrow();
    await expect(f.run('INSERT INTO items (unknown) VALUES (12)')).rejects.toThrow(/列/);
    expect(f.executeQuery).not.toHaveBeenCalled();
  });
  it('refuses INSERT before metadata when approval is denied, checks again after metadata and redacts errors',async()=>{
    const f=fixture();
    const sql="INSERT INTO items (val) VALUES ('secret')";
    f.approve.mockResolvedValueOnce(false);
    await expect(f.run(sql)).rejects.toThrow(/取消/);
    expect(f.getTableStructure).not.toHaveBeenCalled();
    f.getTableStructure.mockRejectedValueOnce(Error('private server details'));
    await expect(f.run(sql)).rejects.toThrow(/结构/);
    const abort=new AbortController();
    f.getTableStructure.mockImplementationOnce(async()=>{abort.abort();return {database:'db',table:'items',columns:[]};});
    await expect(previewDml(f.registry,{sql,connectionId:'a',database:'db',requestId:'abort',params:[]},f,abort.signal))
      .rejects.toThrow(/取消/);
    expect(JSON.stringify(f.audit.mock.calls)).not.toMatch(/private|secret/);
    expect(f.executeQuery).not.toHaveBeenCalled();
  });
  it.each([
    'INSERT INTO items VALUES (1)', 'INSERT INTO items (val, val) VALUES (1,2)',
    'INSERT INTO items (val) VALUES (1),(1,2)', 'INSERT INTO items (id) VALUES (1),()',
    'INSERT INTO items (id) VALUES (DEFAULT)', 'INSERT INTO items (val) VALUES (UUID())',
    'INSERT INTO items (id) SELECT id FROM items','INSERT INTO items (id) VALUES (1) RETURNING id',
    'INSERT INTO items (id) VALUES (1) ON CONFLICT DO NOTHING','INSERT IGNORE INTO items (id) VALUES (1)',
    'INSERT INTO items (id) VALUES (1); DELETE FROM items', 'INSERT INTO items (id) VALUES (1) /* x */',
    'INSERT INTO other.items (id) VALUES (1)','INSERT INTO items (val) VALUES (:undefined)',
  ])('rejects unsupported insert before metadata: %s',async sql=>{
    const f=fixture();
    await expect(f.run(sql)).rejects.toThrow();
    expect(f.approve).not.toHaveBeenCalled();
    expect(f.getTableStructure).not.toHaveBeenCalled();
    expect(f.executeQuery).not.toHaveBeenCalled();
  });
  it.each([
    'UPDATE items SET val=other+1 WHERE id=1', 'UPDATE items SET val=NOW()', 'UPDATE items SET val=1 LIMIT 5',
    'UPDATE items SET val=val--1 WHERE id=1', 'UPDATE items SET val=val+1+2',
    'UPDATE items SET val=COALESCE(other,0)', 'UPDATE items SET val=ABS(nextval())',
    'UPDATE items SET val=(SELECT 1)', 'DELETE FROM items WHERE id IN (SELECT id FROM other)',
    'DELETE FROM items WHERE id=1 OR 1=1', 'UPDATE items SET val=1 WHERE flag()', 'DELETE FROM items WHERE id=:unset',
    'DELETE FROM items WHERE id=1; DELETE FROM items', 'DELETE FROM items /*test*/', 'DELETE FROM other.items',
    'DELETE FROM items FOR UPDATE', 'DELETE FROM items RETURNING *', 'DELETE a FROM items a JOIN t USING(id)',
    'UPDATE items SET val=1, val=2 WHERE id=3', 'UPDATE items SET val=1-- a', 'INSERT INTO items VALUES (1)',
    "DELETE FROM items WHERE val='ambig\\'x'", 'DELETE FROM items WHERE id=1.25e10','UPDATE t SET val=1 WHERE id=NULL',
    'UPDATE t SET val = 1 WHERE id=2; SELECT 3', 'DELETE FROM items WHERE id IS NULL AND', 'UPDATE items SET val=1; ;'
  ])('rejects unsupported or ambiguous statements before access: %s',async sql=>{
    const f=fixture();
    await expect(f.run(sql)).rejects.toThrow();
    expect(f.getTableStructure).not.toHaveBeenCalled();
    expect(f.executeQuery).not.toHaveBeenCalled();
    expect(f.approve).not.toHaveBeenCalled();
  });
  it('keeps projection and counts in one read-only query, without sending assignments or retaining parameters',async()=>{
    const f=fixture();
    const result=await f.run("UPDATE db.items SET val='O''Neil' WHERE id=1 AND val IS NOT NULL;");
    expect(f.approve).toHaveBeenCalledOnce();
    expect(f.getTableStructure).toHaveBeenCalledOnce();
    expect(f.executeQuery).toHaveBeenCalledOnce();
    const sql=f.executeQuery.mock.calls[0][0];
    expect(sql).not.toMatch(/UPDATE|DELETE|Neil/);
    expect(sql).toContain('WHERE');
    expect(result).toMatchObject({kind:'UPDATE',matched:1,unfiltered:false,readOnly:true,rows:[['1','old']]});
    expect(result.columns[1]).toMatchObject({name:'val',proposed:["O'Neil"]});
    expect(JSON.stringify(f.audit.mock.calls)).not.toContain('Neil');
    expect(f.audit.mock.calls[0][0].statement).toMatch(/^-- /);
  });
  it('marks unrestricted deletes and never requests write access',async()=>{
    const f=fixture('dev');
    expect(await f.run('DELETE FROM items')).toMatchObject({unfiltered:true,matched:1,kind:'DELETE'});
    expect(f.approve).not.toHaveBeenCalled();
    expect(f.executeQuery.mock.calls[0][0]).not.toContain('DELETE');
  });
  it('cancels before metadata reads, stops on lock or missing columns, redacts adapter errors',async()=>{
    const denied=fixture();
    denied.approve.mockResolvedValue(false);
    await expect(denied.run('DELETE FROM items')).rejects.toThrow(/取消/);
    expect(denied.getTableStructure).not.toHaveBeenCalled();
    const locked=fixture();
    locked.check.mockImplementation(()=>{throw Error('lock');});
    await expect(locked.run('DELETE FROM items')).rejects.toThrow();
    expect(locked.executeQuery).not.toHaveBeenCalled();
    const missing=fixture();
    await expect(missing.run('DELETE FROM items WHERE missing=1')).rejects.toThrow(/列/);
    expect(missing.executeQuery).not.toHaveBeenCalled();
    const failed=fixture();
    failed.executeQuery.mockRejectedValue(Error('private SQL'));
    await expect(failed.run('DELETE FROM items')).rejects.toThrow(/查询失败/);
    expect(JSON.stringify(failed.audit.mock.calls)).not.toContain('private');
  });
});
