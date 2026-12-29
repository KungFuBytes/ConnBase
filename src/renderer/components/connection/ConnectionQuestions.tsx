import {useEffect,useRef,useState} from 'react';
import {ENV_META,type PendingConnectionQuestion} from '../../../shared/types/connection';
import {Button,Dialog,DialogBody,DialogFooter,Field,Input,Select} from '../../design-system';
import {getApi,isElectronAvailable} from '../../services/api';

export function ConnectionQuestions(){
  const [current,setCurrent]=useState<PendingConnectionQuestion>();
  useEffect(()=>{
    if(!isElectronAvailable())return;
    return getApi().connections.onQuestion(setCurrent,id=>setCurrent(q=>q?.id===id?undefined:q));
  },[]);
  if(!current)return null;
  return <Question key={current.id} item={current} dismiss={()=>
    setCurrent(q=>q?.id===current.id?undefined:q)}/>;
}

function Question({item,dismiss}:{item:PendingConnectionQuestion;dismiss:()=>void}) {
  const {spec}=item;
  const cancelRef=useRef<HTMLButtonElement>(null);
  const inputRef=useRef<HTMLInputElement>(null);
  const selectRef=useRef<HTMLSelectElement>(null);
  const done=useRef(false);
  const [valid,setValid]=useState(spec.kind==='confirm');
  const [now,setNow]=useState(Date.now);
  const seconds=Math.max(0,Math.ceil((item.expiresAt-now)/1000));
  useEffect(()=>{
    const tick=setInterval(()=>setNow(Date.now()),500);
    return ()=>clearInterval(tick);
  },[]);
  const send=(approve:boolean)=>{
    if(done.current || (approve && (!valid || Date.now()>=item.expiresAt)))return;
    done.current=true;
    const value=spec.kind==='confirm'?'confirmed':selectRef.current?.value??inputRef.current?.value??'';
    if(inputRef.current)inputRef.current.value='';
    dismiss();
    void getApi().connections.answer(item.id,approve?value:null).catch(()=>{});
  };
  const focus=spec.kind==='confirm'?cancelRef:spec.kind==='choice'?selectRef:inputRef;
  return <Dialog open title={item.intent==='test'?'测试连接验证':'连接验证'} width={460}
    onClose={()=>send(false)} initialFocusRef={focus}>
    <DialogBody>
      <div className="grid min-w-0 gap-3 break-all">
        <div>
          <strong>{item.connectionName} · {ENV_META[item.env].label}</strong>
          <p className="text-xs text-[var(--cb-secondary)]">{item.connectorName} · {item.connectorId} v{item.version}</p>
        </div>
        {spec.title && <strong>{spec.title}</strong>}
        {spec.kind==='confirm'?<p>{spec.prompt}</p>:
          <Field label={spec.prompt}>
            {spec.kind==='choice'?
              <Select ref={selectRef} defaultValue="" onChange={e=>setValid(!!e.currentTarget.value)}>
                <option value="" disabled>请选择</option>
                {spec.choices.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>:
              <Input ref={inputRef} type={spec.kind==='secret'?'password':'text'} autoComplete="off"
                spellCheck={false} maxLength={512} onChange={e=>{
                  const value=e.currentTarget.value;
                  setValid(!!value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value));
                }} onKeyDown={e=>{
                  if(e.key==='Enter' && !e.nativeEvent.isComposing){e.preventDefault();send(true);}
                }}/>}
          </Field>}
        <small className="text-[var(--cb-secondary)]">
          回答将交给此连接器，仅在信任它时继续。{spec.kind==='secret'?'请勿输入工作区主密码。':''}
        </small>
      </div>
    </DialogBody>
    <DialogFooter>
      <span className="mr-auto text-xs text-[var(--cb-secondary)]">{seconds>0?'剩余 '+seconds+' 秒':'已超时'}</span>
      <Button ref={cancelRef} onClick={()=>send(false)}>取消验证</Button>
      <Button variant="primary" disabled={!valid || !seconds} onClick={()=>send(true)}>
        {spec.kind==='confirm'?'确认并继续':'提交验证'}
      </Button>
    </DialogFooter>
  </Dialog>;
}
