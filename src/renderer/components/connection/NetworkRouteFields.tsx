import React,{useEffect,useRef,useState} from 'react';
import {ArrowDown,ArrowUp} from 'lucide-react';
import {ENV_META,type ConnectionConfig,type NetworkRef,type NetworkRoute} from '../../../shared/types/connection';
import {allowedHop,validTunnelToken,MAX_ROUTE_LAYERS,type NetworkDraft,type NetworkLogin,type NetworkProfile,type NetworkResult} from '../../../shared/types/network';
import {Alert,Button,Dialog,DialogBody,DialogFooter,Field,Input,Select,Textarea} from '../../design-system';
import {getApi,isElectronAvailable} from '../../services/api';
import {formatError} from '../../../shared/utils/formatters';

const labels={socks5:'SOCKS5','http-connect':'HTTP CONNECT','http-tunnel':'HTTP 隧道',ssh:'SSH'};
const ports={socks5:1080,'http-connect':8080,'http-tunnel':443,ssh:22};
const refOf=({id,revision}:NetworkRef)=>({id,revision});
const hostOf=(p:{host:string;port:number})=>(p.host.includes(':')?'['+p.host+']':p.host)+':'+p.port;

export function useNetworkProfiles(form:ConnectionConfig,sshReady:boolean){
  const [list,setList]=useState<NetworkProfile[]>([]);
  const [error,setError]=useState('');
  const [loaded,setLoaded]=useState(false);
  const refresh=async()=>{
    try{
      if(!isElectronAvailable())return;
      setList(await getApi().connections.networkProfiles());
      setError('');
    }catch{setError('读取网络配置失败，请重新加载。');}
    finally{setLoaded(true);}
  };
  useEffect(()=>{void refresh();},[]);
  const route=Array.isArray(form.route)?form.route:[];
  const profiles=list.filter(p=>p.env===form.env);
  const hops=route.map(r=>profiles.find(p=>p.id===r.id && p.revision===r.revision && p.ready));
  const issue=form.route==='unbound'?'原连接需要网络路由。请重新添加各跳，或明确移除路由。':
    !route.length?'':!loaded?'正在读取网络配置…':error?error:
    hops.some(p=>!p)?'路由中的网络配置已变化或跨环境，请重新选择。':
    hops.some((p,i)=>p&&!allowedHop(p.kind,i))?'HTTP 隧道只能用作第一跳。':
    !sshReady && hops.some(p=>p?.kind==='ssh')?'请启用一个支持共享跳板机的 SSH 连接器。':'';
  return {profiles,route,hops,issue,error,refresh};
}

interface EditorProps {
  form:ConnectionConfig;
  profile?:NetworkProfile;
  prefix:NetworkRef[];
  sshReady:boolean;
  saved:(p:NetworkProfile)=>void;
  close:()=>void;
}

function draftFor(form:ConnectionConfig,profile?:NetworkProfile):NetworkDraft{
  if(!profile)return {name:'',kind:'socks5',env:form.env,host:'',port:1080,auth:'none',username:''};
  const {ready,uses,id,revision,...values}=profile;
  return {...values,replace:{id,revision}};
}

function NetworkEditor({form,profile,prefix,sshReady,saved,close}:EditorProps){
  const [draft,setDraft]=useState(()=>draftFor(form,profile));
  const [result,setResult]=useState<NetworkResult>();
  const [saving,setSaving]=useState(false);
  const [testing,setTesting]=useState(false);
  const [confirmed,setConfirmed]=useState(false);
  const [target,setTarget]=useState({host:form.ssh.enabled?form.ssh.host:form.host,port:form.ssh.enabled?form.ssh.port:form.port});
  const pending=useRef<string|undefined>(undefined);
  const nameRef=useRef<HTMLInputElement>(null);
  const ssh=draft.kind==='ssh';
  const tunnel=draft.kind==='http-tunnel';
  const canTest=allowedHop(draft.kind,prefix.length) && !!draft.host.trim() && draft.port>0 && draft.port<=65535 &&
    (tunnel?validTunnelToken(draft.token):draft.auth==='none'||(!!draft.username.trim() && (draft.auth==='password'?!!draft.password:!!draft.privateKey?.trim()))) &&
    (!ssh || sshReady);
  const edit=(patch:Partial<NetworkLogin>)=>{
    setResult(undefined);
    setConfirmed(false);
    setDraft(prev=>({...prev,...patch}));
  };
  const cancel=()=>{
    const id=pending.current;
    pending.current=undefined;
    if(id)void getApi().connections.cancelNetwork(id).catch(()=>{});
  };
  useEffect(()=>cancel,[]);
  const normalized=():NetworkDraft=>({...draft,host:draft.host.trim(),name:draft.name.trim(),username:draft.username.trim()});
  const probe=async()=>{
    if(testing){cancel();setTesting(false);return;}
    const id=pending.current=crypto.randomUUID();
    setTesting(true);
    setResult(undefined);
    try{
      const status=await getApi().connections.probeNetwork(id,{
        draft:{...normalized(),name:draft.name.trim()||'测试'},prefix:prefix.length?prefix:undefined,
        target:ssh?undefined:{host:target.host.trim(),port:target.port},
      });
      if(pending.current===id)setResult(status);
    }catch{if(pending.current===id)setResult({success:false,message:'无法完成网络测试。'});}
    finally{if(pending.current===id){pending.current=undefined;setTesting(false);}}
  };
  const save=async()=>{
    if(profile?.uses && !confirmed){setConfirmed(true);return;}
    setSaving(true);
    try{saved(await getApi().connections.saveNetworkProfile(normalized()));}
    catch(error){setResult({success:false,message:formatError(error)});}
    finally{setSaving(false);}
  };
  return <Dialog open title={profile?'编辑网络配置':'新建网络配置'} width={540} initialFocusRef={nameRef}
    description={ENV_META[form.env].label+' · 保存后可供同一环境的其他连接选择。'+
      (prefix.length?'测试经前 '+prefix.length+' 跳进行。':'从本机测试此跳。')}
    onClose={()=>{if(!saving){cancel();close();}}}>
    <DialogBody>
      <fieldset disabled={saving||testing} className="min-w-0 grid grid-cols-2 gap-3">
        <Field label="配置名称"><Input ref={nameRef} value={draft.name} maxLength={56}
          onChange={e=>edit({name:e.target.value})} /></Field>
        <Field label="网络类型">
          <Select value={draft.kind} onChange={e=>{
            const kind=e.target.value as NetworkLogin['kind'];
            edit({kind,token:undefined,auth:kind==='http-tunnel'?'token':kind==='ssh'?'password':'none',port:ports[kind],username:'',
              password:undefined,privateKey:undefined,passphrase:undefined,fingerprint:undefined});
          }}>
            <option value="socks5">SOCKS5</option>
            <option value="http-connect">HTTP CONNECT</option>
            <option value="http-tunnel" disabled={prefix.length>0}>HTTP 隧道（仅第一跳）</option>
            <option value="ssh">SSH</option>
          </Select>
        </Field>
        <Field label="服务地址"><Input value={draft.host} autoComplete="off" placeholder="主机名或 IP"
          onChange={e=>edit({host:e.target.value,fingerprint:undefined,token:undefined})} /></Field>
        <Field label="服务端口"><Input type="number" min={1} max={65535} value={draft.port||''}
          onChange={e=>edit({port:Number(e.target.value),fingerprint:undefined,token:undefined})} /></Field>
        {tunnel?<Field className="col-span-2" label="隧道令牌"
          error={draft.token&&!validTunnelToken(draft.token)?'请输入 64 位令牌，仅含数字和小写字母 a 至 f。':undefined}
          hint="服务地址只填主机名或 IP。服务须支持 HTTPS 和 HTTP/2，目标须与管理员配置一致。">
          <Input type="password" value={draft.token??''} autoComplete="new-password" spellCheck={false}
            placeholder={profile?'保存时需重新填写':'64 位小写十六进制令牌'} onChange={e=>edit({token:e.target.value})} />
        </Field>:<Field label="登录方式">
          <Select value={draft.auth} onChange={e=>{
            const auth=e.target.value as NetworkDraft['auth'];
            edit({auth,username:auth==='none'?'':draft.username,password:undefined,privateKey:undefined,passphrase:undefined});
          }}>
            {!ssh && <option value="none">无需认证</option>}
            <option value="password">用户名和密码</option>
            {ssh && <option value="privateKey">私钥</option>}
          </Select>
        </Field>}
        {!tunnel && draft.auth!=='none' && <Field label="登录用户"><Input value={draft.username} autoComplete="off"
          onChange={e=>edit({username:e.target.value})} /></Field>}
        {draft.auth==='password' && <Field className="col-span-2" label="登录密码"
          hint={ssh?undefined:'代理认证本身不加密。只在可信网络或加密隧道中使用。'}>
          <Input type="password" value={draft.password??''} autoComplete="new-password"
            placeholder={profile?'保存时需重新填写':undefined} onChange={e=>edit({password:e.target.value})}/>
        </Field>}
        {draft.auth==='privateKey' && <>
          <Field label="私钥内容" className="col-span-2">
            <Textarea rows={3} className="[-webkit-text-security:disc]" autoComplete="off" spellCheck={false} value={draft.privateKey??''}
              placeholder="粘贴 PEM 或 OpenSSH 私钥" onChange={e=>edit({privateKey:e.target.value})} />
          </Field>
          <Field label="私钥口令（可选）" className="col-span-2"><Input type="password" autoComplete="new-password"
            value={draft.passphrase??''} onChange={e=>edit({passphrase:e.target.value})} /></Field>
        </>}
        {!ssh && <>
          <Field label="测试目标主机" hint="仅用于测试，不保存。">
            <Input value={target.host} onChange={e=>{setResult(undefined);setTarget({...target,host:e.target.value});}} />
          </Field>
          <Field label="测试目标端口"><Input type="number" min={1} max={65535} value={target.port||''}
            onChange={e=>{setResult(undefined);setTarget({...target,port:Number(e.target.value)});}} /></Field>
        </>}
        {ssh && <div className="col-span-2 text-xs text-[var(--cb-secondary)] space-y-1">
          {!sshReady?'请在扩展中心启用一个支持共享跳板机的 SSH 连接器。':draft.fingerprint?
            <><div className="break-all font-mono-code select-text">{draft.fingerprint}</div>
              <Button size="sm" onClick={()=>edit({fingerprint:undefined})}>重新核对指纹</Button></>:
            '请先测试此跳并核对主机指纹，再保存配置。'}
        </div>}
      </fieldset>
      {result && <Alert className="mt-3" tone={result.success?'success':result.fingerprint?'warning':'danger'}>
        <div className="min-w-0 break-all">{result.message}
          {result.fingerprint && <>
            <code className="block select-text my-1">{result.fingerprint}</code>
            <Button size="sm" onClick={()=>edit({fingerprint:result.fingerprint})}>指纹一致，信任此跳</Button>
          </>}
        </div>
      </Alert>}
      {!!profile?.uses && <Alert className="mt-3" tone="warning">
        此配置已供 {profile.uses} 条连接使用。更新后，其他连接需重新选择此跳并核对凭据。
      </Alert>}
    </DialogBody>
    <DialogFooter>
      <Button disabled={saving||(!testing&&(!canTest||(!ssh&&(!target.host.trim()||!target.port))))}
        className="mr-auto" onClick={()=>void probe()}>{testing?'取消网络测试':'测试此跳'}</Button>
      <Button disabled={saving} variant="ghost" onClick={()=>{cancel();close();}}>取消</Button>
      <Button variant="primary" busy={saving} disabled={testing||!canTest||!draft.name.trim()||(ssh&&!draft.fingerprint)}
        onClick={()=>void save()}>{confirmed?'确认更新配置':profile?'保存配置':'保存并加入路由'}</Button>
    </DialogFooter>
  </Dialog>;
}

export function NetworkRouteFields({form,change,state,sshReady}:{
  form:ConnectionConfig;change:(route?:NetworkRoute)=>void;state:ReturnType<typeof useNetworkProfiles>;sshReady:boolean;
}){
  const {profiles,route,hops,refresh,error}=state;
  const [selection,setSelection]=useState('');
  const [edit,setEdit]=useState<NetworkProfile|'new'>();
  const [remove,setRemove]=useState<NetworkProfile>();
  const [failure,setFailure]=useState('');
  const selected=profiles.find(p=>p.id===selection);
  const canAdd=route.length<MAX_ROUTE_LAYERS;
  const canAppend=(p:NetworkProfile)=>canAdd&&p.ready&&allowedHop(p.kind,route.length)&&!route.some(r=>r.id===p.id);
  const append=(p:NetworkProfile)=>{if(canAppend(p))change([...route,refOf(p)]);};
  const index=edit && edit!=='new'?route.findIndex(r=>r.id===edit.id):-1;
  const movable=(i:number,to:number)=>to>=0&&to<route.length&&
    (i!==0&&to!==0||profiles.find(p=>p.id===route[0].id)?.kind!=='http-tunnel');
  const move=(from:number,to:number)=>{
    if(!movable(from,to))return;
    const next=route.slice();
    next.splice(to,0,...next.splice(from,1));
    change(next);
  };
  const saved=async(p:NetworkProfile)=>{
    setEdit(undefined);
    setSelection('');
    await refresh();
    if(index>=0)change(route.map((r,i)=>i===index?refOf(p):r));
    else if(edit==='new')append(p);
  };
  const erase=async(profile:NetworkProfile)=>{
    setFailure('');
    try{
      await getApi().connections.deleteNetworkProfile(refOf(profile));
      setRemove(undefined);
      setSelection('');
      await refresh();
    }catch(error){setFailure(formatError(error));}
  };
  if(error)return <Alert tone="danger">{error}<Button size="sm" onClick={()=>void refresh()}>重新加载</Button></Alert>;
  return <div className="space-y-3 text-[var(--cb-secondary)]">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="text-[var(--cb-text)]">连接顺序 · {ENV_META[form.env].label}</strong>
      {form.route==='unbound' && <Button size="sm" onClick={()=>change()}>移除原路由</Button>}
    </div>
    {route.length===0 && !form.route && <p>当前未使用代理或多跳。添加已有配置或新建第一跳。</p>}
    {form.ssh.sharedFrom && <p>正在使用共享跳板机的前置路由。如需调整，请先把跳板机切换为独立配置。</p>}
    <fieldset className="space-y-2 min-w-0" disabled={!!form.ssh.sharedFrom}>
      {!!route.length && <ol className="divide-y divide-[var(--cb-border)]">
        {route.map((ref,i)=>{
          const row=profiles.find(p=>p.id===ref.id);
          return <li key={ref.id} className="py-2 flex items-center gap-2">
            <span className="shrink-0">{i+1}.</span>
            <div className="flex-1 min-w-0 break-all">
              <strong className="text-[var(--cb-text)]">{row?.name??'此环境无可用配置'}</strong>
              {row && <p className="text-xs">{labels[row.kind]} · {hostOf(row)}{!hops[i]?' · 需重新选择':''}</p>}
            </div>
            <div className="shrink-0 flex items-center gap-1">
              <Button variant="ghost" size="sm" aria-label={'第 '+(i+1)+' 跳上移'} disabled={!movable(i,i-1)} onClick={()=>move(i,i-1)}>
                <ArrowUp size={14} />
              </Button>
              <Button variant="ghost" size="sm" aria-label={'第 '+(i+1)+' 跳下移'} disabled={!movable(i,i+1)} onClick={()=>move(i,i+1)}>
                <ArrowDown size={14} />
              </Button>
              {row && !hops[i] && row.ready && allowedHop(row.kind,i)?<Button size="sm" onClick={()=>change(route.map((r,j)=>i===j?refOf(row):r))}>重新选择</Button>:
                row && <Button size="sm" onClick={()=>setEdit(row)}>编辑</Button>}
              <Button size="sm" variant="ghost" onClick={()=>{
                const next=route.filter(r=>r.id!==ref.id);
                change(next.length?next:undefined);
              }}>移除</Button>
            </div>
          </li>;
        })}
      </ol>}
      <div className="flex items-center gap-2">
        <Select className="flex-1 min-w-0" aria-label="网络配置" value={selection}
          onChange={e=>{setSelection(e.target.value);setRemove(undefined);setFailure('');}}>
          <option value="">选择已有配置</option>
          {profiles.map(p=><option key={p.id} value={p.id}>{p.name} · {labels[p.kind]}{!p.ready?' · 需填写凭据':''}</option>)}
        </Select>
        <Button disabled={!selected||!canAppend(selected)}
          onClick={()=>{if(selected)append(selected);setSelection('');setRemove(undefined);}}>加入路由</Button>
        <Button disabled={!canAdd} onClick={()=>setEdit('new')}>新建配置</Button>
      </div>
      {selected && <div className="flex flex-wrap gap-2 items-center">
        <span className="break-all min-w-0 flex-1">{hostOf(selected)} · {selected.uses} 条引用{!allowedHop(selected.kind,route.length)&&!route.some(p=>p.id===selected.id)&&' · 仅可作为第一跳'}</span>
        <Button size="sm" onClick={()=>setEdit(selected)}>编辑配置</Button>
        {remove===selected?<><Button size="sm" onClick={()=>setRemove(undefined)}>取消删除</Button>
          <Button size="sm" variant="danger" onClick={()=>void erase(selected)}>确认删除配置</Button></>:
          <Button size="sm" disabled={!!selected.uses||route.some(r=>r.id===selection)} variant="ghost"
            onClick={()=>setRemove(selected)}>删除配置</Button>}
      </div>}
      {failure && <Alert tone="danger">{failure}</Alert>}
    </fieldset>
    <p className="text-xs break-all border-t border-[var(--cb-border)] pt-2">
      {form.ssh.enabled && <>最后通过 SSH 跳板机 {hostOf(form.ssh)} · </>}目标 {hostOf(form)}
    </p>
    {edit && <NetworkEditor profile={edit==='new'?undefined:edit} form={form} sshReady={sshReady}
      prefix={index>=0?route.slice(0,index):edit!=='new'&&edit.kind==='http-tunnel'?[]:route} saved={p=>void saved(p)} close={()=>setEdit(undefined)}/>}
  </div>;
}
