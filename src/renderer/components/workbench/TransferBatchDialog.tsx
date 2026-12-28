import React, {useEffect, useRef, useState} from 'react';
import {
  transferBatchLimit, type IoProgress, type TransferBatchPreview, type TransferBatchRequest,
  type TransferItem, type TransferReport, type TransferTable,
} from '../../../shared/types/transfer';
import { formatError } from '../../../shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input } from '../../design-system';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { TransferBatchAdd } from './TransferBatchAdd';

const statuses={committed:'已提交',failed:'失败',unknown:'提交结果未知',stopped:'已停止', 'not-run':'未执行'};
const stages={preview:'预检',write:'写入',commit:'提交',export:'导出'};

export function TransferReportExport({token}:{token:string}) {
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  async function save() {
    setBusy(true);
    setMessage('');
    try {
      if (await getApi().io.exportTransferReport(token)) setMessage('已导出校验记录。');
    } catch (error) { setMessage(formatError(error)); }
    finally { setBusy(false); }
  }
  return <>
    {message && <span className="text-xs break-all" role="status">{message}</span>}
    <Button busy={busy} title="JSON 仅含表名、范围类别、行数、状态和完成时间" onClick={save}>导出校验记录</Button>
  </>;
}

function Checks({report}:{report:TransferReport}) {
  return <div className="space-y-2">
    <div className="overflow-auto">
      <table className="cbui-table" aria-label="传输结果">
        <thead><tr><th>源表 → 目标表</th><th>状态</th><th data-type="number">校验通过 / 预计行数</th></tr></thead>
        <tbody>{report.checks.map(c=><tr key={c.targetTable}>
          <td className="break-all">{c.sourceTable} → {c.targetTable}</td>
          <td className="whitespace-nowrap">{statuses[c.status]}</td>
          <td data-type="number">{c.verifiedRows ?? '—'} / {c.expectedRows}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <div className="cbui-row">
      <span className="mr-auto text-xs">{new Date(report.completedAt).toLocaleString('zh-CN')}</span>
      <TransferReportExport token={report.reportToken}/>
    </div>
  </div>;
}

interface Props {
  initial:TransferItem;
  sourcePath:string;
  targetPath:string;
  production:boolean;
  stale:boolean;
  onBack:()=>void;
  onClose:()=>void;
}

export function TransferBatchDialog({initial,sourcePath,targetPath,production,stale,onBack,onClose}:Props) {
  const [items,setItems]=useState([initial]);
  const [review,setReview]=useState<TransferBatchPreview>();
  const [report,setReport]=useState<TransferReport>();
  const [history,setHistory]=useState<TransferReport[]>([]);
  const [confirmed,setConfirmed]=useState<string[]>([]);
  const [progress,setProgress]=useState<IoProgress>();
  const [stopping,setStopping]=useState(false);
  const [error,setError]=useState('');
  const [uncertain,setUncertain]=useState(false);
  const [draft,setDraft]=useState(false);
  const active=useRef('');
  const summary=useRef<HTMLDivElement>(null);
  const tabs=useAppStore(s=>s.tabs);
  const refresh=useAppStore(s=>s.refreshSchema);
  const dirty=(item:TransferTable)=>tabs.some(tab=>tab.kind==='sql-table' && tab.dirty &&
    tab.connectionId===item.connectionId && tab.database===item.database && tab.table===item.table && tab.schema===item.schema);
  const pendingDraft=items.some(item=>dirty(item.source) || dirty(item.target));
  const editable=!review && !report && !history.length && !uncertain;
  const ready=!stale && !pendingDraft && !progress && !uncertain && !draft;
  const pending=report?.checks.filter(c=>c.status==='not-run') ?? [];
  const complete=items.every((item,i)=>confirmed[i]===item.target.table);
  const finish=()=>{
    if (active.current) return;
    if (report || history.length || uncertain) void refresh(initial.target.connectionId);
    onClose();
  };
  useEffect(()=>{summary.current?.focus();},[review,report,error]);
  useEffect(()=>{
    const io=getApi().io;
    const unsubscribe=io.onProgress(event=>{if (active.current===event.requestId) setProgress(event);});
    return ()=>{
      unsubscribe();
      const id=active.current;
      active.current='';
      if (id) void io.cancelJob(id).catch(()=>{});
    };
  },[]);

  async function submit() {
    if (active.current || !ready || (review && !complete)) return;
    const requestId=crypto.randomUUID();
    const request:TransferBatchRequest=review ? {action:'apply',token:review.token,confirmTables:confirmed,requestId}
      : report ? {action:'retry',reportToken:report.reportToken,requestId}
      : {action:'preview',items,requestId};
    active.current=requestId;
    setProgress({requestId,phase:review?'write':'preview',rows:0});
    setError('');
    try {
      const next=await getApi().io.transferBatch(request);
      if (active.current!==requestId) return;
      if (next.kind==='error') throw Error(next.message);
      const selected=report ? items.filter((_,i)=>report.checks[i].status==='not-run') : items;
      const checks=next.kind==='preview'?next.preview.tables:next.report.checks;
      if (checks.length!==selected.length || selected.some((item,i)=>
          item.target.table!==checks[i].targetTable || item.source.table!==checks[i].sourceTable)) throw Error('表清单已变化，请重新核对。');
      if (next.kind==='preview' && !review) {
        if (!next.preview.token || next.preview.tables.some((t,i)=>!Number.isSafeInteger(t.total) || t.total<=0 ||
          (selected[i].filter && t.total!==selected[i].filter?.totalRows) || !t.sample.length ||
          t.sample.some(row=>selected[i].mapping.some(m=>m.target!==null && !Object.hasOwn(row,m.target)))))
          throw Error('预检返回的范围或样本不完整，请重新核对。');
        if (report) setHistory([...history,report]);
        setItems(selected);
        setReport(undefined);
        setReview(next.preview);
      } else if (next.kind==='report' && review) {
        setReport(next.report);
        setReview(undefined);
      } else throw Error('传输状态无法确认，请回查目标表。');
      setConfirmed([]);
    } catch (reason) {
      if (active.current!==requestId) return;
      setError(review?'未收到完整的提交记录，请先回查目标表，勿直接重试。'+formatError(reason):formatError(reason));
      if (review) {setReview(undefined);setConfirmed([]);setUncertain(true);}
    } finally {
      if (active.current===requestId) {active.current='';setProgress(undefined);setStopping(false);}
    }
  }
  async function stop() {
    if (!active.current || stopping) return;
    setStopping(true);
    try { await getApi().io.cancelJob(active.current); }
    catch { setStopping(false);setError('停止请求未送达，请等待执行结果。'); }
  }

  return <Dialog open title="多表传输" width={800} onClose={finish} initialFocusRef={summary}>
    <DialogBody>
      <div className="space-y-3 text-[13px]">
        <div className="space-y-1 break-all" tabIndex={-1} ref={summary}>
          <p>来源　{sourcePath}</p>
          <p>目标　{targetPath}</p>
          <p className="text-xs text-[var(--cb-secondary)]">同一对库和 Schema，依次追加，每表独立提交。失败即停，已提交的表保留。</p>
        </div>
        {history.map((previous,i)=><details key={previous.reportToken}>
          <summary>第 {i+1} 次传输记录</summary><Checks report={previous}/>
        </details>)}
        {report ? <>
          {report.checks.every(c=>c.status==='committed') ? <Alert tone="success">本次各表已回读校验并提交。</Alert> :
            <Alert tone="warning">已停止后续传输。请回查失败或提交结果未知的目标表，核对主键、约束、触发器和源数据变化。仅未执行项可重新预检。</Alert>}
          <Checks report={report}/>
        </> : <>
          <Alert tone={review && production?'danger':'warning'}>
            {production && '生产环境 · '}预检逐表扫描源数据和目标主键，单表最多 10 万条源记录。仅检查完全相同的主键，类型转换和唯一约束仍可能引发冲突。
          </Alert>
          {items.map((item,i)=>{
            const table=review?.tables[i];
            return <div key={item.target.table} className="space-y-2 border-b border-[var(--cb-border)] pb-3">
              <div className="flex items-center gap-2">
                <strong className="min-w-0 flex-1 break-all">{i+1}. {item.source.table} → {item.target.table}</strong>
                <span>{item.filter?'匹配行':'整表'}{table && ' · '+table.total+' 行'}</span>
                {editable && i>0 && <Button size="sm" disabled={!!progress} onClick={()=>{
                  setItems(items.filter((_,index)=>index!==i));setError('');
                }}>移除</Button>}
              </div>
              {item.filter && <pre className="cbui-code max-h-24 overflow-auto">WHERE {item.filter.whereClause}</pre>}
              <details>
                <summary>字段映射{table && '与预览样本'}</summary>
                <div className="text-xs break-all">{item.mapping.map(m=><p key={m.source}>{m.source} → {m.target ?? '跳过'}</p>)}</div>
                {table && <pre className="cbui-code max-h-40 overflow-auto">{JSON.stringify(table.sample,null,2)}</pre>}
              </details>
              {review && production && <Field label={'确认第 '+(i+1)+' 张目标表名'}>
                <Input mono autoComplete="off" disabled={!!progress} value={confirmed[i] ?? ''} onChange={event=>{
                  const next=[...confirmed];next[i]=event.target.value;setConfirmed(next);
                }}/>
              </Field>}
            </div>;
          })}
          {editable && items.length<transferBatchLimit && <TransferBatchAdd items={items} disabled={!!progress || stale}
            onDraft={setDraft} onAdd={item=>{setItems([...items,item]);setDraft(false);setError('');}}/>}
          {review && !production && <label className="cbui-row">
            <input type="checkbox" checked={complete} disabled={!!progress}
              onChange={e=>setConfirmed(e.target.checked ? items.map(item=>item.target.table) : [])}/>
            确认逐表独立提交
          </label>}
        </>}
        {stale && <Alert tone="danger">连接或表已变化，请关闭并刷新后重新选择。</Alert>}
        {pendingDraft && <Alert tone="danger">请先处理源表或目标表中的未提交编辑。</Alert>}
        {error && <Alert tone="danger">{error}</Alert>}
      </div>
    </DialogBody>
    <DialogFooter>
      {progress ? <>
        <span role="status" className="mr-auto text-xs">
          第 {(progress.tableIndex ?? 0)+1} 张 · {stages[progress.phase]} {progress.rows} 行
        </span>
        <Button busy={stopping} onClick={stop}>{progress.phase==='commit'?'本表提交后停止':'停止批次'}</Button>
      </> : <>
        <Button onClick={finish}>关闭批次</Button>
        {editable && <Button onClick={onBack}>返回单表</Button>}
        {review && !history.length && <Button onClick={()=>{setReview(undefined);setConfirmed([]);}}>调整批次</Button>}
        {review ? <Button variant={production?'danger':'primary'} disabled={!ready || !complete} onClick={submit}>
          确认追加 {items.length} 张表
        </Button> : report ? pending.length>0 &&
          <Button variant="primary" disabled={!ready} onClick={submit}>重新预检 {pending.length} 张未执行表</Button> :
          editable && <Button variant="primary" disabled={!ready || items.length<2} onClick={submit}>预检批次</Button>}
      </>}
    </DialogFooter>
  </Dialog>;
}
