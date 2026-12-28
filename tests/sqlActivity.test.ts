import { describe, expect, it, vi } from 'vitest';
import { assertReadOnlySql } from '../sdk/readOnlySql';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { readSqlActivity } from '../src/main/ipc/sqlActivity';
import { activityQueries } from '../src/main/ipc/sqlActivityQueries';

const req = {connectionId:'active',database:'db-private',requestId:'refresh-1'};
const result = (rows:unknown[])=>({hasError:false,results:[{rows}]});
const query = {sid:'42',elapsed:'8',status:'active',op:'SELECT'};
const context = {db:req.database,monitoring:'on',broad:true,server_version:'140000'};

function fixture(type='postgresql') {
  const executeQuery = vi.fn(async (sql:string,db:string) => {
    expect(db).toBe(req.database);
    if (sql===activityQueries.postgresql.context) return result([context]);
    if (sql===activityQueries.mysql.context) return result([{db:req.database,server_version:'8.4.0',monitoring:1}]);
    if (sql===activityQueries.mysql.consumers) return result([{enabled_count:3}]);
    return result([]);
  });
  const adapter = {executeQuery};
  const config = {type,readOnly:true,database:req.database};
  const registry = {getSession:()=>({config,adapter}), getSqlAdapter:()=>adapter} as unknown as ConnectionRegistry;
  const check = vi.fn();
  const read = (request=req, signal?:AbortSignal)=>readSqlActivity(registry,request,check,signal);
  return {executeQuery,registry,read,check};
}

describe('只读会话诊断',()=>{
  it.each(['mysql','postgresql'] as const)('仅执行作用于当前库的固定 SELECT，拒绝附加指令和切库 %s',async engine=>{
    const f = fixture(engine);
    const injected = {...req,sql:'KILL 42'};
    await expect(f.read(injected)).rejects.toThrow(/只接受/);
    await expect(f.read({...req,database:'other'})).rejects.toThrow(/指定/);
    await expect(f.read({...req,requestId:''})).rejects.toThrow();
    expect(f.executeQuery).not.toHaveBeenCalled();
    const report = await f.read();
    expect(report.database).toBe(req.database);
    const statements = f.executeQuery.mock.calls.map(([sql])=>sql);
    expect(statements).toEqual(Object.values(activityQueries[engine]));
    for (const sql of statements) {
      assertReadOnlySql(sql,engine);
      expect(sql).toMatch(/^SELECT /);
      expect(sql).not.toMatch(/db-private|;|\bKILL\b|SQL_TEXT|LOCK_DATA|pg_cancel_backend|pg_terminate_backend/i);
    }
    for (const sql of statements.slice(-3)) {
      expect(sql).toMatch(/DATABASE\(\)/i);
      expect(sql).toMatch(/LIMIT 101$/);
    }
  });
  it('只回传白名单字段，单项失败保留其他证据，超过百条明确截断',async()=>{
    const f=fixture();
    const extra = {query:"SELECT 'private-value'",username:'private-user',op:'private-value',status:'private-value'};
    f.executeQuery.mockResolvedValueOnce(result([context]))
      .mockResolvedValueOnce(result(Array.from({length:101},()=>({...query,...extra}))))
      .mockRejectedValueOnce(Error('password = private-value'))
      .mockResolvedValueOnce(result([{...extra,sid:5,elapsed:null,blocker:'42',status:'transactionid'}]));
    const report = await f.read();
    expect(report.queries.truncated).toBe(true);
    expect(report.queries.rows).toHaveLength(100);
    expect(report.queries.rows[0]).toEqual({session:42,seconds:8,state:'其他',operation:'其他'});
    expect(report.transactions.error).toContain('pg_stat_activity');
    expect(report.locks.rows[0]).toMatchObject({session:5,blocker:42,seconds:null,state:'事务 ID 锁'});
    expect(JSON.stringify(report)).not.toMatch(/private-user|private-value|password/);
  });
  it('账号权限和采集状态不明时给出可见性提示，不将未采集或格式错误显示为空列表',async()=>{
    const f=fixture();
    f.executeQuery.mockResolvedValueOnce(result([{...context,broad:false,server_version:'130000'}]))
      .mockResolvedValueOnce(result([{...query,sid:'123 unexpected'}]))
      .mockResolvedValueOnce({hasError:true,results:[{rows:[]}]});
    const report=await f.read();
    expect(report.notice).toContain('pg_read_all_stats');
    expect(report.queries.error).toContain('格式无效');
    expect(report.transactions.error).toContain('权限');
    expect(report.locks.error).toContain('PostgreSQL 14');
    const mysql=fixture('mysql');
    mysql.executeQuery.mockResolvedValueOnce(result([{db:req.database,server_version:'8.4',monitoring:1}]))
      .mockResolvedValueOnce(result([{enabled_count:'2'}]));
    const partial=await mysql.read();
    expect(partial.queries.error).toContain('未启用');
    expect(partial.transactions.error).toBeUndefined();
    expect(mysql.executeQuery.mock.calls.map(([sql])=>sql)).not.toContain(activityQueries.mysql.queries);
  });
  it('目标库不符、旧版 MySQL 或非目标驱动停止读取',async()=>{
    const pg=fixture();
    pg.executeQuery.mockResolvedValueOnce(result([{...context,db:'different'}]));
    await expect(pg.read()).rejects.toThrow(/目标库/);
    expect(pg.executeQuery).toHaveBeenCalledOnce();
    const mysql=fixture('mysql');
    mysql.executeQuery.mockResolvedValueOnce(result([{db:req.database,server_version:'5.7'}]));
    await expect(mysql.read()).rejects.toThrow(/MySQL 8/);
    expect(mysql.executeQuery).toHaveBeenCalledOnce();
    const other=fixture('sqlite');
    await expect(other.read()).rejects.toThrow(/仅支持/);
    expect(other.executeQuery).not.toHaveBeenCalled();
  });
  it('关闭、锁屏和重新连接都会停止采样',async()=>{
    const cancelled=fixture();
    await expect(cancelled.read(req,AbortSignal.abort())).rejects.toThrow(/取消/);
    expect(cancelled.executeQuery).not.toHaveBeenCalled();
    const locked=fixture();
    locked.check.mockImplementationOnce(()=>{}).mockImplementationOnce(()=>{ throw Error('locked'); });
    await expect(locked.read()).rejects.toThrow(/locked/);
    expect(locked.executeQuery).toHaveBeenCalledOnce();
    const changed=fixture();
    changed.executeQuery.mockImplementationOnce(async()=>{
      changed.registry.getSqlAdapter=fixture().registry.getSqlAdapter;
      return result([context]);
    });
    await expect(changed.read()).rejects.toThrow(/更换/);
    expect(changed.executeQuery).toHaveBeenCalledOnce();
  });
});
