import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import type {SqlBatch,SqlMergeObservation} from '../../../sdk/adapter';
import {ComparisonError,rowId} from '../../shared/utils/comparisonRows';
import {syncSelectionLimit,differenceTypes,type ComparedRow,type LargeComparisonRequest,
  type LargeComparisonResult,type SelectedSyncPreview} from '../../shared/types/rowComparison';
import type {TransferTable} from '../../shared/types/transfer';
import type {ConnectionRegistry} from '../drivers/registry';
import type {ComparisonData} from './largeComparison';
import type {IoJob} from './jobs';
import {tableReader} from './tableReader';
import {TransferReview} from './transferReview';
import {ProductionDeclined} from '../ipc/production';

type Counts={insert:number;update:number};
export type ApproveSelection=(table:TransferTable,counts:Counts)=>Promise<boolean>;
type Preview=Extract<LargeComparisonRequest,{action:'syncPreview'}>;
type Apply=Extract<LargeComparisonRequest,{action:'syncApply'}>;
type Row=SqlBatch[number];
type Change={request:SelectedSyncPreview['rows'][number];source:Row;before:Row|null;write:Row};
type Selection=Pick<Preview,'selected'|'fields'>;
type Plan=Selection & Counts & {approval:string;expiresAt:number};
type Check=()=>void;
const invalid='所选差异或字段无效，请重新选择。';
const drift='所选行的原值、主键或存在状态已变化，请重新对比。';
const pending='无法确认提交结果，请先重新对比目标表，勿直接重试。';
const unusable='含有无法无损同步的值或类型，请单独核实。';

function requireValid(condition:unknown,message=invalid):asserts condition {
  if (!condition) throw new ComparisonError(message);
}
function exact(row:Row,expected:Row,names:string[]) {
  return Object.keys(row).length===names.length && names.every(k=>Object.hasOwn(row,k) && row[k]===expected[k]);
}
const scalar=(v:unknown)=>v===null || typeof v==='boolean' ||
  (typeof v==='string' && !/[\0\ufffd\ud800-\udfff]/u.test(v)) ||
  (typeof v==='number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));
const sqlKey=(row:Row,keys:string[])=>JSON.stringify(keys.map(k=>String(row[k])));

// The only long-lived selection state is a list of per-report handles, field names and counts.
// Values stay in the encrypted comparison spool until a preview or an apply actually needs them.
export class SelectedSync {
  private readonly secret=randomBytes(32);
  private plan?:Plan;
  constructor(private readonly data:ComparisonData,private readonly registry:ConnectionRegistry,
    private readonly approve?:ApproveSelection) {}

  id(row:ComparedRow) {
    if (this.data.identities && row.status !== 'changed') return null;
    if (this.data.scope.sync.disabled || (row.status!=='left' && row.status!=='changed')) return null;
    return createHmac('sha256',this.secret).update(row.status).update(rowId(row.key,this.data.summary.keys)).digest('hex');
  }

  // The visible projection omits ignored columns. Source rechecks and locked
  // target reads always include them, even when the user only edits one field.
  private fullFields(side:'left'|'right') {
    const {summary:{keys,fields,ignored},identities}=this.data;
    const names=[...(identities?.[side] ?? []),...keys,...fields,...ignored];
    requireValid(new Set(names).size===names.length);
    return names;
  }

  private async resolve({selected,fields}:Selection,check:Check) {
    const {keys,fields:columns,ignored}=this.data.summary;
    const {identities}=this.data;
    const leftFields=this.fullFields('left');
    const all=this.fullFields('right');
    requireValid(Array.isArray(selected) && selected.length>0 && selected.length<=syncSelectionLimit &&
      selected.every(id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id)) && new Set(selected).size===selected.length);
    requireValid(Array.isArray(fields) && fields.length<=columns.length && new Set(fields).size===fields.length &&
      columns.filter(k=>fields.includes(k)).every((k,i)=>k===fields[i]) && fields.every(k=>columns.includes(k)));
    const wanted=new Set(selected), found=new Map<string,Change>();
    const normalized=new Set<string>();
    let bytes=0;
    for (const kind of ['left','changed'] as const) {
      if (identities && kind === 'left') continue;
      for await (const rows of this.data.spool.blocks(differenceTypes.indexOf(kind))) {
        check();
        for (const item of rows) {
          const id=this.id(item);
          if (!id || !wanted.has(id)) continue;
          const {left,right}=item;
          const insert=kind==='left';
          requireValid(left && !found.has(id) && (insert?!right:!!right) && item.status===kind);
          bytes+=Buffer.byteLength(JSON.stringify(item));
          requireValid(bytes<=8*1024*1024,'所选差异超过 8 MiB，请分批同步。');
          for (const row of right?[left,right]:[left]) {
            const expected = row===left ? leftFields : all;
            requireValid(Object.keys(row).length===expected.length &&
              expected.every(k=>Object.hasOwn(row,k) && scalar(row[k])),unusable);
          }
          requireValid(!right || keys.every(k=>left[k]===right[k]),drift);
          const key=sqlKey(left,keys);
          requireValid(!normalized.has(key),unusable);
          normalized.add(key);
          const changed=insert?all:fields.filter(k=>left[k]!==right![k]);
          requireValid(changed.length,'部分更新行没有勾选发生变化的列，请调整选择。');
          // Driver compares normalized bind values. Refuse a type-only difference that it would skip.
          requireValid(insert || changed.every(k=>left[k]===null || right![k]===null ||
            String(left[k])!==String(right![k])),unusable);
          const write=Object.fromEntries(all.map(k=>[k,insert || changed.includes(k)?left[k]:right![k]]));
          const request:Change['request']=insert
            ? {id,action:'insert',fields:changed,ignoredValues:Object.fromEntries(ignored.map(k=>[k,left[k]]))}
            : {id,action:'update',fields:changed};
          found.set(id,{request,source:left,before:right??null,write});
        }
      }
    }
    requireValid(found.size===wanted.size);
    return selected.map(id=>found.get(id)!);
  }

  private async verifySource(changes:Change[],job:IoJob,check:Check) {
    const {left,leftColumns,summary:{keys,leftRows}}=this.data;
    const names=this.fullFields('left');
    const expected=new Map(changes.map(c=>[sqlKey(c.source,keys),c.source]));
    const seen=new Set<string>();
    const read=tableReader(this.registry,left,leftColumns,undefined,'transfer');
    let scanned=0;
    await read(async rows=>{
      check();
      for (const row of rows) {
        const key=sqlKey(row,keys);
        const prior=expected.get(key);
        if (!prior) continue;
        requireValid(!seen.has(key) && exact(row,prior,names),drift);
        seen.add(key);
      }
      scanned+=rows.length;
      requireValid(scanned<=leftRows,drift);
      job.progress('preview',scanned,leftRows);
    },job.signal);
    check();
    requireValid(scanned===leftRows && seen.size===changes.length,drift);
  }

  private async merge(changes:Change[],preview:boolean,job:IoJob,check:Check) {
    const {right,summary}=this.data;
    const {database,table,schema}=right;
    const primary=this.data.identities?.right;
    const keys=primary ? [...primary] : [...summary.keys];
    const fields=this.fullFields('right');
    const mode=primary ? 'update' : 'upsert';
    const merge=this.registry.getSqlAdapter(right.connectionId).capabilities?.['sql.verified-merge'];
    requireValid(typeof merge==='function');
    const review=new TransferReview(mode,keys,fields);
    let current:Change[]|undefined,started=false,complete=false;
    const observe=async (entries:SqlMergeObservation[])=>{
      check();
      requireValid(current && entries.length===current.length);
      for (const [i,c] of current.entries()) {
        const entry=entries[i];
        requireValid(entry?.action===c.request.action && (c.before===null ? entry.before===null :
          entry.before && exact(entry.before,c.before,fields)),drift);
      }
      await review.observe(entries);
      current=undefined;
      check();
    };
    try {
      await merge({database,table,schema,keys,fields,mode,preview},async push=>{
        requireValid(!started);
        started=true;
        for (let i=0;i<changes.length;i+=128) {
          check();
          current=changes.slice(i,i+128);
          await review.batch(current.map(c=>structuredClone(c.write)),push);
          check();
          requireValid(!current);
          job.progress(preview?'preview':'write',Math.min(i+128,changes.length),changes.length);
        }
        review.finish(changes.length);
        if (!preview) job.progress('commit',changes.length,changes.length);
        complete=true;
      },observe,job.signal);
      requireValid(complete,preview?invalid:pending);
    } catch(error) {
      if (!preview && (complete || (error instanceof Error && error.message.startsWith('提交结果未知')))) {
        throw new ComparisonError(pending);
      }
      throw error;
    }
  }

  async run(input:Preview|Apply,job:IoJob,check:Check):Promise<LargeComparisonResult> {
    const last=this.plan;
    this.plan=undefined;
    try {
      check();
      const req=structuredClone(input);
      const {scope,right}=this.data;
      requireValid(!scope.sync.disabled,scope.sync.disabled);
      const production=scope.sync.production;
      const allowed=['action','requestId','token',...(req.action==='syncPreview'?
        ['selected','fields']:['approval','confirmTable'])];
      requireValid(Object.keys(req).every(k=>allowed.includes(k)));
      let selection:Selection;
      if (req.action==='syncApply') {
        requireValid(last && last.approval===req.approval && last.expiresAt>Date.now() && right.table===req.confirmTable,
          '确认已失效或目标表名不符，请重新对比。');
        const accepted=await this.approve?.(right,{insert:last.insert,update:last.update});
        check();
        requireValid(!production || accepted===true,'生产环境写入未确认。');
        requireValid(last.expiresAt>Date.now(),'预览已过期，请重新对比。');
        selection=last;
      } else selection=req;
      const changes=await this.resolve(selection,check);
      const insert=changes.filter(c=>c.request.action==='insert').length,update=changes.length-insert;
      if (req.action==='syncApply') requireValid(last && last.insert===insert && last.update===update,drift);
      check();
      await scope.recheck(job.signal);
      check();
      // Finish the source stream before borrowing the target, including when both tables share a session.
      await this.verifySource(changes,job,check);
      await scope.recheck(job.signal);
      check();
      if (req.action==='syncApply') requireValid(last && last.expiresAt>Date.now(),'预览已过期，请重新对比。');
      await this.merge(changes,req.action==='syncPreview',job,check);
      if (req.action==='syncApply') return {kind:'synced',insert,update};
      check();
      const approval=randomUUID(),expiresAt=Date.now()+300_000;
      this.plan={selected:[...req.selected],fields:[...req.fields],approval,expiresAt,insert,update};
      return {kind:'syncPreview',approval,expiresAt,production,insert,update,fields:req.fields,
        rows:changes.map(c=>c.request)};
    } catch(error) {
      job.signal.throwIfAborted();
      if (error instanceof ComparisonError) throw error;
      if (error instanceof ProductionDeclined) throw new ComparisonError('已取消生产环境写入。');
      throw new ComparisonError('同步未完成，请核对权限、字段类型、主键冲突及触发器，再重新对比。');
    }
  }
}
