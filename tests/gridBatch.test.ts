import { describe, expect, it, vi } from 'vitest';
import type { ColumnMeta, TableDataResponse } from '../src/shared/types/database';
import { batchLimit, batchValue, previewBatch, submitBatch } from '../plugins/workbenches/data/src/renderer/components/workbench/gridBatch';

const columns: ColumnMeta[] = ['tenant','id','status','note'].map((name, i) =>
  ({name,type:'TEXT',nullable:i===3,primaryKey:i<2,defaultValue:null}));
const rows = [
  {tenant:'A',id:0,status:'draft',note:null},
  {tenant:'B',id:0,status:'done',note:null},
  {tenant:'B',id:1,status:'draft',note:'normal'},
];
const response: TableDataResponse = { columns, rows, totalRows:3, page:1, pageSize:batchLimit+1, durationMs:1, executedSql:'' };
const target = { connectionId:'s', database:'main', table:'orders' };
const input = { target, columns, where:'id < 2', total:3, field:'status', value:'done' };
function fixture() {
  const getTableData = vi.fn(async () => response);
  const applyMutations = vi.fn(async () => ({success:true,affectedRows:2,executedStatements:[]}));
  return {getTableData,applyMutations};
}

describe('按条件批改', () => {
  it('仅读取有界范围，复核整组复合主键与原值，排除已相同记录，不发送筛选 SQL', async () => {
    const sql = fixture();
    const plan = await previewBatch(sql,input);
    expect(plan.mutations).toHaveLength(2);
    expect(sql.getTableData).toHaveBeenCalledWith({ ...target,page:1,pageSize:batchLimit+1,whereClause:input.where });
    expect(sql.applyMutations).not.toHaveBeenCalled();
    sql.getTableData.mockResolvedValueOnce({...response,rows:[...rows].reverse()});
    await submitBatch(sql,plan,()=>true);
    expect(sql.applyMutations).toHaveBeenCalledTimes(1);
    expect(sql.applyMutations).toHaveBeenCalledWith({...target, mutations:[
      {type:'update',primaryKeys:{tenant:'A',id:0},originalValues:{status:'draft'},changes:{status:'done'}},
      {type:'update',primaryKeys:{tenant:'B',id:1},originalValues:{status:'draft'},changes:{status:'done'}},
    ]});
  });

  it('拒绝空条件、空结果、超限、主键、未知列与不可空列写入 NULL', async () => {
    const sql = fixture();
    for (const patch of [{where:'  '},{total:0},{total:batchLimit+1},{field:'id'},{field:'missing'},{value:null}]) {
      await expect(previewBatch(sql,{...input,...patch})).rejects.toThrow();
    }
    expect(sql.getTableData).not.toHaveBeenCalled();
  });

  it('复核时遇到同量换行、原值变化、缺键、只读、行数或结构变化都不写入', async () => {
    const sql = fixture();
    const plan = await previewBatch(sql,input);
    for (const patch of [
      {totalRows:1},{rows:rows.slice(1)},{mutationReadOnlyReason:'只读'},
      {columns:columns.map(c=>({...c,type:'blob'}))},
      ...[{tenant:'C'},{status:'other'},{status:undefined},{status:new Date()},{id:undefined},{id:1},
        {id:Number.MAX_SAFE_INTEGER+1}].map(change=>({rows:[rows[0],{...rows[1],...change},rows[2]]})),
    ]) {
      sql.getTableData.mockResolvedValueOnce({...response,...patch} as TableDataResponse);
      await expect(submitBatch(sql,plan,()=>true)).rejects.toThrow();
    }
    expect(sql.applyMutations).not.toHaveBeenCalled();
  });

  it('关闭或锁屏发生在复核读取期间不得继续提交，影响数量不符不得报成功', async () => {
    const sql = fixture();
    const plan = await previewBatch(sql,input);
    let current = true;
    sql.getTableData.mockImplementationOnce(async () => { current=false; return response; });
    await expect(submitBatch(sql,plan,()=>current)).rejects.toThrow();
    expect(sql.applyMutations).not.toHaveBeenCalled();
    sql.applyMutations.mockResolvedValueOnce({success:true,affectedRows:1,executedStatements:[]});
    await expect(submitBatch(sql,plan,()=>true)).rejects.toThrow(/影响行数/);
  });

  it('区分原始文本、空文本、整数、布尔值及 SQL NULL，长编号不作数值推断', () => {
    expect(batchValue('text','00123')).toBe('00123');
    expect(batchValue('text','NULL')).toBe('NULL');
    expect(batchValue('empty','')).toBe('');
    expect(batchValue('null','')).toBeNull();
    expect(batchValue('integer','-5')).toBe(-5);
    expect(batchValue('false','')).toBe(false);
    for (const raw of ['01','', '1.5', '10000000000000001']) expect(()=>batchValue('integer',raw)).toThrow();
    expect(()=>batchValue('text','')).toThrow();
  });
});
