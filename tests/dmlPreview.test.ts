import { describe, it, expect, vi } from 'vitest';
import { previewDml } from '../src/main/ipc/dmlPreview';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { assertReadOnlySql } from '../sdk/readOnlySql';

function fixture(env='prod') {
  const executeQuery=vi.fn(async (sql:string)=>{
    assertReadOnlySql(sql,'mysql');
    if (!sql.startsWith('SELECT ') || !sql.includes('COUNT(*) OVER') || !sql.endsWith('LIMIT 20')) throw Error('invalid');
    return {hasError:false,results:[{columns:['cb_total','cb_0','cb_1'].map(name=>({name})),rows:[{cb_total:'1',cb_0:'1',cb_1:'old'}]}]};
  });
  const getTableStructure=vi.fn(async()=>({columns:[{name:'id',type:'INT',primaryKey:true},{name:'val',type:'text'}]}));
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
  it.each([
    'UPDATE items SET val=val+1 WHERE id=1', 'UPDATE items SET val=NOW()', 'UPDATE items SET val=1 LIMIT 5',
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
    expect(result.columns[1]).toMatchObject({name:'val',proposed:"O'Neil"});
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
