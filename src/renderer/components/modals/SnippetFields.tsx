import React,{useEffect,useState} from 'react';
import type {SnippetDestination,SnippetProfile,SnippetProvider,SnippetRef} from '../../../shared/types/sync';
import {formatError} from '../../../shared/utils/formatters';
import {Alert,Button,Field,Input} from '../../design-system';
import {getApi} from '../../services/api';

export const providers={github:'GitHub Secret Gist',gitee:'Gitee 代码片段',gitlab:'GitLab 个人片段'};
const grants={github:'Gists 读写权限',gitee:'代码片段权限（gists）',gitlab:'个人令牌（api 权限）'};
const site=(value:string)=>value.trim().replace(/\/$/,'');
export function useSnippetFields(){
  const [profiles,setProfiles]=useState<SnippetProfile[]>([]);
  const [dest,set]=useState<SnippetDestination>();
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(true);
  const [removing,setRemoving]=useState(false);
  const [attempt,reload]=useState(0);
  useEffect(()=>{
    let closed=false;
    const api=getApi().workspace;
    setLoading(true);
    void api.syncProfiles().then(value=>{
      if(!closed){setProfiles(value);setError('');}
    }).catch(()=>{if(!closed)setError('无法读取本机片段记录。');})
      .finally(()=>{if(!closed)setLoading(false);});
    return ()=>{closed=true;};
  },[attempt]);

  const select=(provider?:SnippetProvider,instance?:string)=>{
    if(!provider){set(undefined);return;}
    const saved=profiles.find(p=>p.provider===provider&&(instance===undefined||p.instance===site(instance)));
    set({kind:'snippet',provider,instance:instance??saved?.instance??(provider==='gitlab'?'https://gitlab.com':''),
      token:'',id:saved?.id??'',remember:!!saved?.hasToken});
  };
  const profile=profiles.find(p=>dest&&p.provider===dest.provider&&p.instance===site(dest.instance));
  const forget=async()=>{
    if(!profile||!dest)return;
    setRemoving(true);
    try{
      await getApi().workspace.syncForget({provider:profile.provider,instance:profile.instance,id:profile.id});
      setProfiles(current=>current.filter(p=>p!==profile));
      set({...dest,token:'',id:'',remember:false});
    }finally{setRemoving(false);}
  };
  return {dest,select,set,profile,profiles,error,loading,removing,retry:()=>reload(n=>n+1),forget};
}

export function SnippetFields({model,send}:{model:ReturnType<typeof useSnippetFields>;send:boolean}){
  const {dest:d,profile,set,select,profiles}=model;
  const [confirm,setConfirm]=useState(false);
  const [error,setError]=useState('');
  const busy=model.removing;
  if(!d)return null;
  const forget=async()=>{
    setError('');
    try{await model.forget();setConfirm(false);}
    catch(e){setError(formatError(e));}

  };
  return <>
    {d.provider==='gitlab'&&<Field className="col-span-2" label="GitLab 实例地址" hint="只填写可信的 HTTPS 根地址，可包含部署路径。不含 /api/v4。">
      <Input type="url" autoComplete="off" list="sync-gitlab-sites" placeholder="https://gitlab.com"
        value={d.instance} onChange={e=>{setConfirm(false);select('gitlab',e.target.value);}}/>
      <datalist id="sync-gitlab-sites">{profiles.filter(p=>p.provider==='gitlab').map(p=><option key={p.instance} value={p.instance}/>)}</datalist>
    </Field>}
    <Field label="片段 ID" hint={send?'留空新建，填写后更新已有片段。':'只填写 ID，无需粘贴链接。'}>
      <Input value={d.id} mono autoComplete="off" spellCheck={false} placeholder={send?'新建片段':'必填'}
        onChange={e=>set({...d,id:e.target.value.trim()})}/>
    </Field>
    <Field label="访问令牌" hint={grants[d.provider]}>
      <Input value={d.token} type="password" autoComplete="new-password" placeholder={profile?.hasToken?'已保存，留空沿用':'必填'}
        onChange={e=>set({...d,token:e.target.value})}/>
    </Field>
    <div className="col-span-2 space-y-2 text-[length:var(--cb-font-sm)]">
      <div className="flex flex-wrap items-center gap-2">
        <label className="mr-auto flex items-center gap-2"><input type="checkbox" checked={d.remember}
          onChange={e=>set({...d,remember:e.target.checked})}/>在本机加密保存访问令牌</label>
        {profile&&(confirm?<><Button size="sm" disabled={busy} onClick={()=>setConfirm(false)}>保留记录</Button>
          <Button size="sm" variant="danger" busy={busy} onClick={()=>void forget()}>确认移除</Button></>:
          <Button size="sm" variant="ghost" onClick={()=>setConfirm(true)}>移除本机记录</Button>)}
      </div>
      {confirm&&profile&&<Alert tone="warning">移除本机保存的 ID（{profile.id}）、令牌及此片段的版本记录。远端文件保留。再次更新前需先恢复。</Alert>}
      {error&&<Alert tone="danger">{error}</Alert>}
      {d.provider==='github'&&<Alert tone="warning">Secret Gist 不公开列出。持有链接的人可以读取密文，请单独保管同步口令。</Alert>}
    </div>
  </>;
}

export function SnippetReview({dest,send}:{dest:SnippetDestination;send:boolean}){
  return <div className="space-y-1">
    <p>确认后记住片段 ID，{dest.remember?'在本机加密保存访问令牌':'不保留该服务的访问令牌'}。同步口令请自行保管。</p>
    {dest.provider==='github'&&<p>持有 Secret Gist 链接的人可以下载加密文件。</p>}
    {send&&dest.id&&<Alert tone="warning">提交前会复核版本，仍请避免多台设备同时上传。</Alert>}
  </div>;
}

export function SnippetSaved({result}:{result:SnippetRef}){
  return <div className="space-y-3">
    <Alert tone="success">加密快照已上传并回读核对。</Alert>
    <div className="break-all text-[length:var(--cb-font-sm)]">{providers[result.provider]} {result.instance}</div>
    <Field label="片段 ID" hint="本机已记住这个 ID。换机时请使用同一服务、片段 ID 和同步口令。">
      <Input autoFocus mono readOnly value={result.id} onFocus={event=>event.currentTarget.select()}/>
    </Field>
  </div>;
}
