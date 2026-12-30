import { describe, expect, it } from 'vitest';
import { applyVerifiedDdl, prepareDdl } from '../plugins/workbenches/data/src/main/ipc/tableDdl';
import { buildDDLStatements } from '../src/shared/utils/sqlUtils';
import type { ColumnDraft, DDLChangeRequest } from '../src/shared/types/database';

describe('SQLite designer', () => {
  const col: ColumnDraft = {name:'label', originalName:'label', type:'TEXT', nullable:true, defaultValue:null, primaryKey:false, status:'modified'};
  const req = (columns:ColumnDraft[]): DDLChangeRequest => ({connectionId:'c',table:'t',database:'main',columns});
  const adapter = {
    applyDDL: async () => ({success:true,statements:['ALTER TABLE t RENAME COLUMN label TO title']}),
    getTableStructure: async () => ({columns:[col]}),
    previewDDL: (draft: DDLChangeRequest) => buildDDLStatements({...draft,dialect:'sqlite'}),
  };
  const registry = {getSession: () => ({config:{type:'sqlite'}}), getSqlAdapter: () => adapter} as unknown as Parameters<typeof prepareDdl>[0];
  it('accepts a pure rename and rejects combined rename, type change, and unrelated add', async () => {
    const renamed = {...col, name:'title'};
    expect((await prepareDdl(registry,req([renamed]))).statements).toEqual(['ALTER TABLE main."t" RENAME COLUMN "label" TO "title"']);
    await expect(prepareDdl(registry,req([{...renamed, type:'INTEGER'}, {...col,name:'extra',status:'added'}]))).rejects.toThrow(/重建/);
    expect(() => adapter.previewDDL(req([{...col,type:'INTEGER'}]))).toThrow(/重建/);
    await expect(prepareDdl(registry,req([{...col, status:'existing'}]))).rejects.toThrow(/没有可执行/);
  });
  it('does not announce success if the driver reports a rename but the original column still exists',async()=>{
    const result=await applyVerifiedDdl(registry,req([{...col,name:'title'}]));
    expect(result).toMatchObject({success:false,error:expect.stringContaining('回读')});
  });
});
