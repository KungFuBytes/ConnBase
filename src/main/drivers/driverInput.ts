import type {BaseAdapter} from '../../../sdk/adapter';
import type {ConnectorPlugin} from '../../shared/plugins/catalog';
import type {ConnectionConfig,ConnectionQuestion,DriverInputHost,DriverInputSpec} from '../../shared/types/connection';
import {containsCredential} from './connectionDiagnosis';

export type DesktopInput=(q:ConnectionQuestion,signal:AbortSignal)=>Promise<string|null>;
type Code='INPUT_REQUIRED'|'INPUT_CANCELLED'|'INPUT_TIMEOUT'|'INPUT_INVALID';
class InputFailure extends Error {
  constructor(readonly code:Code){super('连接验证未完成。');}
}
const invalid=()=>{throw new InputFailure('INPUT_INVALID');};
const record=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==='object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v)===Object.prototype || Object.getPrototypeOf(v)===null);

function question(raw:DriverInputSpec,config:ConnectionConfig,answers:string[]) {
  const safe=(value:unknown,max:number)=>typeof value==='string' && value.length<=max && !!value.trim() &&
    value.trim()===value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) && !containsCredential(value,config) &&
    !answers.some(answer=>value.includes(answer));
  if(!record(raw) || !['secret','text','choice','confirm'].includes(raw.kind) ||
    Object.keys(raw).some(k=>!['kind','prompt','title','choices','timeoutMs'].includes(k)) ||
    !safe(raw.prompt,300) || (raw.title!==undefined && !safe(raw.title,64)) ||
    (raw.timeoutMs!==undefined && (!Number.isSafeInteger(raw.timeoutMs) || raw.timeoutMs<1 || raw.timeoutMs>300000)))return invalid();
  if(raw.kind==='choice'){
    if(!Array.isArray(raw.choices) || !raw.choices.length || raw.choices.length>24 ||
      !raw.choices.every(o=>record(o) && Object.keys(o).length===2 && safe(o.label,80) && safe(o.value,128)) ||
      new Set(raw.choices.map(o=>o.value)).size!==raw.choices.length ||
      new Set(raw.choices.map(o=>o.label)).size!==raw.choices.length)return invalid();
  }else if(raw.choices!==undefined)return invalid();
  return structuredClone(raw);
}

function validateAnswer(spec:DriverInputSpec,value:unknown){
  if(value===null)throw new InputFailure('INPUT_CANCELLED');
  if(typeof value!=='string' || !value.trim() || value.length>512 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) ||
    (spec.kind==='confirm' && value!=='confirmed') ||
    (spec.kind==='choice' && !spec.choices.some(o=>o.value===value)))return invalid();
  return value;
}

// A driver may keep its host argument. Drop every callback (including references to credentials
// and the owner window) as soon as connect resolves, rejects, times out or is cancelled.
class InputHandle implements DriverInputHost {
  #ask?:DriverInputHost['requestInput'];
  constructor(ask:DriverInputHost['requestInput']){this.#ask=ask;}
  close(){this.#ask=undefined;}
  requestInput(spec:DriverInputSpec){
    if(this.#ask)return this.#ask(spec);
    const denied=Promise.reject<string>(new InputFailure('INPUT_REQUIRED'));
    void denied.catch(()=>{});
    return denied;
  }
}

export async function connectDriver(adapter:BaseAdapter,controller:AbortController,plugin:ConnectorPlugin,
  config:ConnectionConfig,intent:ConnectionQuestion['intent'],input:DesktopInput|undefined,check:()=>void){
  const signal=controller.signal;
  signal.throwIfAborted();
  let timer:ReturnType<typeof setTimeout>|undefined;
  let busy=false,closed=false,count=0;
  let failure:InputFailure|undefined;
  let rejectAttempt!:(e:InputFailure)=>void;
  const failed=new Promise<never>((_,reject)=>{rejectAttempt=reject;});
  const answers:string[]=[];
  const fail=(error:unknown)=>{
    if(failure || closed)return;
    failure=error instanceof InputFailure?error:new InputFailure('INPUT_INVALID');
    rejectAttempt(failure);
    controller.abort();
  };
  const cancel=()=>fail(new InputFailure('INPUT_CANCELLED'));
  const request=async(spec:DriverInputSpec)=>{
    if(busy || closed || ++count>8 || !plugin.profile.capabilities.includes('connection.input'))return invalid();
    if(!input)throw new InputFailure('INPUT_REQUIRED');
    check();
    const copy=question(spec,config,answers);
    const timeout=copy.timeoutMs??60000;
    const expiresAt=Date.now()+timeout;
    busy=true;
    timer=setTimeout(()=>fail(new InputFailure('INPUT_TIMEOUT')),timeout);
    try{
      const answer=await input({connectorId:plugin.id,connectorName:plugin.name,version:plugin.version,
        connectionName:config.name,env:config.env,intent,spec:copy,expiresAt},signal);
      if(failure || closed || signal.aborted)throw failure??new InputFailure('INPUT_CANCELLED');
      if(Date.now()>=expiresAt)throw new InputFailure('INPUT_TIMEOUT');
      check();
      const value=validateAnswer(copy,answer);
      if(copy.kind==='secret')answers.push(value);
      return value;
    }finally{clearTimeout(timer);busy=false;}
  };
  const handle=new InputHandle(spec=>{
    const promise=request(spec);
    // Cancellation or invalid input is fatal even if the driver swallows its rejected promise.
    void promise.catch(fail);
    return promise;
  });
  signal.addEventListener('abort',cancel,{once:true});
  try{
    const start=async()=>adapter.connect(signal,handle);
    await Promise.race([failed,start()]);
    if(failure)throw failure;
    if(busy)invalid();
    check();
    return count>0;
  }catch(error){
    if(busy || failure)controller.abort();
    throw failure??error;
  }finally{
    closed=true;
    clearTimeout(timer);
    signal.removeEventListener('abort',cancel);
    answers.length=0;
    handle.close();
  }
}
