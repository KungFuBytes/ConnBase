import type {ConnectionRegistry} from '../drivers/registry';
import type {ColumnMeta} from '../../shared/types/database';
import type {TransferTable} from '../../shared/types/transfer';
import type {ComparisonSummary} from '../../shared/types/rowComparison';
import {isProduction} from '../../shared/utils/production';
import {ComparisonError} from '../../shared/utils/comparisonRows';
import {inspectTable} from '../ipc/schemaPlan';

export type SyncScope={
  sync:ComparisonSummary['sync'];
  recheck:(signal:AbortSignal)=>Promise<void>;
};
const changed='连接、权限或表结构已变化，请重新对比。';

// Read-only comparison can still run on views or on a session that cannot prove its write scope.
export async function captureScope(registry:ConnectionRegistry,left:TransferTable,right:TransferTable,
    columns:ColumnMeta[][],excluded:string[],signal:AbortSignal):Promise<SyncScope> {
  const dest=registry.getSession(right.connectionId);
  const production=isProduction(dest.config,right.database);
  const disabled=(message:string):SyncScope=>({sync:{production,disabled:message},recheck:async()=>{
    throw new ComparisonError(message);
  }});
  if (dest.config.readOnly) return disabled('目标连接只读。');
  if (excluded.length) return disabled('两表有未参与对比的字段，无法完整核对原值。');
  if (!columns[0].some(c=>!c.primaryKey)) return disabled('仅有主键，没有可同步的普通列。');
  const src=registry.getSqlAdapter(left.connectionId),dst=registry.getSqlAdapter(right.connectionId);
  if (typeof dst.capabilities?.['sql.verified-merge']!=='function' ||
      typeof src.capabilities?.['sql.schema-session']!=='function' ||
      typeof dst.capabilities?.['sql.schema-session']!=='function' ||
      (dest.config.type==='sqlite' && src.capabilities?.['sql.committed-stream']!==true)) {
    return disabled('请更新两端连接器，以核对表身份、已提交数据和目标原值。');
  }

  async function read(index:number,abort:AbortSignal) {
    const table=index===0?left:right;
    const fn=(index===0?src:dst).capabilities!['sql.schema-session']!;
    let stamp:string|undefined;
    const {database,schema,table:name}=table;
    abort.throwIfAborted();
    await fn({database,schema,table:name,write:false},async session=>{
      if (stamp) throw Error(changed);
      const snapshot=await inspectTable(session,table);
      const fields=snapshot.structure.columns;
      if (fields.length!==columns[index].length || fields.some((c,i)=>
        c.name!==columns[index][i].name || c.primaryKey!==columns[index][i].primaryKey)) throw Error(changed);
      stamp=snapshot.identity+snapshot.revision;
    },abort);
    abort.throwIfAborted();
    if (!stamp) throw Error(changed);
    return stamp;
  }
  try {
    const a=await read(0,signal),b=await read(1,signal);
    if (a.slice(0,64)===b.slice(0,64)) return disabled('两端指向同一张表。');
    return {sync:{production},async recheck(abort){
      try {
        if (registry.getSession(right.connectionId)!==dest || dest.config.readOnly ||
            isProduction(dest.config,right.database)!==production ||
            registry.getSqlAdapter(left.connectionId)!==src || registry.getSqlAdapter(right.connectionId)!==dst ||
            a!==await read(0,abort) || b!==await read(1,abort)) throw Error(changed);
      } catch {
        abort.throwIfAborted();
        throw new ComparisonError(changed);
      }
    }};
  } catch {
    signal.throwIfAborted();
    return disabled('无法验证两端基表身份，请检查权限、表类型及未提交事务。');
  }
}
