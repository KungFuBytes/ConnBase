import React,{useEffect,useRef,useState} from 'react';
import {ArrowUp,Download,Upload,File,FilePlus2,Folder,FolderPlus,Home,Pencil,RefreshCw,Trash2} from 'lucide-react';
import type {VirtualEntry} from '../../../../sdk';
import type {WorkspaceTab,StandaloneFileTab} from '../../../shared/types/workspace';
import type {FileViewAccess,FileTransferProgress,FileViewCommand,FileViewResponse} from '../../../shared/utils/virtualFiles';
import {formatBytes,formatError} from '../../../shared/utils/formatters';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';
import {Alert,Button} from '../../design-system';
import {FileEditor,type FileAction} from './FileEditor';

const kinds={file:'文件',directory:'目录',symlink:'链接',other:'其他'};
type Listing=Extract<FileViewResponse,{type:'directory'}>;

export function VirtualFilesTab({tab}:{tab:WorkspaceTab|StandaloneFileTab}){
  const independent=tab.kind==='standalone-files';
  const status=useAppStore(s=>tab.connectionId?s.statuses[tab.connectionId]:undefined);
  const connectedAt=status?.status==='connected'?status.connectedAt:undefined;
  const [access,setAccess]=useState<FileViewAccess>();
  const [page,setPage]=useState<Listing>();
  const [busy,setBusy]=useState(false);
  const [transfer,setTransfer]=useState<FileTransferProgress>();
  const [stopping,setStopping]=useState(false);
  const operation=useRef<string|undefined>(undefined);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [action,setAction]=useState<FileAction>();
  const current=useRef<string|undefined>(undefined);
  const scroller=useRef<HTMLDivElement>(null);
  const api=getApi().virtualFiles;
  const caps=access?.readOnly?[]:access?.definition.capabilities??[];
  const download=access?.definition.capabilities.includes('download');
  const hasActions=download||caps.includes('rename')||caps.includes('delete');
  useEffect(()=>{
    if(access)return api.onProgress((token,event)=>{
      if(token===access.token && event.requestId===operation.current)setTransfer(event);
    });
  },[api,access]);
  function revoke(){
    const id=current.current;
    current.current=undefined;
    operation.current=undefined;setTransfer(undefined);setStopping(false);
    if(id)void api.close(id).catch(()=>{});
    setAccess(undefined);setPage(undefined);setAction(undefined);setBusy(false);setError('');setNotice('');
  }
  useEffect(()=>revoke,[tab.connectionId,tab.providerId,connectedAt]);
  async function run(command:FileViewCommand,grant=access){
    const id=current.current;
    if(!grant || !id)return;
    setError('');setNotice('');setBusy(true);
    if(command.op==='download'||command.op==='upload'){
      operation.current=command.requestId;
      setTransfer({requestId:command.requestId,direction:command.op,name:command.op==='download'?command.name:'',
        done:0,size:0,committing:false});
    }
    try{
      let result=await api.command(grant.token,command);
      if(current.current!==id)return;
      operation.current=undefined;setTransfer(undefined);
      if(result.type==='downloaded')setNotice('已下载 '+result.name+' · '+formatBytes(result.size));
      if(result.type==='changed'){
        setAction(undefined);setPage(undefined);
        setNotice(command.op==='upload'?'上传完成。':'操作已完成。');
        result=await api.command(grant.token,{op:'list'});
        if(current.current!==id)return;
      }
      if(result.type==='directory'){
        const entries=command.op==='next'?[...(page?.entries??[]),...result.entries]:result.entries;
        setPage({...result,entries});
        if(command.op!=='next' && scroller.current)scroller.current.scrollTop=0;
      }else if(result.type==='preview')setAction({kind:'read',preview:result});
      else if(result.type==='cancelled'){
        if(command.op==='upload'||command.op==='download')setNotice('本次传输已取消。');
        else setError('本次操作已取消。');
      }
    }catch(e){
      if(current.current===id)setError(formatError(e));
    }finally{
      if(current.current===id){
        operation.current=undefined;setTransfer(undefined);setStopping(false);setBusy(false);
      }
    }
  }
  async function open(){
    if(!tab.providerId || current.current)return;
    const target=independent?{pluginId:tab.toolId,revision:tab.revision}
      :connectedAt?{connectionId:tab.connectionId,connectedAt}:undefined;
    if(!target)return;
    const requestId=crypto.randomUUID();
    current.current=requestId;
    setBusy(true);setError('');setNotice('');
    try{
      const grant=await api.open({...target,providerId:tab.providerId,requestId});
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
      {independent && <span className="text-[var(--cb-secondary)]">独立文件服务 · {tab.toolId}</span>}
      {independent || connectedAt?<Button variant="primary" disabled={busy} onClick={open}>{busy?'等待确认…':'授权浏览'}</Button>:<Alert>请先连接。</Alert>}
      {busy && <Button onClick={revoke}>取消</Button>}
    </div>}
    {access && <>
      <div className="cbui-row">
        <Button size="sm" disabled={busy||!parent} onClick={()=>run({op:'root'})} title="根目录" aria-label="根目录"><Home size={15}/></Button>
        <Button size="sm" disabled={busy||!parent} onClick={()=>run({op:'up'})} title="上一级" aria-label="上一级"><ArrowUp size={15}/></Button>
        <code className="flex-1 min-w-24 truncate select-text" title={page?.uri}>{decodeURIComponent(page?.uri??access.definition.rootUri)}</code>
        <Button size="sm" disabled={busy} onClick={()=>run({op:'list'})}><RefreshCw size={14}/>刷新</Button>
        {caps.includes('upload')&&<Button size="sm" disabled={busy||!page} onClick={()=>run({op:'upload',requestId:crypto.randomUUID()})}>
          <Upload size={14}/>上传文件
        </Button>}
        {caps.includes('mkdir') && <Button size="sm" disabled={busy||!page} onClick={()=>edit({kind:'mkdir'})}><FolderPlus size={15}/>新建目录</Button>}
        {caps.includes('write') && <Button size="sm" disabled={busy||!page} onClick={()=>edit({kind:'new'})}><FilePlus2 size={15}/>新建文件</Button>}
      </div>
    </>}
    {transfer&&<div className="cbui-row flex-wrap" aria-label="文件传输">
      <span className="truncate min-w-24 flex-1" title={transfer.name}>
        {transfer.committing?'正在提交':transfer.direction==='upload'?'上传':'下载'} <bdi>{transfer.name||'选择文件…'}</bdi>
      </span>
      <div role="progressbar" aria-label="传输进度" aria-valuemin={0} aria-valuemax={transfer.size||1}
        aria-valuenow={transfer.size?transfer.done:transfer.committing?1:undefined}
        className="w-32 h-1.5 overflow-hidden rounded-sm bg-[var(--cb-border)]">
        <div className="h-full bg-[var(--cb-accent)]"
          style={{width:(transfer.size?100*transfer.done/transfer.size:transfer.committing?100:0)+'%'}}/>
      </div>
      <span className="text-xs text-[var(--cb-muted)] tabular-nums">
        {formatBytes(transfer.done)} / {transfer.size?formatBytes(transfer.size):'—'}
      </span>
      <Button size="sm" disabled={transfer.committing||stopping} onClick={async()=>{
        setStopping(true);
        try{await api.cancel(access!.token,transfer.requestId);}
        catch{if(operation.current===transfer.requestId)setError('无法确认取消，请核对传输结果。');}
      }}>{stopping?'正在取消…':'取消传输'}</Button>
    </div>}
    {error&&!action && <Alert tone="danger">{error}</Alert>}
    {notice && <div role="status" className="break-all text-[var(--cb-secondary)]">{notice}</div>}
    {access && page && <>
      <div ref={scroller} className="flex-1 min-h-0 overflow-auto rounded border border-[var(--cb-border)]">
        <table className="cbui-table table-fixed min-w-[620px] w-full" aria-label="目录内容">
          <thead className="sticky top-0 z-10"><tr>
            <th>名称</th><th className="w-[60px]">类型</th><th className="w-[92px]" data-type="number">大小</th>
            <th className="w-[160px]">修改时间</th>{hasActions&&<th className="w-[144px]">操作</th>}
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
              {hasActions&&<td className="whitespace-nowrap">
                {download&&entry.kind==='file'&&<Button variant="ghost" size="sm" title="下载" aria-label={'下载 '+entry.name}
                  disabled={busy} onClick={()=>run({op:'download',name:entry.name,requestId:crypto.randomUUID()})}><Download size={14}/></Button>}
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
        {busy&&!transfer&&<span role="status">正在处理…</span>}
      </footer>
      {action&&<FileEditor action={action} entries={page.entries} error={error} busy={busy} close={()=>edit()}
        writable={caps.includes('write')} canDelete={caps.includes('delete')} execute={command=>void run(command)}/>}
    </>}
  </section>;
}
