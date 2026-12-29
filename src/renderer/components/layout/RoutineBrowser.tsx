import {useCallback,useEffect,useState,type MouseEvent} from 'react';
import {Blocks,ChevronDown,ChevronRight,Code2,Search} from 'lucide-react';
import {boundToolsFor,connectorFor} from '../../../shared/plugins/catalog';
import type {ConnectionConfig} from '../../../shared/types/connection';
import {routineKey,routineLabel,type SqlRoutine} from '../../../shared/types/toolBindings';
import {Button,Field,Input,Select} from '../../design-system';
import {useAppStore} from '../../store/useAppStore';
import {getApi} from '../../services/api';
import {useCatalogDatabases} from '../workbench/useCatalogDatabases';
import {TableActionMenu,type MenuAnchor} from './TableActionMenu';

type Props={connection:ConnectionConfig};
const limit=30;
type Query={database:string;query:string;offset:number};
type Page={input:Query;items:SqlRoutine[];hasMore:boolean;error?:string};
type Menu=MenuAnchor & {item:SqlRoutine};

export function RoutineFolder({connection}:Props) {
  const provider=useAppStore(s=>connectorFor(s.plugins,connection));
  const session=useAppStore(s=>s.statuses[connection.id]);
  const [open,toggle]=useState(false);
  if(session?.status!=='connected' || !provider?.available ||
    !['sql.catalog-search','sql.routines'].every(c=>provider.profile.capabilities.includes(c)))return null;
  const Icon=open?ChevronDown:ChevronRight;
  return <div className="min-w-0 pl-5 pr-2">
    <button className="flex items-center gap-1.5 w-full py-1 rounded text-xs hover:bg-[var(--cb-hover)]"
      aria-expanded={open} onClick={()=>toggle(!open)}>
      <Icon size={14}/><Code2 size={14}/>函数和存储过程
    </button>
    {open && <RoutineBrowser key={session.connectedAt} connection={connection}/>}
  </div>;
}

export function RoutineBrowser({connection,choose}:Props & {choose?:(target:SqlRoutine)=>void}) {
  const connectionId=connection.id;
  const session=useAppStore(s=>s.statuses[connectionId]);
  const plugins=useAppStore(s=>s.plugins);
  const roles=boundToolsFor(plugins,connection).filter(r=>r.binding.access==='routine');
  const {names,error,retry}=useCatalogDatabases(connectionId,session);
  const [search,setSearch]=useState('');
  const [requested,setRequested]=useState<Query>();
  const [response,setResponse]=useState<Page>();
  const [menu,setMenu]=useState<Menu>();
  const dismiss=useCallback(()=>setMenu(undefined),[]);
  const database=requested?.database??(names.length===1?names[0]:connection.database??'');
  const allowed=names.includes(database);
  const page=allowed && response?.input===requested?response:undefined;

  useEffect(()=>{
    if(allowed && !requested)setRequested({database,query:'',offset:0});
  },[allowed,database,requested]);
  useEffect(()=>{
    if(!allowed || !requested || session?.status!=='connected')return;
    let alive=true,pending=true;
    const request={connectionId,requestId:crypto.randomUUID()};
    const api=getApi().sql;
    const failed=(error:string)=>{if(alive)setResponse({input:requested,items:[],hasMore:false,error});};
    void api.catalog({...request,action:'routines',...requested,limit}).then(result=>{
      if(!alive)return;
      if(result.kind==='routines')setResponse({input:requested,items:result.items,hasMore:result.hasMore});
      else failed(result.kind==='error'?result.message:'未能读取例程，请重新查找。');
    }).catch(()=>failed('无法读取例程，请检查连接后重试。')).finally(()=>{pending=false;});
    return ()=>{
      alive=false;
      if(pending)void api.catalog({...request,action:'cancel'}).catch(()=>{});
    };
  },[connectionId,session,requested,allowed]);

  const request=(database:string,offset=0,query=search)=>{
    dismiss();
    setRequested({database,query,offset});
  };
  const open=(item:SqlRoutine,e:MouseEvent<HTMLButtonElement>)=>{
    e.preventDefault();e.stopPropagation();
    if(choose)return choose(item);
    const trigger=e.currentTarget,rect=trigger.getBoundingClientRect();
    setMenu({item,trigger,x:e.clientX||rect.left,y:e.clientY||rect.bottom});
  };
  return <div className="min-w-0 grid gap-1.5 py-1 text-xs">
    <Field label="例程所在库">
      <Select value={allowed?database:''} onChange={e=>request(e.currentTarget.value)}>
        <option disabled value="">选择数据库</option>
        {names.map(n=><option key={n} value={n}>{n}</option>)}
      </Select>
    </Field>
    {error && <div role="alert" className="ct-error break-all">{error}
      <Button size="sm" onClick={retry}>重试</Button></div>}
    <div className="flex items-center gap-1">
      <Input className="min-w-0 flex-1" aria-label="筛选例程名" placeholder="函数或存储过程名"
        maxLength={128} value={search} onChange={e=>setSearch(e.target.value)}
        onKeyDown={e=>{if(allowed && e.key==='Enter' && !e.nativeEvent.isComposing){
          e.preventDefault();request(database);
        }}}/>
      <Button size="sm" aria-label="查找例程" title="查找例程" disabled={!allowed}
        onClick={()=>request(database)}><Search size={14}/></Button>
    </div>
    {allowed && !page && <p role="status">正在读取例程…</p>}
    {page?.error?<p role="alert" className="ct-error break-all">{page.error}</p>:page && <>
      {!page.items.length && <p>未找到可见的函数或存储过程。</p>}
      {!choose && !!page.items.length && !roles.length &&
        <p>安装或启用支持此连接的例程工具后可打开。</p>}
      <div className="grid min-w-0 max-h-64 overflow-y-auto">
        {page.items.map(item=>{
          const label=routineLabel(item);
          return <button type="button" key={routineKey(item)} title={label} aria-label={label}
            disabled={!choose && !roles.length} aria-haspopup={choose?undefined:'menu'}
            className="grid gap-0.5 min-w-0 px-1.5 py-1 rounded text-left enabled:hover:bg-[var(--cb-hover)]"
            onClick={e=>open(item,e)} onContextMenu={e=>{e.preventDefault();if(!choose)open(item,e);}}
            onKeyDown={e=>{if(!choose && ((e.key==='F10' && e.shiftKey)||e.key==='ContextMenu')){
              e.preventDefault();e.currentTarget.click();
            }}}>
            <span className="break-all">{item.name}{item.signature}</span>
            <span className="break-all text-[var(--cb-secondary)]">
              {[item.type==='procedure'?'存储过程':'函数',item.schema,item.packageName].filter(Boolean).join(' · ')}
            </span>
          </button>;
        })}
      </div>
      {(page.input.offset>0 || page.hasMore) && <div className="flex flex-wrap items-center gap-1">
        <Button size="sm" disabled={!page.input.offset}
          onClick={()=>request(database,page.input.offset-limit,page.input.query)}>上一页</Button>
        <span>{1+page.input.offset/limit}</span>
        <Button size="sm" disabled={!page.hasMore || page.input.offset+limit>1000000}
          onClick={()=>request(database,page.input.offset+limit,page.input.query)}>下一页</Button>
      </div>}
    </>}
    {menu && !!roles.length && page?.items.includes(menu.item) && <TableActionMenu anchor={menu} dismiss={dismiss}
      caption={database} table={routineLabel(menu.item)} actions={roles.map(({tool,binding})=>({
        label:tool.name+' · '+binding.label+(roles.some(r=>r.tool.id!==tool.id && r.tool.name===tool.name &&
          r.binding.label===binding.label)?' · '+tool.id:''),
        icon:<Blocks size={14}/>,
        run:()=>{
          const current=useAppStore.getState();
          if(session!==current.statuses[connectionId] || current.plugins!==plugins ||
            current.connections.find(c=>c.id===connectionId)!==connection)return;
          current.launchBinding({connectionId,id:tool.id,role:binding.role,routine:menu.item});
        },
      }))}/>}
  </div>;
}
