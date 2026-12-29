import React,{useEffect,useState} from 'react';
import type {S3Destination,S3Profile} from '../../../shared/types/sync';
import {formatError} from '../../../shared/utils/formatters';
import {Alert,Button,Field,Input,Select} from '../../design-system';
import {getApi} from '../../services/api';

export function objectLabel(location:string){
  const url=new URL(location);
  return url.origin+decodeURIComponent(url.pathname);
}

const emptyAuth={accessKeyId:'',secret:'',sessionToken:''};
const blank=():S3Destination=>({kind:'s3',endpoint:'',region:'us-east-1',bucket:'',objectKey:'connbase/workspace.cbsync',
  forcePathStyle:false,profileId:'',...emptyAuth});
function selected(p:S3Profile):S3Destination{
  const {id,...target}=p;
  return {...blank(),...target,profileId:id};
}

export function useS3Fields(active:boolean,resetSchedule:()=>void){
  const [dest,set]=useState(blank);
  const [profiles,setProfiles]=useState<S3Profile[]>([]);
  const [confirm,setConfirm]=useState(false);
  const [busy,setBusy]=useState(false);
  const [message,notice]=useState('');
  const [error,fail]=useState('');
  useEffect(()=>{
    if(!active){set(blank());setConfirm(false);notice('');fail('');return;}
    let closed=false;
    void getApi().workspace.syncS3Profiles().then(list=>{if(!closed)setProfiles(list);})
      .catch(()=>{if(!closed)fail('无法读取配置，请重新打开同步工作台。');});
    return ()=>{closed=true;};
  },[active]);

  const update=(patch:Partial<S3Destination>,target=false)=>{
    fail('');notice('');setConfirm(false);
    if(target)resetSchedule();
    set({...dest,...(target?emptyAuth:{}),...patch});
  };
  const choose=(id:string)=>{
    const p=profiles.find(p=>p.id===id);
    update(p?selected(p):blank(),true);
  };
  const act=async(action:'test'|'save'|'remove')=>{
    if(busy)return;
    setBusy(true);fail('');notice('');
    try{
      const api=getApi().workspace;
      if(action==='remove'){
        await api.syncForgetS3(dest.profileId);
        setProfiles(profiles.filter(p=>p.id!==dest.profileId));
        choose('');
        notice('本机配置已移除。远端对象保留。');
      }else{
        const p=await api.syncTestS3(dest,action==='save');
        if(p){setProfiles([p,...profiles]);set(selected(p));}
        notice(p?'存储桶可访问，配置和密钥已加密保存在本机。':'存储桶可访问。尚未写入对象。');
      }
    }catch(e){fail(formatError(e));}
    finally{setBusy(false);setConfirm(false);}
  };
  const ready=!!dest.bucket.trim() && !!dest.objectKey && (!!dest.profileId || !!dest.accessKeyId.trim()&&!!dest.secret.trim());
  return {dest,ready,update,choose,act,profiles,confirm,setConfirm,busy,message,error};
}

export function S3Fields({model}:{model:ReturnType<typeof useS3Fields>}){
  const {dest:d,update,choose,act,ready,profiles,confirm,setConfirm,busy,message,error}=model;
  const saved=!!d.profileId;
  return <>
    {!!profiles.length&&<Field className="col-span-2" label="本机 S3 配置">
      <Select value={d.profileId} onChange={e=>choose(e.target.value)}>
        <option value="">填写新配置</option>
        {profiles.map((p,i)=><option key={p.id} value={p.id}>{i+1} · {p.bucket} · {p.endpoint} · {p.objectKey}</option>)}
      </Select>
    </Field>}
    <Field className="col-span-2" label="S3 服务地址" hint="留空使用 AWS 区域地址。自建服务请填写 HTTPS 根地址。">
      <Input type="url" readOnly={saved} autoComplete="off" value={d.endpoint} placeholder="https://s3.us-east-1.amazonaws.com"
        onChange={e=>update({endpoint:e.target.value.trim()},true)}/>
    </Field>
    <Field label="存储桶"><Input readOnly={saved} value={d.bucket} placeholder="project-backup"
      onChange={e=>update({bucket:e.target.value.trim()},true)}/></Field>
    <Field label="签名区域"><Input readOnly={saved} value={d.region} placeholder="us-east-1"
      onChange={e=>update({region:e.target.value.trim()},true)}/></Field>
    <Field className="col-span-2" label="对象键" hint="以 .cbsync 或 .zip 结尾。预览时会读取此对象。">
      <Input value={d.objectKey} mono autoComplete="off" onChange={e=>update({objectKey:e.target.value})}/>
    </Field>
    <label className="col-span-2 flex items-center gap-2 text-[length:var(--cb-font-sm)]">
      <input type="checkbox" disabled={saved} checked={d.forcePathStyle}
        onChange={e=>update({forcePathStyle:e.target.checked},true)}/>使用路径式寻址（MinIO 等自建服务）
    </label>
    {!saved&&<>
      <Field label="Access Key ID"><Input type="password" value={d.accessKeyId} autoComplete="new-password"
        onChange={e=>update({accessKeyId:e.target.value})}/></Field>
      <Field label="Secret Access Key"><Input type="password" value={d.secret} autoComplete="new-password"
        onChange={e=>update({secret:e.target.value})}/></Field>
      <details className="col-span-2 text-[length:var(--cb-font-sm)]">
        <summary className="cursor-pointer">临时凭据</summary>
        <Field className="mt-2" label="Session Token"><Input type="password" autoComplete="new-password"
          value={d.sessionToken} onChange={e=>update({sessionToken:e.target.value})}/></Field>
      </details>
    </>}
    <div className="col-span-2 flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={busy||!ready} onClick={()=>void act('test')}>测试存储桶</Button>
      {saved?<Button size="sm" variant="ghost" onClick={()=>setConfirm(!confirm)}>{confirm?'保留配置':'移除本机配置'}</Button>:
        <Button size="sm" disabled={busy||!ready} onClick={()=>void act('save')}>测试并加密保存配置</Button>}
      {confirm&&<Button variant="danger" size="sm" onClick={()=>void act('remove')}>确认移除</Button>}
    </div>
    {confirm&&<Alert tone="warning" className="col-span-2">将移除本机密钥和引用此配置的定时任务。远端对象保留。</Alert>}
    {error&&<Alert tone="danger" className="col-span-2">{error}</Alert>}
    {message&&<Alert tone="success" className="col-span-2">{message}</Alert>}
  </>;
}
