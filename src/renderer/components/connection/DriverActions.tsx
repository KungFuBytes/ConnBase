import {useLayoutEffect,useRef,useState} from 'react';
import {v4 as uuid} from 'uuid';
import type {ConnectorPlugin} from '../../../shared/plugins/catalog';
import type {ConnectionConfig,DriverAction,DriverActionResponse,DriverField,DriverValue} from '../../../shared/types/connection';
import {actionVisible} from '../../../shared/utils/driverFields';
import {Alert,Button} from '../../design-system';
import {getApi} from '../../services/api';

interface Props {
  connector?:ConnectorPlugin;
  form:ConnectionConfig;
  mode:'create'|'edit';
  blocked:boolean;
  incomplete:boolean;
  enabled:boolean;
  payload:()=>ConnectionConfig;
  start:()=>void;
  apply:(changes:Record<string,DriverValue>)=>void;
  close:()=>void;
}

function display(field:DriverField,value?:DriverValue) {
  if(value===undefined)return '未设置';
  if(field.type==='boolean')return value?'是':'否';
  if(field.type==='radio' || field.type==='select')return field.options.find(o=>o.value===value)?.label??String(value);
  return String(value);
}

/** Keep proposals separate from the editable draft. A new draft invalidates both pending and delivered results. */
export function useDriverActions({connector,form,mode,enabled,blocked,incomplete,payload,start,apply,close}:Props) {
  const job=useRef<string|undefined>(undefined);
  const [running,setRunning]=useState<DriverAction>();
  const [response,setResponse]=useState<DriverActionResponse>();
  const clear=()=>{
    const id=job.current;
    job.current=undefined;
    if(id)void getApi().connections.cancelFormAction(id).catch(()=>{});
  };
  useLayoutEffect(()=>{
    setRunning(undefined);
    setResponse(undefined);
    return clear;
  },[form,mode,enabled,blocked,connector]);
  const actions=connector?.profile.actions?.filter(a=>actionVisible(a,mode))??[];
  if(!actions.length || !connector)return {busy:false,controls:null};
  const cancel=()=>{
    clear();
    setRunning(undefined);
    setResponse({success:false,message:'已取消操作，原参数保持不变。'});
  };
  const run=async(action:DriverAction)=>{
    if(job.current || !enabled || blocked || (incomplete && action.requiresValidForm!==false))return;
    const requestId=job.current=uuid();
    setRunning(action);
    setResponse(undefined);
    start();
    try {
      const result=await getApi().connections.formAction(payload(),{id:action.id,mode,requestId,version:connector.version});
      if(job.current!==requestId)return;
      if(result.success && action.closeOnSuccess){close();return;}
      setResponse(result);
    } catch {
      if(job.current===requestId)setResponse({success:false,message:'操作未完成，请检查连接器和工作区状态。'});
    } finally {
      if(job.current===requestId){job.current=undefined;setRunning(undefined);}
    }
  };
  const changes=response?.success?response.fieldValues:undefined;
  const fields=connector.profile.fields?.filter(f=>changes && Object.hasOwn(changes,f.key))??[];
  const controls=<fieldset className="grid min-w-0 gap-2" aria-label="连接器操作">
    <div className="flex flex-wrap items-center gap-2">
      {actions.map(a=><Button key={a.id} size="sm" variant={a.variant} busy={running?.id===a.id}
        className="min-w-0 max-w-full" title={a.label}
        disabled={!enabled || blocked || !!running || !!changes || (incomplete && a.requiresValidForm!==false)}
        onClick={()=>run(a)}>
        <span className="truncate">{a.label}</span>{a.closeOnSuccess?'（完成后关闭，不保存）':''}
      </Button>)}
      {running && <Button size="sm" onClick={cancel}>取消操作</Button>}
    </div>
    {response && <Alert tone={response.success?changes?'info':'success':'danger'}>
      <div className="grid min-w-0 gap-2 break-all">
        <span>{response.message || (changes?'请核对以下参数':'操作完成')}</span>
        {changes && <>
          <dl className="grid max-h-40 gap-2 overflow-auto">
            {fields.map(f=><div key={f.key} className="grid min-w-0 gap-1 sm:grid-cols-3">
              <dt>{f.label}</dt>
              <dd className="whitespace-pre-wrap text-[var(--cb-secondary)]">原值 {display(f,form.driverOptions?.[f.key])}</dd>
              <dd className="whitespace-pre-wrap">新值 {display(f,changes[f.key])}</dd>
            </div>)}
          </dl>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" onClick={()=>apply(changes)}>应用到表单</Button>
            <Button size="sm" onClick={()=>setResponse(undefined)}>放弃更改</Button>
            <span>应用后仍需保存连接</span>
          </div>
        </>}
      </div>
    </Alert>}
  </fieldset>;
  return {busy:!!running || !!changes,controls};
}
