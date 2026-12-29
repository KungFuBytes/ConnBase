import type {ConnectionConfig} from '../../shared/types/connection';
import {isProduction} from '../../shared/utils/production';
import {isDestructiveSql,isSqlDb} from '../../shared/utils/sqlUtils';
import {parseDml} from './dmlStatement';
import {needsRoutineReview} from '../../../sdk/readOnlySql';
export class ProductionDeclined extends Error {}

export interface WriteTarget {
  database?:string;
  table?:string;
  sql?:string;
  action:string;
  unscoped?:boolean;
}

export function needsProductionReview(config:ConnectionConfig,database?:string,sql?:string) {
  if (!isProduction(config)) return false;
  if (sql===undefined) return isProduction(config,database);
  if (typeof sql!=='string' || !isSqlDb(config.type)) throw Error('查询参数无效。');
  if (!isDestructiveSql(sql,config.type)) return needsRoutineReview(sql,config.type);
  if (!database || isProduction(config,database)) return true;
  // Only a proven single-table DML operation can bypass the dialog outside the protected database.
  // Arbitrary SQL can switch databases or qualify another target.
  // SQLite labels are display names, not evidence of which file a statement touches.
  // An INSERT input preview does not prove the effects of defaults or triggers.
  if (config.type==='mysql'||config.type==='postgresql') {
    try {
      const {kind}=parseDml({database,sql,params:[],connectionId:config.id,requestId:'scope'},config.type,'scope');
      return kind==='INSERT';
    } catch {return true;}
  }
  return true;
}

export async function approveSqlWrite(current:()=>{config:ConnectionConfig},target:WriteTarget,
  ask:(detail:string)=>Promise<boolean>) {
  const session=current();
  const {config}=session;
  const {database,table,action,sql}=target;
  if (!needsProductionReview(config,target.unscoped?undefined:database,sql)) return false;
  const clean=(value:unknown)=>typeof value==='string'
    ? value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'�').slice(0,180) : '';
  const scope=[clean(config.name),clean(database)||'默认库',clean(table)].filter(Boolean).join(' / ');
  const detail=action+' · '+scope+
    (target.unscoped || !isProduction(config,database) ? '\n无法排除跨库写入，按生产操作确认。':'')+
    '\n请核对目标和变更范围。此确认仅对本次操作有效。';
  if (!await ask(detail)) throw new ProductionDeclined('已取消生产环境写入。');
  if (current()!==session) throw Error('连接已更换，请重新核对目标。');
  return true;
}
