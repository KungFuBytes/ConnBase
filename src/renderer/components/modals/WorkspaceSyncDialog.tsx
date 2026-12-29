import React,{useEffect,useRef,useState} from 'react';
import {Cloud} from 'lucide-react';
import {objectLabel,S3Fields,useS3Fields} from './S3Fields';
import {ExtrasReview} from './ExtrasReview';
import {NetworkReview} from './NetworkReview';
import {ScopeEditor,preferenceSummary,scopeSummary} from './ScopeEditor';
import {initialScope,type SyncCatalog,type SyncScope,syncIntervals,type SyncInterval,type SyncCounts,type SyncPreview,type SyncRequest} from '../../../shared/types/sync';
import {intervalName,ScheduleInfo,type useSyncSchedule} from './SyncSchedule';
import type {SnippetProvider,SnippetRef} from '../../../shared/types/sync';
import {providers,SnippetFields,SnippetReview,SnippetSaved,useSnippetFields} from './SnippetFields';
import {formatError} from '../../../shared/utils/formatters';
import {Alert,Button,Dialog,DialogBody,DialogFooter,Field,Input,Select} from '../../design-system';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';

function Summary({counts}: {counts:SyncCounts}){
  const items=[
    counts.connections&&counts.connections+' 条连接',counts.profiles&&counts.profiles+' 项网络配置',
    counts.groups&&counts.groups+' 个分组',counts.tags&&counts.tags+' 个标签',
    counts.snippets&&counts.snippets+' 条收藏 SQL',counts.pins&&counts.pins+' 个固定对象',
    counts.models&&counts.models+' 个模型',counts.panels&&counts.panels+' 项面板设置',
  ].filter(Boolean);
  return items.length?<p>{items.join(' · ')}</p>:null;
}
function Review({preview:p,request:r}:{preview:SyncPreview;request:SyncRequest}){
  const send=r.direction==='send';
  const copies=p.counts.conflicts.filter(r=>r.kind!=='panel');
  return <div className="space-y-3 text-[length:var(--cb-font-sm)] leading-normal" role="status">
    <div><div className="font-medium">{send?'保存到':'读取自'}</div>
      <p className="break-all select-text" dir="ltr">{r.destination.kind==='s3'?objectLabel(p.location):p.location}</p>
      {!send && <p>创建于 {new Date(p.createdAt).toLocaleString()}</p>}</div>
    {r.destination.kind==='s3'&&<p>S3 · 签名区域 {r.destination.region||'us-east-1'} · {r.destination.objectKey.endsWith('.zip')?'加密快照 ZIP':'加密快照'}</p>}
    {r.destination.kind==='snippet'&&<SnippetReview dest={r.destination} send={send}/>}
    {r.scheduleMinutes&&<Alert tone="info">
      {p.scheduleEffect==='replace'?'替换本机原有定时任务。':''}本次上传成功后，{intervalName(r.scheduleMinutes)}检查一次。
      有变化时按本次范围替换远端文件。{r.scope.connections==='all'?'包括以后新增的连接。':'只跟踪选中的连接。'}
      {r.scope.snippets==='all'?'包括以后收藏的 SQL。':r.scope.snippets.length?'只跟踪选中的 SQL。':'不含收藏 SQL。'}
      {r.scope.profiles==='all'&&'包括以后新增的网络配置。'}
      {r.scope.models==='all'&&'包括以后新增的模型配置。'}
      {!!p.panels.length&&'包括已选面板设置的新值。'}
      {!!p.logins.length&&'仅上传本次确认的凭据，凭据变化后暂停。'}
      {r.destination.kind==='s3'?'S3 访问凭据和同步口令仅加密保存在本机。':'应用密码和同步口令仅加密保存在本机。'}
    </Alert>}
    {p.scheduleEffect==='remove'&&<Alert tone="warning">仅上传这一次。成功后将关闭同一目标的定时上传并移除本机保存的同步凭据。</Alert>}
    {p.scheduleEffect==='pause'&&<Alert tone="warning">恢复后将暂停本机定时上传。请核对恢复内容和地址后重新设置。</Alert>}
    {p.destinationCounts && <Alert tone="warning">
      <div>上传后将替换远端快照。当前远端内容如下
      <Summary counts={p.destinationCounts}/></div>
    </Alert>}
    <div><div className="font-medium">{send?'本次保存':'本机将写入'}</div><Summary counts={p.counts}/>
      {!!p.counts.skipped && <p>已跳过 {p.counts.skipped} 个相同项。</p>}
      {!!Object.keys(p.settings).length&&<p>{preferenceSummary(p.settings)}</p>}
      {!!p.detached&&<p>{p.detached} 条 SQL 未绑定连接，不含库名。</p>}
      {p.partial&&r.destination.kind!=='file'&&<Alert tone="warning">仅恢复所选内容。完整恢复后才能更新这份远端快照。</Alert>}
    </div>
    {!!(p.items.length||p.titles.length) && <details>
      <summary className="cursor-pointer">查看快照中的连接和 SQL 标题</summary>
      <ul className="max-h-36 overflow-y-auto break-all select-text" tabIndex={0}>
        {p.items.map((c,i)=><li key={'c'+i}>{c.name} · {c.type} · {c.env.toUpperCase()}{c.host?' · '+c.host+(c.port?':'+c.port:''):''}{c.route&&' · '+c.route.join(' → ')}</li>)}
        {p.titles.map((t,i)=><li key={'s'+i}>SQL · {t}</li>)}
      </ul>
    </details>}
    {!!copies.length && <div>
      <div className="font-medium">同名内容有差异，保留本机原件并另存 {copies.length} 份副本</div>
      <ul className="max-h-32 overflow-y-auto break-all" tabIndex={0}>
        {copies.map((row,i)=><li key={i}>{row.kind==='connection'?'连接':row.kind==='profile'?'网络配置':row.kind==='model'?'AI 模型':'SQL'} · {row.copy}</li>)}
      </ul>
    </div>}
    <ExtrasReview preview={p} send={send}/>
    <NetworkReview preview={p} send={send}/>
    {!send && !!(p.items.length||p.titles.length||p.profiles.length) && <Alert tone="info">核对目标，补齐缺少的凭据和证书。不会自动执行 SQL 或连接数据库。</Alert>}
  </div>;
}

export function WorkspaceSyncDialog({close,schedule}:{close:()=>void;schedule:ReturnType<typeof useSyncSchedule>}){
  const [minutes,setMinutes]=useState<SyncInterval>();
  const [send,setSend]=useState(true);
  const [place,setPlace]=useState<'file'|'webdav'|'s3'|SnippetProvider>('file');
  const snippet=useSnippetFields();
  const [result,setResult]=useState<SnippetRef>();
  const web=place==='webdav',object=place==='s3',online=place!=='file';
  const s3=useS3Fields(object,()=>setMinutes(undefined));
  const [url,setUrl]=useState(''),[username,setUsername]=useState(''),[secret,setSecret]=useState('');
  const [password,setPassword]=useState(''),[repeat,setRepeat]=useState('');
  const [scope,setScope]=useState<SyncScope>(()=>initialScope(true));
  const [picker,setPicker]=useState<SyncCatalog>();
  const sql=scope.snippets==='all'||scope.snippets.length>0;
  const [preview,setPreview]=useState<SyncPreview|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const initial=useRef<HTMLSelectElement>(null);
  const choose=useRef<HTMLButtonElement>(null);
  const back=useRef<HTMLButtonElement>(null);
  const problem=useRef<HTMLDivElement>(null);
  useEffect(()=>{if(preview)back.current?.focus();},[preview]);
  useEffect(()=>{if(error)problem.current?.scrollIntoView({block:'nearest'});},[error]);
  const api=getApi().workspace;
  const request:SyncRequest={direction:send?'send':'receive',password,scope,
    scheduleMinutes:send&&(web||object)?minutes:undefined,
    destination:object?s3.dest:snippet.dest??(web?{kind:'webdav',url:url.trim(),username:username.trim(),secret}:{kind:'file'})};
  const action=send?(online?'上传':'保存'):'恢复';
  const mismatch=send && !!repeat && repeat!==password;
  const ready=!preview?.selectionRequired&&!s3.busy&&(!object||s3.ready)&&!snippet.removing && !!password.trim() && Array.from(password).length>=10 && Array.from(password).length<=128 &&
    (!send||password===repeat) && (!web||!!url.trim()&&!!username.trim()&&!!secret.trim()) &&
    (!snippet.dest || (!!snippet.dest.token.trim()||!!snippet.profile?.hasToken) &&
      (send||!!snippet.dest.id) && (snippet.dest.provider!=='gitlab'||!!snippet.dest.instance.trim()));
  const cancel=()=>{
    void api.syncCancel().catch(()=>{});
    if(!busy&&!s3.busy)close();
  };
  const discardPreview=()=>{
    setPreview(null);
    if(!send)setScope({...initialScope(false),settings:scope.settings==='all'?'all':[]});
  };
  const edit=async()=>{
    setError('');setBusy(true);
    try{setPicker(send?await api.syncCatalog():preview?.catalog);}
    catch(e){setError(formatError(e));}
    finally{setBusy(false);}
  };
  const leavePicker=()=>{
    setPicker(undefined);
    requestAnimationFrame(()=>choose.current?.focus());
  };
  const update=async(next:SyncScope)=>{
    if(send){setScope(next);leavePicker();return;}
    if(!preview||busy)return;
    setBusy(true);
    try{
      const refreshed=await api.syncPreview({...request,scope:next},preview.id);
      if(!refreshed)throw Error('预览已失效，请重新预览。');
      setScope(next);setPreview(refreshed);
    }catch(e){discardPreview();setError(formatError(e));}
    finally{setPicker(undefined);setBusy(false);}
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
        detail:send?undefined:preview.panels.length?'请重新打开面板读取恢复的设置。':
          preview.items.length?'已有连接与凭据已保留。请核对新增连接后再使用。':undefined});
      close();
    }catch(e){
      setError(formatError(e));
      discardPreview();
    }finally{setBusy(false);}
  };
  if(picker)return <Dialog key="scope" open title={send?'选择保存内容':'选择恢复内容'} width={556} icon={<Cloud size={18}/>}
    onClose={()=>busy?cancel():leavePicker()}>
    <ScopeEditor scope={scope} catalog={picker} busy={busy} send={send} cancel={leavePicker} confirm={next=>void update(next)}/>
  </Dialog>;
  if(result)return <Dialog open title="同步工作台" width={496} icon={<Cloud size={18}/>} onClose={close}>
    <DialogBody><SnippetSaved result={result}/></DialogBody>
    <DialogFooter><Button variant="primary" onClick={close}>完成</Button></DialogFooter>
  </Dialog>;
  return <Dialog open title="同步工作台" width={556} icon={<Cloud size={18}/>} initialFocusRef={initial} onClose={cancel}>
    <DialogBody>
      {!preview&&schedule.failed&&<Alert tone="warning">无法读取定时上传状态。<Button size="sm" onClick={schedule.refresh}>重试</Button></Alert>}
      {!preview&&schedule.job&&<ScheduleInfo key={schedule.job.id} job={schedule.job} disabled={busy||s3.busy}/>}
      {preview?<><Review preview={preview} request={request}/>
        {!send&&<Button ref={choose} className="mt-3" size="sm" disabled={busy} onClick={()=>void edit()}>选择恢复内容</Button>}
      </>:
        <fieldset disabled={busy||s3.busy||snippet.removing} className="grid grid-cols-2 min-w-0 gap-3" onChange={()=>setError('')}>
          <Field label="操作">
            <Select ref={initial} value={send?'send':'receive'} onChange={e=>{setSend(e.target.value==='send');setScope(initialScope(e.target.value==='send'));setRepeat('');setMinutes(undefined);}}>
              <option value="send">保存快照</option><option value="receive">恢复快照</option>
            </Select>
          </Field>
          <Field label="位置">
            <Select value={place} onChange={e=>{
              const next=e.target.value as typeof place;
              setPlace(next);setSecret('');setPassword('');setRepeat('');setMinutes(undefined);
              snippet.select(next==='file'||next==='webdav'||next==='s3'?undefined:next);
            }}>
              <option value="file">本地文件</option><option value="webdav">WebDAV</option>
              <option value="s3">S3 兼容对象存储</option>
              {Object.entries(providers).map(([key,name])=><option key={key} value={key}
                disabled={snippet.loading||!!snippet.error}>{name}</option>)}
            </Select>
          </Field>
          {snippet.error&&<Alert className="col-span-2" tone="warning">{snippet.error}<Button size="sm" onClick={snippet.retry}>重试</Button></Alert>}
          {snippet.dest&&<SnippetFields key={place} model={snippet} send={send}/>}
          {object&&<S3Fields model={s3}/>}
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
          {(web||object)&&send&&<Field label="定时上传" className="col-span-2"
            hint={minutes?'仅在客户端运行且已解锁时检查。有变化才上传，不自动下载。':object?'仅本次上传，不保存同步口令。':'仅本次上传，不保存应用密码和同步口令。'}>
            <Select value={minutes??''} onChange={e=>setMinutes(syncIntervals.find(n=>String(n)===e.target.value))}>
              <option value="">仅本次</option>
              {syncIntervals.map(n=><option key={n} value={n}>{intervalName(n)}</option>)}
            </Select>
          </Field>}
          <div className="col-span-2 space-y-2 text-[length:var(--cb-font-sm)] leading-normal">
            {send?<div className="flex flex-wrap items-center gap-2">
              <label className="mr-auto flex items-center gap-2"><input type="checkbox" checked={sql}
                onChange={e=>setScope({...scope,snippets:e.target.checked?'all':[]})}/>包含收藏的 SQL</label>
              <Button ref={choose} size="sm" onClick={()=>void edit()}>选择保存内容</Button>
            </div>:
              <label className="flex items-center gap-2"><input type="checkbox" checked={scope.settings==='all'}
                onChange={e=>setScope({...scope,settings:e.target.checked?'all':[]})}/>应用快照中的主题、布局、编辑器和插件语言设置</label>}
            {send&&<p>{scopeSummary(scope)}{scope.pins?'':' · 不含固定对象'}</p>}
            {send&&sql&&<Alert tone="warning">SQL 正文和说明可能包含密码或业务数据，请先检查收藏内容。</Alert>}
            <p className="text-[var(--cb-secondary)]">{send?
              '连接含地址和用户名。网络配置、AI 模型、面板设置和凭据需单独选择。授权与文件留在本机。忘记口令将无法解密。':
              '预览后可逐项选择连接、凭据、模型和面板等内容。选中的同名面板设置会被替换。请只恢复自己信任的快照。'}</p>
          </div>
        </fieldset>}
      {error && <Alert ref={problem} tone="danger">{error}</Alert>}
    </DialogBody>
    <DialogFooter>
      {preview && <Button ref={back} disabled={busy} className="mr-auto" onClick={()=>{
        void api.syncCancel().catch(()=>{});discardPreview();
      }}>返回修改</Button>}
      <Button onClick={cancel}>{busy||s3.busy?'停止':'取消'}</Button>
      <Button variant="primary" busy={busy} disabled={!ready} onClick={()=>void submit()}>
        {preview?(request.scheduleMinutes?'上传并开启定时任务':'确认'+action):online?'预览'+action:'选择文件并预览'}
      </Button>
    </DialogFooter>
  </Dialog>;
}
