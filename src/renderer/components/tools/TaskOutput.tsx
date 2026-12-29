import {useLayoutEffect,useRef,useState,type ComponentType} from 'react';
import type {ScriptResponse,ScriptResult} from '../../../shared/types/pluginScript';
import {taskViews,type TaskPreview} from '../../../shared/types/pluginSnapshot';
import {toolRevision} from '../../../shared/utils/binlogAnalysis';
import {formatError} from '../../../shared/utils/formatters';
import {Alert,Button,Dialog,DialogBody,DialogFooter,Select} from '../../design-system';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';
import {bindingRef} from './BindingControls';

interface Props {
  producer:string;
  response:Pick<ScriptResponse,'result'|'taskSource'>;
  render:ComponentType<{value:ScriptResult}>;
}

const cancel=(token:string)=>void getApi().plugins.revokeSnapshot(token).catch(()=>{});

/** The parent owns the task source. This component only holds its single-use preview. */
export function TaskOutput({producer,response,render:Output}:Props){
  const {result,taskSource}=response;
  const installed=useAppStore(s=>s.localTools);
  const views=taskViews(installed,producer,result.type);
  const [choice,select]=useState<{key:string;revision:string}>();
  const entry=views.find(v=>v.key===choice?.key && toolRevision(v.tool)===choice.revision);
  const [preview,setPreview]=useState<TaskPreview>();
  const [output,setOutput]=useState<ScriptResult>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const pending=useRef<string|undefined>(undefined);
  const generation=useRef(0);

  function invalidate(){
    generation.current++;
    if(pending.current)cancel(pending.current);
    pending.current=undefined;
  }
  function close(){
    invalidate();
    select(undefined);setPreview(undefined);setOutput(undefined);setBusy(false);setError('');
  }
  useLayoutEffect(()=>{
    if(!choice)return;
    if(!entry || !taskSource){close();return;}
    const epoch=++generation.current;
    setBusy(true);
    void getApi().plugins.previewTask({source:taskSource,tool:bindingRef(entry.tool),viewId:entry.view.id})
      .then(value=>{
        if(epoch!==generation.current)return cancel(value.token);
        pending.current=value.token;
        setPreview(value);setBusy(false);
      }).catch(err=>{
        if(epoch===generation.current){setBusy(false);setError(formatError(err));}
      });
    return invalidate;
  },[choice,taskSource,!!entry]);

  async function approve(){
    if(!preview || busy || !pending.current)return;
    const epoch=generation.current;
    setBusy(true);
    try{
      const next=await getApi().plugins.runSnapshot(pending.current);
      if(epoch===generation.current)setOutput(next);
    }catch(err){
      if(epoch===generation.current)setError(formatError(err));
    }finally{
      if(epoch===generation.current){pending.current=undefined;setBusy(false);setPreview(undefined);}
    }
  }
  if(!views.length)return <Output value={result}/>;
  if(!taskSource)return <>
    <p className="qs-none">任务视图只接收 64 KiB 以内的快照。请缩小输出或安装视图后重新运行。</p>
    <Output value={result}/>
  </>;
  if(entry && output)return <>
    <div className="flex flex-wrap items-center gap-2 mb-2">
      <Button size="sm" onClick={close} autoFocus>返回任务结果</Button>
      <strong className="break-all">{entry.view.label} · {entry.tool.name}</strong>
    </div>
    <Output value={output}/>
  </>;
  return <>
    <div className="mb-2 max-w-full w-52">
      <Select aria-label="任务结果视图" size="sm" value="" disabled={!!entry} onChange={e=>{
        const next=views.find(v=>v.key===e.target.value);
        if(next)select({key:next.key,revision:toolRevision(next.tool)});
      }}>
        <option value="" disabled>任务视图</option>
        {views.map(({key,view,tool})=><option value={key} key={key}>
          {view.label} · {tool.name} · {tool.author} · {tool.id}
        </option>)}
      </Select>
    </div>
    <Output value={result}/>
    {entry && <Dialog open title="核对任务结果" width={620} onClose={close}>
      <DialogBody>
        {error?<Alert tone="danger">{error}</Alert>:preview?<>
          <p className="break-all">{preview.target}</p>
          <p className="break-all">{preview.recipients[0]}</p>
          <p>将发送以下完整输出（{preview.bytes} 字节）。请检查是否包含密码或私人信息。</p>
          <pre className="qs-output max-h-64 overflow-auto" tabIndex={0}>{preview.text}</pre>
        </>:<p role="status">正在核对任务来源…</p>}
      </DialogBody>
      <DialogFooter>
        <Button onClick={close}>{error?'关闭':'取消'}</Button>
        {preview && <Button variant="primary" busy={busy} onClick={approve}>确认本次授权</Button>}
      </DialogFooter>
    </Dialog>}
  </>;
}
