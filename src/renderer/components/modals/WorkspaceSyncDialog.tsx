import React,{useEffect,useRef,useState} from 'react';
import {Cloud} from 'lucide-react';
import {syncIntervals,type SyncInterval,type SyncCounts,type SyncPreview,type SyncRequest} from '../../../shared/types/sync';
import {intervalName,ScheduleInfo,type useSyncSchedule} from './SyncSchedule';
import type {SnippetProvider,SnippetRef} from '../../../shared/types/sync';
import {providers,SnippetFields,SnippetReview,SnippetSaved,useSnippetFields} from './SnippetFields';
import {formatError} from '../../../shared/utils/formatters';
import {Alert,Button,Dialog,DialogBody,DialogFooter,Field,Input,Select} from '../../design-system';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';

function Summary({counts}: {counts:SyncCounts}){
  return <p>{counts.connections} 条连接 · {counts.groups} 个分组 · {counts.tags} 个标签 · {counts.snippets} 条收藏 SQL · {counts.pins} 个固定对象</p>;
}
function Review({preview:p,request:r}:{preview:SyncPreview;request:SyncRequest}){
  const send=r.direction==='send';
  return <div className="space-y-3 text-[length:var(--cb-font-sm)] leading-normal" role="status">
    <div><div className="font-medium">{send?'保存到':'读取自'}</div>
      <p className="break-all select-text" dir="ltr">{p.location}</p>
      {!send && <p>创建于 {new Date(p.createdAt).toLocaleString()}</p>}</div>
    {r.destination.kind==='snippet'&&<SnippetReview dest={r.destination} send={send}/>}
    {r.scheduleMinutes&&<Alert tone="info">
      {p.scheduleEffect==='replace'?'替换本机原有定时任务。':''}本次上传成功后，{intervalName(r.scheduleMinutes)}检查一次。
      有变化时按本次范围替换远端文件，{r.includeSql?'包括以后收藏的 SQL。':'不含收藏 SQL。'}
      应用密码和同步口令仅加密保存在本机。
    </Alert>}
    {p.scheduleEffect==='remove'&&<Alert tone="warning">仅上传这一次。成功后将关闭同一目标的定时上传并移除本机保存的同步凭据。</Alert>}
    {p.scheduleEffect==='pause'&&<Alert tone="warning">恢复后将暂停本机定时上传。请核对恢复内容和地址后重新设置。</Alert>}
    {p.destinationCounts && <Alert tone="warning">
      <div>上传后将替换远端快照。当前远端内容如下
      <Summary counts={p.destinationCounts}/></div>
    </Alert>}
    <div><div className="font-medium">{send?'本次保存':'本机将新增'}</div><Summary counts={p.counts}/>
      {!!p.counts.skipped && <p>已跳过 {p.counts.skipped} 个相同项。</p>}
      {(send||r.applySettings) && <p>工作台设置 · {p.theme==='dark'?'深色':'浅色'}主题 · 侧栏 {p.sidebarWidth} px</p>}
    </div>
    {!!(p.items.length||p.titles.length) && <details>
      <summary className="cursor-pointer">查看快照中的连接和 SQL 标题</summary>
      <ul className="max-h-36 overflow-y-auto break-all select-text" tabIndex={0}>
        {p.items.map((c,i)=><li key={'c'+i}>{c.name} · {c.type} · {c.env.toUpperCase()}{c.host?' · '+c.host+(c.port?':'+c.port:''):''}</li>)}
        {p.titles.map((t,i)=><li key={'s'+i}>SQL · {t}</li>)}
      </ul>
    </details>}
    {!!p.counts.conflicts.length && <div>
      <div className="font-medium">同名内容有差异，保留本机原件并另存 {p.counts.conflicts.length} 份副本</div>
      <ul className="max-h-32 overflow-y-auto break-all" tabIndex={0}>
        {p.counts.conflicts.map((row,i)=><li key={i}>{row.kind==='connection'?'连接':'SQL'} · {row.copy}</li>)}
      </ul>
    </div>}
    {!!p.unbound && <p>快照含 {p.unbound} 条需重新配置网络路由的连接。</p>}
    {!send && <Alert tone="info">仍需核对目标、重填凭据并重新选择证书。不会自动执行 SQL 或连接数据库。</Alert>}
  </div>;
}

export function WorkspaceSyncDialog({close,schedule}:{close:()=>void;schedule:ReturnType<typeof useSyncSchedule>}){
  const [minutes,setMinutes]=useState<SyncInterval>();
  const [send,setSend]=useState(true);
  const [place,setPlace]=useState<'file'|'webdav'|SnippetProvider>('file');
  const snippet=useSnippetFields();
  const [result,setResult]=useState<SnippetRef>();
  const web=place==='webdav',online=place!=='file';
  const [url,setUrl]=useState(''),[username,setUsername]=useState(''),[secret,setSecret]=useState('');
  const [password,setPassword]=useState(''),[repeat,setRepeat]=useState('');
  const [sql,setSql]=useState(false),[settings,setSettings]=useState(true);
  const [preview,setPreview]=useState<SyncPreview|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const initial=useRef<HTMLSelectElement>(null);
  const back=useRef<HTMLButtonElement>(null);
  const problem=useRef<HTMLDivElement>(null);
  useEffect(()=>{if(preview)back.current?.focus();},[preview]);
  useEffect(()=>{if(error)problem.current?.scrollIntoView({block:'nearest'});},[error]);
  const api=getApi().workspace;
  const request:SyncRequest={direction:send?'send':'receive',password,includeSql:sql,applySettings:settings,
    scheduleMinutes:send&&web?minutes:undefined,
    destination:snippet.dest??(web?{kind:'webdav',url:url.trim(),username:username.trim(),secret}:{kind:'file'})};
  const action=send?(online?'上传':'保存'):'恢复';
  const mismatch=send && !!repeat && repeat!==password;
  const ready=!snippet.removing && !!password.trim() && Array.from(password).length>=10 && Array.from(password).length<=128 &&
    (!send||password===repeat) && (!web||!!url.trim()&&!!username.trim()&&!!secret.trim()) &&
    (!snippet.dest || (!!snippet.dest.token.trim()||!!snippet.profile?.hasToken) &&
      (send||!!snippet.dest.id) && (snippet.dest.provider!=='gitlab'||!!snippet.dest.instance.trim()));
  const cancel=()=>{
    void api.syncCancel().catch(()=>{});
    if(!busy)close();
  };
  const submit=async()=>{
    if(!ready||busy)return;
    setBusy(true);
    setError('');
    try{
      if(!preview){setPreview(await api.syncPreview(request));return;}
      const saved=await api.syncApply(request,preview.id);
      if(saved){
        setPassword('');setRepeat('');snippet.select();setPreview(null);setResult(saved);
        return;
      }
      if(!send)await useAppStore.getState().refreshSyncedWorkspace();
      useAppStore.getState().pushToast({level:'success',title:request.scheduleMinutes?'已上传并开启定时检查':send?'已'+action+'加密快照':'工作台已恢复',
        detail:send?undefined:'已有连接与凭据已保留。请核对新增连接后再使用。'});
      close();
    }catch(e){
      setError(formatError(e));
      setPreview(null);
    }finally{setBusy(false);}
  };
  if(result)return <Dialog open title="同步工作台" width={496} icon={<Cloud size={18}/>} onClose={close}>
    <DialogBody><SnippetSaved result={result}/></DialogBody>
    <DialogFooter><Button variant="primary" onClick={close}>完成</Button></DialogFooter>
  </Dialog>;
  return <Dialog open title="同步工作台" width={556} icon={<Cloud size={18}/>} initialFocusRef={initial} onClose={cancel}>
    <DialogBody>
      {!preview&&schedule.failed&&<Alert tone="warning">无法读取定时上传状态。<Button size="sm" onClick={schedule.refresh}>重试</Button></Alert>}
      {!preview&&schedule.job&&<ScheduleInfo key={schedule.job.id} job={schedule.job} disabled={busy}/>}
      {preview?<Review preview={preview} request={request}/>:
        <fieldset disabled={busy||snippet.removing} className="grid grid-cols-2 min-w-0 gap-3" onChange={()=>setError('')}>
          <Field label="操作">
            <Select ref={initial} value={send?'send':'receive'} onChange={e=>{setSend(e.target.value==='send');setRepeat('');setMinutes(undefined);}}>
              <option value="send">保存快照</option><option value="receive">恢复快照</option>
            </Select>
          </Field>
          <Field label="位置">
            <Select value={place} onChange={e=>{
              const next=e.target.value as typeof place;
              setPlace(next);setSecret('');setPassword('');setRepeat('');setMinutes(undefined);
              snippet.select(next==='file'||next==='webdav'?undefined:next);
            }}>
              <option value="file">本地文件</option><option value="webdav">WebDAV</option>
              {Object.entries(providers).map(([key,name])=><option key={key} value={key}
                disabled={snippet.loading||!!snippet.error}>{name}</option>)}
            </Select>
          </Field>
          {snippet.error&&<Alert className="col-span-2" tone="warning">{snippet.error}<Button size="sm" onClick={snippet.retry}>重试</Button></Alert>}
          {snippet.dest&&<SnippetFields key={place} model={snippet} send={send}/>}
          {web && <>
            <Field className="col-span-2" label="WebDAV 文件地址" hint="使用已有目录，文件名以 .cbsync 结尾。预览时会访问该地址。">
              <Input value={url} type="url" autoComplete="off" placeholder="https://dav.example.org/workspace.cbsync"
                onChange={e=>{setUrl(e.target.value);setSecret('');setMinutes(undefined);}}/>
            </Field>
            <Field label="WebDAV 用户名"><Input value={username} autoComplete="off" onChange={e=>{setUsername(e.target.value);setSecret('');setMinutes(undefined);}}/></Field>
            <Field label="应用密码"><Input type="password" value={secret} autoComplete="new-password" onChange={e=>setSecret(e.target.value)}/></Field>
          </>}
          <Field label="同步口令" className={send?'':'col-span-2'} hint={send?'10 至 128 个字符，请单独保管。':'输入保存此快照时使用的口令。'}>
            <Input type="password" value={password} autoComplete="new-password" onChange={e=>setPassword(e.target.value)}/>
          </Field>
          {send && <Field label="再次输入同步口令" error={mismatch?'两次输入的口令不一致。':undefined}>
            <Input type="password" value={repeat} autoComplete="new-password" onChange={e=>setRepeat(e.target.value)}/>
          </Field>}
          {web&&send&&<Field label="定时上传" className="col-span-2"
            hint={minutes?'仅在客户端运行且已解锁时检查。有变化才上传，不自动下载。':'仅本次上传，不保存应用密码和同步口令。'}>
            <Select value={minutes??''} onChange={e=>setMinutes(syncIntervals.find(n=>String(n)===e.target.value))}>
              <option value="">仅本次</option>
              {syncIntervals.map(n=><option key={n} value={n}>{intervalName(n)}</option>)}
            </Select>
          </Field>}
          <div className="col-span-2 space-y-2 text-[length:var(--cb-font-sm)] leading-normal">
            {send?<label className="flex items-center gap-2"><input type="checkbox" checked={sql}
              onChange={e=>setSql(e.target.checked)}/>包含收藏的 SQL</label>:
              <label className="flex items-center gap-2"><input type="checkbox" checked={settings}
                onChange={e=>setSettings(e.target.checked)}/>应用快照中的主题、布局、编辑器和插件语言设置</label>}
            {send&&sql&&<Alert tone="warning">SQL 正文和说明可能包含密码或业务数据，请先检查收藏内容。</Alert>}
            <p className="text-[var(--cb-secondary)]">{send?
              '包含连接地址、用户名、分组、标签、固定对象和界面设置。连接凭据、授权和本机文件留在原设备。忘记口令将无法解密。':
              '先预览新增和冲突项。已有连接和收藏的 SQL 会保留。请只恢复自己信任的快照。'}</p>
          </div>
        </fieldset>}
      {error && <Alert ref={problem} tone="danger">{error}</Alert>}
    </DialogBody>
    <DialogFooter>
      {preview && <Button ref={back} disabled={busy} className="mr-auto" onClick={()=>{
        void api.syncCancel().catch(()=>{});setPreview(null);
      }}>返回修改</Button>}
      <Button onClick={cancel}>{busy?'停止':'取消'}</Button>
      <Button variant="primary" busy={busy} disabled={!ready} onClick={()=>void submit()}>
        {preview?(request.scheduleMinutes?'上传并开启定时任务':'确认'+action):online?'预览'+action:'选择文件并预览'}
      </Button>
    </DialogFooter>
  </Dialog>;
}
