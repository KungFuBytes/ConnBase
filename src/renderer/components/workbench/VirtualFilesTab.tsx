import React,{useEffect,useRef,useState} from 'react';
import {ArrowUp,File,FilePlus2,Folder,FolderPlus,Home,Pencil,RefreshCw,Trash2} from 'lucide-react';
import type {VirtualEntry} from '../../../../sdk';
import type {WorkspaceTab} from '../../../shared/types/workspace';
import type {FileViewAccess,FileViewCommand,FileViewResponse} from '../../../shared/utils/virtualFiles';
import {formatBytes,formatError} from '../../../shared/utils/formatters';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';
import {Alert,Button} from '../../design-system';
import {FileEditor,type FileAction} from './FileEditor';

const kinds={file:'文件',directory:'目录',symlink:'链接',other:'其他'};
type Listing=Extract<FileViewResponse,{type:'directory'}>;

export function VirtualFilesTab({tab}:{tab:WorkspaceTab}){
  const status=useAppStore(s=>s.statuses[tab.connectionId]);
  const connectedAt=status?.status==='connected'?status.connectedAt:undefined;
  const [access,setAccess]=useState<FileViewAccess>();
  const [page,setPage]=useState<Listing>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [action,setAction]=useState<FileAction>();
  const current=useRef<string|undefined>(undefined);
  const scroller=useRef<HTMLDivElement>(null);
  const api=getApi().virtualFiles;
  const caps=access?.readOnly?[]:access?.definition.capabilities??[];
  function revoke(){
    const id=current.current;
    current.current=undefined;
    if(id)void api.close(id).catch(()=>{});
    setAccess(undefined);setPage(undefined);setAction(undefined);setBusy(false);setError('');setNotice('');
  }
  useEffect(()=>revoke,[tab.connectionId,tab.providerId,connectedAt]);
  async function run(command:FileViewCommand,grant=access){
    const id=current.current;
    if(!grant || !id)return;
    setError('');setNotice('');setBusy(true);
    try{
      let result=await api.command(grant.token,command);
      if(current.current!==id)return;
      if(result.type==='changed'){
        setAction(undefined);setPage(undefined);
        setNotice('操作已完成。');
        result=await api.command(grant.token,{op:'list'});
        if(current.current!==id)return;
      }
      if(result.type==='directory'){
        const entries=command.op==='next'?[...(page?.entries??[]),...result.entries]:result.entries;
        setPage({...result,entries});
        if(command.op!=='next' && scroller.current)scroller.current.scrollTop=0;
      }else if(result.type==='preview')setAction({kind:'read',preview:result});
      else if(result.type==='cancelled')setError('本次操作已取消。');
    }catch(e){
      if(current.current===id)setError(formatError(e));
    }finally{if(current.current===id)setBusy(false);}
  }
  async function open(){
    if(!connectedAt || !tab.providerId || current.current)return;
    const requestId=crypto.randomUUID();
    current.current=requestId;
    setBusy(true);setError('');setNotice('');
    try{
      const grant=await api.open({connectionId:tab.connectionId,providerId:tab.providerId,connectedAt,requestId});
      if(current.current!==requestId)return;
      if(!grant){revoke();setNotice('已取消浏览。');return;}
      setAccess(grant);
      await run({op:'list'},grant);
    }catch(e){
      if(current.current===requestId){revoke();setError(formatError(e));}
    }
  }
  function edit(value?:FileAction){setAction(value);setError('');setNotice('');}
  const visit=(entry:VirtualEntry)=>run({op:entry.kind==='directory'?'enter':'read',name:entry.name});
  const parent=page && page.uri!==access?.definition.rootUri;
  return <section aria-label="文件浏览器" className="cbui-stack p-3 h-full min-h-0">
    <header className="cbui-row">
      <Folder size={17} className="shrink-0 text-[var(--cb-accent)]"/>
      <strong className="truncate flex-1" title={tab.title}>{tab.title}</strong>
      {access?.readOnly && <span className="text-[var(--cb-muted)]">只读</span>}
      {access && <Button size="sm" onClick={revoke}>撤销访问</Button>}
    </header>
    {!access && <div className="cbui-row">
      {connectedAt?<Button variant="primary" disabled={busy} onClick={open}>{busy?'等待确认…':'授权浏览'}</Button>:<Alert>请先连接。</Alert>}
      {busy && <Button onClick={revoke}>取消</Button>}
    </div>}
    {access && <>
      <div className="cbui-row">
        <Button size="sm" disabled={busy||!parent} onClick={()=>run({op:'root'})} title="根目录" aria-label="根目录"><Home size={15}/></Button>
        <Button size="sm" disabled={busy||!parent} onClick={()=>run({op:'up'})} title="上一级" aria-label="上一级"><ArrowUp size={15}/></Button>
        <code className="flex-1 min-w-24 truncate select-text" title={page?.uri}>{decodeURIComponent(page?.uri??access.definition.rootUri)}</code>
        <Button size="sm" disabled={busy} onClick={()=>run({op:'list'})}><RefreshCw size={14}/>刷新</Button>
        {caps.includes('mkdir') && <Button size="sm" disabled={busy||!page} onClick={()=>edit({kind:'mkdir'})}><FolderPlus size={15}/>新建目录</Button>}
        {caps.includes('write') && <Button size="sm" disabled={busy||!page} onClick={()=>edit({kind:'new'})}><FilePlus2 size={15}/>新建文件</Button>}
      </div>
    </>}
    {error&&!action && <Alert tone="danger">{error}</Alert>}
    {notice && <div role="status" className="text-[var(--cb-secondary)]">{notice}</div>}
    {access && page && <>
      <div ref={scroller} className="flex-1 min-h-0 overflow-auto rounded border border-[var(--cb-border)]">
        <table className="cbui-table table-fixed min-w-[550px] w-full" aria-label="目录内容">
          <thead className="sticky top-0 z-10"><tr>
            <th>名称</th><th className="w-16">类型</th><th className="w-24" data-type="number">大小</th>
            <th className="w-40">修改时间</th>{!!caps.length&&<th className="w-24">操作</th>}
          </tr></thead>
          <tbody>{page.entries.map(entry=>{
            const regular=entry.kind==='directory'||entry.kind==='file';
            const Icon=entry.kind==='directory'?Folder:File;
            return <tr key={entry.uri}>
              <td><button type="button" className="flex items-center gap-2 w-full text-left disabled:text-[var(--cb-muted)] hover:underline"
                disabled={!regular||busy} title={entry.name} onClick={()=>visit(entry)}>
                <Icon size={15} className="shrink-0 text-[var(--cb-accent)]"/><bdi className="truncate">{entry.name}</bdi>
              </button></td>
              <td>{kinds[entry.kind]}</td>
              <td data-type="number">{entry.size===undefined?'—':formatBytes(entry.size)}</td>
              <td title={entry.modifiedAt}>{entry.modifiedAt?new Date(entry.modifiedAt).toLocaleString('zh-CN',{hour12:false}):'—'}</td>
              {!!caps.length&&<td className="whitespace-nowrap">
                {regular && caps.includes('rename') && <Button variant="ghost" size="sm" title="重命名" aria-label={'重命名 '+entry.name}
                  disabled={busy} onClick={()=>edit({kind:'rename',entry})}><Pencil size={14}/></Button>}
                {regular && caps.includes('delete') && <Button variant="ghost" size="sm" title="删除" aria-label={'删除 '+entry.name}
                  disabled={busy} onClick={()=>edit({kind:'delete',entry})}><Trash2 size={14}/></Button>}
              </td>}
            </tr>;
          })}</tbody>
        </table>
        {!page.entries.length && <p className="p-4 text-[var(--cb-muted)]">目录为空</p>}
      </div>
      <footer className="cbui-row text-[var(--cb-secondary)]">
        <span>已显示 {page.entries.length} 项</span>
        {page.more && <Button size="sm" disabled={busy} onClick={()=>run({op:'next'})}>加载更多</Button>}
        {busy&&<span role="status">正在处理…</span>}
      </footer>
      {action&&<FileEditor action={action} entries={page.entries} error={error} busy={busy} close={()=>edit()}
        writable={caps.includes('write')} canDelete={caps.includes('delete')} execute={command=>void run(command)}/>}
    </>}
  </section>;
}
