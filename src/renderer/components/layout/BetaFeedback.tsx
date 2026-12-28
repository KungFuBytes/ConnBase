import { Button } from '../../design-system';
import React, {useEffect,useRef,useState} from 'react';
import {MessageSquareText, X} from 'lucide-react';
import {version} from '../../../../package.json';
import {getApi} from '../../services/api';

const milestones=['下载安装','找到并安装插件','测试连接','使用 SSH 隧道','执行 SQL','读取 Binlog','定位日志事件','AI 分析','历史恢复','其他'];
const control='w-full rounded-md border border-[var(--cb-border-strong)] bg-[var(--cb-input)] px-3 py-2 text-[var(--cb-text)]';

export function BetaFeedback() {
  const dialog=useRef<HTMLDialogElement>(null);
  const [step,setStep]=useState('');
  const [outcome,setOutcome]=useState('');
  const [notes,setNotes]=useState('');
  const [message,setMessage]=useState('');
  const [review,setReview]=useState(false);
  const [busy,setBusy]=useState(false);
  const content=['ConnBase '+version+' 内测反馈','任务结果　'+outcome,'首次遇到困难　'+step,
    ...(notes.trim()?['补充说明',notes.trim()]:[])].join('\n');
  const submit=async(save:boolean)=>{
    if(busy)return;
    setBusy(true);
    setMessage('');
    try{
      if(save){
        const written=await getApi().window.saveFeedback(content);
        if(written)setMessage('已保存到本机。请自行将文件交给邀请你试用的人。');
      }else{
        await navigator.clipboard.writeText(content);
        setMessage('已复制，请粘贴给邀请你试用的人。');
      }
    } catch {
      setMessage(save?'保存失败，请检查目录写入权限，或改用复制。':'未能访问剪贴板，请手动复制预览内容或保存文件。');
    }finally{setBusy(false);}
  };
  // Keep in-progress feedback in this window only. Never collect credentials, schema, SQL or logs.
  return <>
    <button type="button" className="flex items-center gap-1 hover:underline" onClick={()=>{
      setReview(false);setMessage('');dialog.current?.showModal();
    }}><MessageSquareText size={13}/>内测反馈</button>
    <dialog ref={dialog} aria-labelledby="feedback-title" onKeyDown={e=>e.stopPropagation()}
      className="m-auto w-[460px] max-w-[90vw] max-h-[85vh] rounded-xl border border-[var(--cb-border-strong)] bg-[var(--cb-panel)] text-[var(--cb-text)] text-xs p-5 shadow-xl backdrop:bg-black/45 select-text">
      <header className="flex items-center justify-between">
        <h2 id="feedback-title" className="text-base font-semibold">{review?'核对反馈内容':'内测反馈'}</h2>
        <button type="button" aria-label="关闭反馈" className="p-1" onClick={()=>dialog.current?.close()}><X size={16}/></button>
      </header>
      <p className="mt-2 mb-4 leading-5 text-[var(--cb-secondary)]">仅复制或保存到本机，由你决定是否分享。请勿填写账号、密钥、连接地址或原始数据。</p>
      {review ? <>
        <pre className="p-3 max-h-[38vh] overflow-auto whitespace-pre-wrap break-words bg-[var(--cb-sidebar)] rounded-md">{content}</pre>
        <p role="status" className="pt-2 min-h-8">{message}</p>
        <div className="flex gap-2 justify-end">
          <Button disabled={busy} onClick={()=>{setReview(false);setMessage('');}}>返回修改</Button>
          <Button disabled={busy} onClick={()=>void submit(true)}>保存为文本</Button>
          <Button variant="primary" disabled={busy} onClick={()=>void submit(false)}>复制反馈</Button>
        </div>
      </> : <form className="space-y-3" onSubmit={e=>{e.preventDefault();setReview(true);}}>
        <label className="block">任务结果（必填）
          <select className={control+' mt-1'} required value={outcome} onChange={e=>{
            const v=e.target.value;setOutcome(v);
            if(v!=='独立完成' && step==='没有遇到困难') setStep('');
          }}>
            <option value="">请选择</option>
            {['独立完成','获得帮助后完成','尚未完成'].map(v=><option key={v}>{v}</option>)}
          </select>
        </label>
        <label className="block">首次遇到困难的步骤（必填）
          <select className={control+' mt-1'} required value={step} onChange={e=>setStep(e.target.value)}>
            <option value="">请选择</option>
            {outcome==='独立完成' && <option>没有遇到困难</option>}
            {milestones.map(v=><option key={v}>{v}</option>)}
          </select>
        </label>
        <label className="block">补充说明（选填，最多 1000 字）
          <textarea className={control+' block mt-1'} rows={4} value={notes} maxLength={1000}
            placeholder="你做了什么？期望和实际结果有什么区别？" onChange={e=>setNotes(e.target.value)}/>
        </label>
        <div className="flex justify-end"><Button type="submit" variant="primary">预览反馈</Button></div>
      </form>}
    </dialog>
  </>;
}
