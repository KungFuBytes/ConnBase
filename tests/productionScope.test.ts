import {describe,it,expect,vi} from 'vitest';
import {isProduction,validProductionList} from '../src/shared/utils/production';
import {sessionConfig} from '../src/main/drivers/driverCredentials';
import {approveSqlWrite, needsProductionReview} from '../src/main/ipc/production';
import type {ConnectionConfig} from '../src/shared/types/connection';

const config = {type:'mysql',name:'testing',env:'dev',productionDatabases:['billing','orders']} as ConnectionConfig;

it('protects the single SQLite target even after the live session drops the local file path',()=>{
  const saved={...config,type:'sqlite' as const,filePath:'C:/local/prices.sqlite',productionDatabases:['prices.sqlite'],
    ssl:{enabled:false,rejectUnauthorized:true}};
  const live=sessionConfig(saved);
  expect(live.filePath).toBeUndefined();
  expect(isProduction(live,'main')).toBe(true);
  expect(isProduction(live,'prices.sqlite')).toBe(true);
  expect(isProduction({...live,productionDatabases:[]},'main')).toBe(false);
});
describe('指定库生产写入保护',()=>{
  it('本地表达式预览不扩大生产审批的例外范围',()=>{
    for(const type of ['mysql','postgresql'] as const) {
      const name=type==='mysql'?'stock':'public.stock';
      for(const rhs of ['qty+2','ABS(qty)','COALESCE(qty, 0)']) {
        expect(needsProductionReview({...config,type},'scratch','UPDATE '+name+' SET qty='+rhs+' WHERE id=1')).toBe(true);
      }
      expect(needsProductionReview({...config,type},'scratch','UPDATE '+name+' SET qty=2 WHERE id=1')).toBe(false);
    }
  });
  it('新增预览能力不扩大未经确认的写入范围，SQLite 的显示名不能证明实际目标',()=>{
    for (const type of ['mysql','postgresql','sqlite'] as const) {
      const target=type==='postgresql'?'public.items':'items';
      expect(needsProductionReview({...config,type},'scratch','INSERT INTO '+target+' (id) VALUES (1)')).toBe(true);
    }
    for (const db of ['main','memory','other.sqlite']) {
      expect(needsProductionReview({...config,type:'sqlite'},db,'UPDATE items SET id=1')).toBe(true);
    }
  });
  it('保护默认未知库和完整匹配项，拒绝歧义设置',()=>{
    expect(isProduction(config,'BillING')).toBe(true);
    expect(isProduction(config,'billing_tmp')).toBe(false);
    expect(isProduction(config)).toBe(true);
    expect(isProduction({...config,env:'prod'},'scratch')).toBe(true);
    for(const input of [null,'a',[],['a',2],['db','DB'],[' db'],['a\nb'],['*']]) expect(validProductionList(input)).toBe(false);
    expect(validProductionList(['生产库','db.with.dots'])).toBe(true);
  });
  it('读取无需审批，跨库、多语句和无法确定目标的写入一律确认',()=>{
    const check=(sql:string,database='scratch')=>needsProductionReview(config,database,sql);
    expect(check('SELECT 1','billing')).toBe(false);
    expect(check('DELETE FROM items WHERE id=1')).toBe(false);
    expect(check('DELETE FROM items WHERE id=1','billing')).toBe(true);
    expect(check('DELETE FROM billing.items WHERE id=1')).toBe(true);
    expect(check('USE billing; UPDATE items SET v=1')).toBe(true);
    expect(check('CALL do_work()')).toBe(true);
    const pg={...config,type:'postgresql'};
    expect(needsProductionReview(pg,'billing','SELECT public.recalculate()')).toBe(true);
    expect(needsProductionReview(pg,'billing','SELECT recalculate()')).toBe(true);
    expect(needsProductionReview(pg,'billing','SELECT COUNT(*) FROM items')).toBe(false);
    expect(needsProductionReview(config,'billing')).toBe(true);
    expect(needsProductionReview(config,'scratch')).toBe(false);
  });
  it('取消、锁屏、连接切换时拒绝，审批内容不携带 SQL 与字段值',async()=>{
    const session={config};
    const current=vi.fn(()=>session);
    const confirm=vi.fn(async (_detail:string)=>false);
    const request={database:'billing',action:'执行查询',sql:"UPDATE t SET label='hidden-data'"};
    await expect(approveSqlWrite(current,request,confirm)).rejects.toThrow(/取消/);
    expect(confirm.mock.calls[0][0]).not.toMatch(/hidden-data/);
    confirm.mockResolvedValue(true);
    await approveSqlWrite(current,request,confirm);
    current.mockReturnValueOnce(session).mockReturnValueOnce({...session});
    await expect(approveSqlWrite(current,request,confirm)).rejects.toThrow(/更换/);
    current.mockImplementationOnce(()=>session).mockImplementationOnce(()=>{throw Error('已锁定');});
    await expect(approveSqlWrite(current,request,confirm)).rejects.toThrow(/锁定/);
  });
});
