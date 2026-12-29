import React,{useEffect,useState} from 'react';
import type {DavProfile,SavedDav,WebDavDestination} from '../../../shared/types/sync';
import {formatError} from '../../../shared/utils/formatters';
import {Alert,Button,Field,Input,Select} from '../../design-system';
import {getApi} from '../../services/api';

const blank=():WebDavDestination=>({kind:'webdav',url:'',username:'',secret:''});

export function useDavFields(active:boolean,resetSchedule:()=>void){
  const [draft,set]=useState(blank);
  const [profiles,list]=useState<DavProfile[]>([]);
  const [selected,choose]=useState<DavProfile>();
  const [busy,wait]=useState(false);
  const [confirm,ask]=useState(false);
  const [message,notice]=useState('');
  const [error,fail]=useState('');
  useEffect(()=>{
    if(!active){set(blank());choose(undefined);ask(false);notice('');fail('');return;}
    let closed=false;
    void getApi().workspace.syncDavProfiles().then(rows=>{if(!closed)list(rows);})
      .catch(()=>{if(!closed)fail('无法读取 WebDAV 账号，请重新打开同步工作台。');});
    return ()=>{closed=true;};
  },[active]);

  const dest:SavedDav|WebDavDestination=selected?
    {kind:'savedDav',profileId:selected.id,url:selected.url}:
    {...draft,url:draft.url.trim(),username:draft.username.trim()};
  const ready=dest.kind==='savedDav'||!!(dest.url&&dest.username&&dest.secret.trim());
  const select=(p?:DavProfile)=>{
    set(blank());choose(p);ask(false);notice('');fail('');resetSchedule();
  };
  const update=(patch:Partial<WebDavDestination>)=>{
    notice('');fail('');
    if(patch.secret===undefined)resetSchedule();
    set({...draft,secret:'',...patch});
  };
  const act=async()=>{
    if(busy||!ready)return;
    wait(true);fail('');notice('');
    try{
      const api=getApi().workspace;
      if(dest.kind==='savedDav'){
        if(!confirm)return;
        await api.syncForgetDav(dest.profileId);
        list(rows=>rows.filter(p=>p.id!==dest.profileId));
        select();
        notice('已移除本机账号，远端文件保留。');
      }else{
        const p=await api.syncSaveDav(dest);
        list(rows=>[p,...rows.filter(r=>r.id!==p.id)]);
        select(p);
        notice('账号已加密保存在本机。预览时才会连接服务。');
      }
    }catch(e){fail(formatError(e));}
    finally{ask(false);wait(false);}
  };
  return {draft,profiles,selected,select,update,act,ready,busy,confirm,ask,message,error,dest};
}

export function DavFields({model}:{model:ReturnType<typeof useDavFields>}){
  const {draft,selected,profiles,select,update,act,ready,busy,message,error,confirm,ask}=model;
  return <>
    {!!profiles.length&&<Field className="col-span-2" label="本机 WebDAV 账号">
      <Select value={selected?.id??''} onChange={e=>select(profiles.find(p=>p.id===e.target.value))}>
        <option value="">填写新账号</option>
        {profiles.map((p,i)=><option key={p.id} value={p.id}>{i+1} · {p.account} · {p.url}</option>)}
      </Select>
    </Field>}
    <Field className="col-span-2" label="WebDAV 文件地址"
      hint={selected?'已保存的密码仅用于此文件地址。':'使用已有目录，文件名以 .cbsync 或 .zip 结尾。预览时会访问该地址。'}>
      <Input value={selected?.url??draft.url} readOnly={!!selected} type="url" autoComplete="off"
        placeholder="https://dav.example.org/workspace.cbsync" onChange={e=>update({url:e.target.value})}/>
    </Field>
    {!selected&&<>
      <Field label="WebDAV 用户名"><Input value={draft.username} autoComplete="off" onChange={e=>update({username:e.target.value})}/></Field>
      <Field label="应用密码"><Input type="password" value={draft.secret} autoComplete="new-password" onChange={e=>update({secret:e.target.value})}/></Field>
    </>}
    <div className="col-span-2 flex flex-wrap items-center gap-2">
      {!selected?<Button size="sm" busy={busy} disabled={!ready} onClick={()=>void act()}>加密保存 WebDAV 账号</Button>:
        confirm?<><span className="text-[length:var(--cb-font-sm)]">引用该账号的定时任务也将关闭。</span>
          <Button size="sm" onClick={()=>ask(false)}>保留账号</Button>
          <Button size="sm" busy={busy} onClick={()=>void act()}>确认移除 WebDAV 账号</Button></>:
          <Button size="sm" onClick={()=>ask(true)}>移除 WebDAV 账号</Button>}
    </div>
    {message&&<Alert className="col-span-2" tone="info">{message}</Alert>}
    {error&&<Alert className="col-span-2" tone="danger">{error}</Alert>}
  </>;
}
