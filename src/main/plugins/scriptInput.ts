import type { ScriptInput, ScriptEvent } from '../../shared/types/pluginScript';
import { scriptLimits } from '../../shared/types/pluginScript';
import type { ScriptProfile,ToolView } from '../../shared/types/localTools';
import {validResult} from './scriptRunner';
import { isRecord, requireValid } from '../tools/localToolPackage';

export function checkViewInput(view:ToolView,text:string){
  if(view.slot!=='task')return;
  const message='任务视图输入须与声明的来源和输出类型一致';
  let body:unknown;
  try{body=JSON.parse(text);}catch{throw Error(message);}
  requireValid(isRecord(body) && Object.keys(body).length===3 && body.kind==='task' &&
    body.source===view.source && validResult(body.result) && body.result.type===view.output,message);
}

/** One whitelist for real MySQL event pages and SDK input fixtures. Never spread a raw row. */
export function scriptInput(profile: ScriptProfile, text: unknown, events?: unknown): ScriptInput {
  requireValid(typeof text === 'string' && Buffer.byteLength(text) <= scriptLimits.maxTextBytes,'文本不能超过 64 KiB');
  if (profile === 'extension') {
    requireValid(events === undefined,'独立工具不能访问 Binlog');
    return {text};
  }
  requireValid(profile === 'mysql-binlog' && Array.isArray(events) && events.length <= 500,'需要提供最多 500 条事件');
  return {text,events:events.map((event): ScriptEvent => {
    requireValid(isRecord(event),'无效事件');
    const {position,endPosition,serverId,eventType,operation,database,table}=event;
    requireValid(typeof position === 'number' && typeof endPosition === 'number' && typeof serverId === 'number' &&
      [position,endPosition,serverId].every(n => Number.isSafeInteger(n) && n >= 0) &&
      typeof eventType === 'string', '请检查事件位置、服务编号和类型');
    const row: ScriptEvent = {position,endPosition,serverId,eventType};
    if (operation === 'INSERT' || operation === 'UPDATE' || operation === 'DELETE') row.operation=operation;
    if (typeof database === 'string') row.database=database;
    if (typeof table === 'string') row.table=table;
    return row;
  })};
}
