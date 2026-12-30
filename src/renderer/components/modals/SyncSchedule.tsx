import React,{useEffect,useState} from 'react';
import type {SchedulePause,SyncScheduleStatus} from '../../../shared/types/sync';
import {objectLabel} from './S3Fields';
import {scopeSummary} from './ScopeEditor';
import {formatError} from '../../../shared/utils/formatters';
import {Alert,Button} from '../../design-system';
import {getApi,isElectronAvailable} from '../../services/api';

export function intervalName(minutes:number){
  return minutes===1440?'每天':minutes===60?'每小时':minutes===360?'每 6 小时':'每 '+minutes+' 分钟';
}

export function useSyncSchedule(){
  const [job,setJob]=useState<SyncScheduleStatus|null>(null);
  const [failed,setFailed]=useState(false);
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    if(!isElectronAvailable())return;
    const api=getApi().workspace;
    let version=0;
    const refresh=async()=>{
      const current=++version;
      try{
        const value=await api.syncStatus();
        if(version===current){setJob(value);setFailed(false);}
      }catch{if(version===current){setJob(null);setFailed(true);}}
    };
    const off=api.onSyncChanged(refresh);
    void refresh();
    return ()=>{version++;off();};
  },[attempt]);
  return {job,failed,refresh:()=>retry(n=>n+1)};
}

const reasons:Record<SchedulePause,string>={
  restored:'本机已恢复快照。请先检查新内容和目标地址，再重新设置定时上传。',
  remote:'远端版本、文件或 ETag 无法核实。请先恢复并核对远端快照，或改用新地址。',
  verify:'无法确认上次上传结果。请先下载并核对远端快照，再重新设置定时上传。',
  credentials:'凭据无法读取或 远端拒绝访问。请核对账户权限、访问密钥或应用密码和同步口令，重新设置定时上传。',
  scope:'所选条目已变化、登录凭据已更改或范围为空，请重新选择上传内容。',
  snapshot:'无法生成快照。请检查工作台和收藏 SQL 的内容与大小。',
};
const time=(value:number)=>new Date(value).toLocaleString(undefined,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});

export function ScheduleInfo({job,disabled}:{job:SyncScheduleStatus;disabled:boolean}){
  const [removing,setRemoving]=useState(false);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState('');
  const [result,setResult]=useState('');
  useEffect(()=>{if(job.running)setResult('');},[job.running]);
  const handle=async(remove:boolean)=>{
    setError('');setResult('');
    try{
      const api=getApi().workspace;
      if(remove){
        setSaving(true);
        await api.syncRemove(job.id);
      }else{
        const state=await api.syncCheck(job.id);
        if(state==='uploaded')setResult('已上传并核对。');
        if(state==='unchanged')setResult('内容没有变化，已跳过上传。');
        if(state==='deferred')setResult('本次未上传，请稍后再试。');
      }
    }catch(e){setError(formatError(e));}
    finally{setSaving(false);}
  };
  return <section aria-label="当前定时上传" className="mb-3 space-y-1.5 border-b border-[var(--cb-border)] pb-3 text-[length:var(--cb-font-sm)] leading-normal">
    <div className="flex flex-wrap items-center gap-2">
      <strong className="mr-auto">{job.paused?'定时上传已暂停':job.running?'正在检查快照':'定时上传'} · {job.kind==='s3'?'S3':'WebDAV'} · {intervalName(job.minutes)}</strong>
      {removing?<><Button size="sm" disabled={saving} onClick={()=>setRemoving(false)}>保留任务</Button>
        <Button size="sm" variant="danger" busy={saving} onClick={()=>void handle(true)}>确认关闭</Button></>:<>
        {!job.paused&&<Button size="sm" disabled={disabled} busy={job.running} onClick={()=>void handle(false)}>立即检查</Button>}
        <Button size="sm" variant="ghost" disabled={disabled} onClick={()=>setRemoving(true)}>关闭定时上传</Button></>}
    </div>
    <div className="max-h-16 overflow-auto break-all select-text" dir="ltr">{job.kind==='s3'?objectLabel(job.location):job.location}</div>
    <p className="text-[var(--cb-secondary)]">{scopeSummary(job.scope)}{job.scope.pins?'':' · 不含固定对象'} · 上次上传 {time(job.lastUpload)}
      {!job.paused&&!job.running&&' · 下次检查 '+time(job.nextCheck)}</p>
    {removing?<Alert tone="warning">确认后停止定时上传并移除任务保存的访问凭据和同步口令。单独保存的配置不受影响。远端文件保留。</Alert>:
      job.paused?<Alert tone="warning">{reasons[job.paused]}</Alert>:
      job.retry?<Alert tone="warning">读取失败，请核对网络、证书和账户权限。下次检查会重试。</Alert>:
      !job.running&&result&&<p role="status">{result}</p>}
    {error&&<Alert tone="danger">{error}</Alert>}
  </section>;
}
