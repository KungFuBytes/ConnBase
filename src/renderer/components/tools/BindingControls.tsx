import {dataAvailable} from '../../desktop';
import {useLayoutEffect,useRef,useState} from 'react';
import {Button,Field,Select} from '../../design-system';
import {boundActions} from '../../../shared/utils/pluginActions';
import type {BindingPublication} from '../../../shared/types/toolBindings';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';
import {invalidateBindings,onBindingChange} from '../../store/bindingChanges';
import {matchingConnections,matchingConnectors,type ToolPlugin} from '../../../shared/plugins/catalog';
import {connectionBindings,type LocalTool,type ToolBinding} from '../../../shared/types/localTools';
import {sameBindingTable,type BindingLaunch,type BindingTable,type BindingGrant,type BindingRef,type BindingSelection} from '../../../shared/types/toolBindings';
import type {ConnectionConfig} from '../../../shared/types/connection';
import type {ColumnMeta} from '../../../shared/types/database';
import {bindingScope} from './PluginInfo';
import {pluginError} from './ExtensionActions';
import {useCatalogDatabases} from '../workbench/useCatalogDatabases';
import {routineKey,routineLabel,type SqlRoutine} from '../../../shared/types/toolBindings';
import {RoutineBrowser} from '../layout/RoutineBrowser';

export function bindingRef(tool:LocalTool):BindingRef {
  return {id:tool.id,version:tool.version,scriptHash:tool.scriptHash!};
}

type GrantAction=(target?:BindingSelection,planDatabase?:string,routine?:SqlRoutine)=>Promise<void>;

function RoutineScope({config,initial,role,busy,onGrant}:{
  config:ConnectionConfig;initial?:SqlRoutine;role:ToolBinding;busy:boolean;onGrant:GrantAction;
}){
  const [selected,select]=useState<SqlRoutine>();
  const target=initial??selected;
  return target?<div className="grid gap-2">
    <span className="break-all">{routineLabel(target)}</span>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" disabled={busy} onClick={()=>void onGrant(undefined,undefined,target)}>授权{role.label}</Button>
      {!initial && <Button size="sm" disabled={busy} onClick={()=>select(undefined)}>重新选择</Button>}
    </div>
  </div>:<RoutineBrowser connection={config} choose={select}/>;
}

function PlanDatabase({id,role,onGrant,busy}:{id:string;role:ToolBinding;onGrant:GrantAction;busy:boolean}) {
  const session=useAppStore(s=>s.statuses[id]);
  const catalog=useCatalogDatabases(id,session);
  const [database,setDatabase]=useState('');
  const current=catalog.names.includes(database)?database:'';
  return <>
    <div className="flex items-end gap-2 flex-wrap">
      <Field className="min-w-40 flex-1" label={role.label+' · 默认库'}>
        <Select disabled={busy||!catalog.names.length} value={current} onChange={e=>setDatabase(e.target.value)}>
          <option value="">选择默认库</option>
          {catalog.names.map(name=><option key={name} value={name}>{name}</option>)}
        </Select>
      </Field>
      <Button size="sm" disabled={busy} onClick={catalog.retry}>刷新库名</Button>
      <Button size="sm" disabled={busy||!current} onClick={()=>void onGrant(undefined,current)}>授权{role.label}</Button>
    </div>
    {catalog.error && <p role="alert" className="ct-error">{catalog.error}</p>}
    <p>每次获取预计执行计划前，请核对工具提出的 SQL 和涉及的库表。计划可能包含对象名、索引和过滤条件。</p>
  </>;
}

function TableScope({config,role,onGrant,busy,initial,fixed}:{
  config:ConnectionConfig;role:ToolBinding;onGrant:GrantAction;busy:boolean;initial?:BindingTable;fixed?:boolean;
}) {
  const id=config.id;
  const tree=useAppStore(s=>s.sqlTrees[id]);
  const loading=useAppStore(s=>!!s.loadingSchemas[id]);
  const refresh=useAppStore(s=>s.refreshSchema);
  const tables=(tree?.databases??[]).flatMap(db=>{
    const objects=db.schemas?.flatMap(sc=>sc.tables.map(t=>({table:t.name,schema:sc.name}))) ??
      (db.tables??[]).map(t=>({table:t.name,schema:t.schema}));
    return objects.map(t=>({database:db.name,table:t.table,
      ...(config.type==='postgresql' && {schema:t.schema??'public'})}));
  });
  const [key,setKey]=useState(()=>{
    if(!initial)return '';
    const exact=tables.filter(t=>sameBindingTable(t,initial));
    return exact.length===1?JSON.stringify(exact[0]):'';
  });
  const [columns,setColumns]=useState<ColumnMeta[]>([]);
  const [selected,setSelected]=useState<string[]>([]);
  const [limit,setLimit]=useState(20);
  const [problem,setProblem]=useState('');
  const [fetching,setFetching]=useState(false);
  const matches=fixed && initial?tables.filter(t=>sameBindingTable(t,initial)):[];
  const table=fixed && initial?(matches.length===1?matches[0]:undefined):tables.find(t=>JSON.stringify(t)===key);
  const target=table?JSON.stringify(table):'';
  useLayoutEffect(()=>{
    let current=true;
    setProblem('');setColumns([]);setSelected([]);setFetching(!!target);
    if (target) {
      const {database,table,schema}=JSON.parse(target);
      void getApi().sql.getTableStructure(id,database,table,schema).then(result=>{
        if(current) setColumns(result.columns);
      },()=>{if(current) setProblem('无法读取字段，请刷新表目录后重试。');})
        .finally(()=>{if(current) setFetching(false);});
    }
    return ()=>{current=false;};
  },[id,target,tree]);
  const rows=role.access==='rows';
  return <>
    <div className="flex flex-wrap gap-2 items-end">
      <Field label={role.label+' · 数据表'} className="flex-1 min-w-40">
        <Select value={target} disabled={busy||loading||!!(fixed && initial)} onChange={e=>setKey(e.target.value)}>
          <option value="">{loading?'正在读取目录':tables.length?'选择数据表':'请加载表目录'}</option>
          {tables.map(t=><option key={JSON.stringify(t)} value={JSON.stringify(t)}>
            {[t.database,t.schema,t.table].filter(Boolean).join(' / ')}
          </option>)}
        </Select>
      </Field>
      <Button size="sm" disabled={busy||loading} onClick={()=>void refresh(id)}>刷新表目录</Button>
      {rows && <Field label={role.label+' · 行数上限'}>
        <Select value={limit} disabled={busy} onChange={e=>setLimit(Number(e.target.value))}>
          {[1,10,20,50,100,200].map(n=><option key={n} value={n}>{n} 行</option>)}
        </Select>
      </Field>}
    </div>
    {fixed && initial && !table && !loading && <p role="alert">目录中未能唯一定位此表，请刷新后重新核对。</p>}
    {fetching && <div role="status">正在读取字段…</div>}
    {problem && <p role="alert" className="ct-error">{problem}</p>}
    {table && !!columns.length && <>
      <div className="max-h-40 overflow-auto grid gap-1" style={{gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,180px),1fr))'}}>
        {columns.map(({name})=><label key={name} className="flex items-center gap-2 min-w-0">
          <input type="checkbox" disabled={busy||(!selected.includes(name)&&selected.length>=32)}
            checked={selected.includes(name)} onChange={e=>setSelected(e.target.checked?
              [...selected,name]:selected.filter(s=>s!==name))}/>
          <span className="truncate" title={name}>{name}</span>
        </label>)}
      </div>
      <p>{rows?'按整表范围读取所选字段的原值，行顺序不固定。':'只发送字段名、基础类型、可空和主键信息。'}已选 {selected.length} / 32 列</p>
      <div><Button size="sm" disabled={!selected.length||busy} onClick={()=>void onGrant({...table,
        columns:columns.map(c=>c.name).filter(name=>selected.includes(name)),...(rows&&{limit})})}>授权{role.label}</Button></div>
    </>}
  </>;
}

function RoleChoice({tool,plugin,role,busy,grant,update,initial,fixed,choice,choose}:{
  tool:LocalTool;plugin:ToolPlugin;role:ToolBinding;busy:boolean;grant?:BindingGrant;
  choice?:string;choose?:(id:string)=>void;
  update:(action:()=>Promise<unknown>)=>Promise<void>;initial?:BindingLaunch;fixed?:boolean;
}) {
  const {plugins,connections,statuses,connect,newConnection,selectedConnectionId}=useAppStore();
  const options=matchingConnections(plugins,plugin,connections,role.role);
  const matches=matchingConnectors(plugins,plugin,role.role);
  const preferred=initial?.connectionId??selectedConnectionId;
  const [current,setCurrent]=useState(()=>options.find(c=>c.id===preferred)?.id??(options.length===1?options[0].id:''));
  const config=options.find(c=>c.id===(grant?.connectionId??(fixed?initial?.connectionId:choice??current)));
  const status=config && statuses[config.id];
  const scope=grant?.selection;
  const provider=matches[0];
  const approve:GrantAction=async (selection,planDatabase,routine)=>{
    if(!config)return;
    await update(()=>getApi().plugins.grantBinding({tool:bindingRef(tool),role:role.role,connectionId:config.id,
      ...(selection && {selection}),...(planDatabase && {planDatabase}),...(routine && {routine})}));
  };
  return <fieldset className="min-w-0 grid gap-2 py-2 border-t border-[var(--cb-border)]" aria-label={role.label}>
    <div className="flex flex-wrap items-end gap-2">
      <Field label={role.label+' · 连接'} className="min-w-40 flex-1">
        <Select disabled={fixed||busy||(!choose&&!!grant)||!options.length} value={config?.id??''}
          onChange={e=>{setCurrent(e.target.value);choose?.(e.target.value)}}>
          <option value="">{options.length?'选择匹配的连接':'暂无匹配连接'}</option>
          {options.map(c=><option key={c.id} value={c.id}>{c.name} · {c.env.toUpperCase()} · {c.type} · {statuses[c.id]?.status==='connected'?'已连接':'未连接'}</option>)}
        </Select>
      </Field>
      {grant?<Button size="sm" onClick={()=>void update(()=>getApi().plugins.revokeBinding(grant.token))}>撤销{role.label}授权</Button>:<>
        {config && status?.status!=='connected' && <Button size="sm" disabled={busy||status?.status==='connecting'}
          onClick={()=>void connect(config.id)}>连接{role.label}</Button>}
        {!fixed && provider && <Button size="sm" disabled={busy} onClick={()=>newConnection(provider.id,plugin,
          {role:role.role,created:setCurrent})}>新建{role.label}连接</Button>}
      </>}
    </div>
    {grant?<p className="break-all">已授权 · {bindingScope(role.access,scope,grant.planDatabase,grant.routine)}</p>
      :config && status?.status==='connected' && (role.access==='summary'
        ? <div><Button size="sm" disabled={busy} onClick={()=>void approve()}>授权{role.label}</Button></div>
        : !dataAvailable ? <p>请在扩展中心安装数据工作台，再选择数据库对象。</p>
        : role.access==='routine'
        ? <RoutineScope key={JSON.stringify([config.id,status.connectedAt,routineKey(initial?.routine)])}
            config={config} role={role} busy={busy} onGrant={approve} initial={initial?.routine}/>
        : role.access==='plan'
        ? <PlanDatabase key={config.id+'/'+status.connectedAt} id={config.id} role={role} busy={busy} onGrant={approve}/>
        : <TableScope key={config.id+'/'+status.connectedAt} config={config} role={role} busy={busy} onGrant={approve} fixed={fixed}
            initial={initial?.connectionId===config.id?initial.table:undefined}/>)}
  </fieldset>;
}

export function BindingControls({tool,busy,onTokens,initial,anchor}:{
  tool:LocalTool;busy:boolean;onTokens:(tokens:string[])=>void;initial?:BindingLaunch;anchor?:boolean;
}) {
  const roles=connectionBindings(tool.extension);
  const actions=boundActions(tool.extension);
  const multiple=actions.length>0;
  const [choices,setChoices]=useState<Record<string,string>>({});
  const [routes,setRoutes]=useState<BindingPublication[]>([]);
  function pick(role:string,granted:BindingGrant[]){
    const items=granted.filter(g=>g.role===role);
    if(!multiple)return items[0];
    const locked=initial?.role===role && (anchor || initial.routine);
    const connection=locked?initial?.connectionId:choices[role]??(initial?.role===role?initial.connectionId:undefined);
    return connection!==undefined?items.find(item=>item.connectionId===connection):items.length===1?items[0]:undefined;
  }
  const plugins=useAppStore(s=>s.plugins);
  const statuses=useAppStore(s=>s.statuses);
  const plugin=plugins.find(p=>p.id===tool.id);
  const [grants,setGrants]=useState<BindingGrant[]>([]);
  const [waiting,setWaiting]=useState(false);
  const [problem,setProblem]=useState('');
  const [notice,setNotice]=useState('');
  const seq=useRef(0);
  const accepted=useRef<typeof initial>(undefined);
  async function update(action?:()=>Promise<unknown>) {
    const ticket=++seq.current;
    onTokens([]);setWaiting(true);setProblem('');
    try {
      setNotice('');
      if(action) {
        try{
          await action();
          invalidateBindings(tool.id);
          return;
        }catch(error){
          if(seq.current!==ticket)return;
          setNotice(pluginError(error));
        }
      }
      const approved=await getApi().plugins.listBindings(bindingRef(tool));
      const exposed=multiple?await getApi().plugins.listBoundActions(bindingRef(tool)):[];
      if(seq.current!==ticket)return;
      setRoutes(exposed);
      const selected=roles.map(r=>pick(r.role,approved)).filter((g):g is BindingGrant=>!!g);
      setGrants(selected);
      const different=initial && selected.some(g=>g.role===initial.role &&
        (g.connectionId!==initial.connectionId || (initial.table && !sameBindingTable(g.selection,initial.table)) ||
          (initial.routine && routineKey(initial.routine)!==routineKey(g.routine))));
      if(!different)accepted.current=initial;
      if(different && (anchor || initial?.routine || accepted.current!==initial)) {
        setProblem(initial?.routine?'当前入口与已授权连接或例程不同。请先撤销原授权，再核对新目标。':
          '当前入口与已授权连接或数据表不同。请先撤销原授权，再核对新目标。');
        return;
      }
      const tokens=roles.flatMap(role=>selected.filter(item=>item.role===role.role).map(item=>item.token));
      if(tokens.length===roles.length)onTokens(tokens);
    } catch(error) {
      if(seq.current===ticket)setProblem(pluginError(error));
    } finally {
      if(seq.current===ticket)setWaiting(false);
    }
  }
  useLayoutEffect(()=>{
    const unsubscribe=onBindingChange(id=>{if(id===tool.id)void update();});
    void update();
    return ()=>{seq.current++;unsubscribe();};
  },[statuses,plugins,tool,initial,choices]);
  if(plugin?.kind!=='tool'||!plugin.available)return null;
  return <div className="grid gap-2 px-3 py-2 text-sm">
    {roles.map(role=><RoleChoice key={role.role} role={role} tool={tool} plugin={plugin}
      fixed={(anchor || !!initial?.routine) && initial?.role===role.role}
      initial={initial?.role===role.role?initial:undefined}
      choice={choices[role.role]} choose={multiple?id=>{onTokens([]);setChoices(prev=>({...prev,[role.role]:id}))}:undefined}
      busy={waiting||busy} grant={grants.find(g=>g.role===role.role)} update={update}/>)}
    <div className="flex flex-wrap items-center gap-2">
      <span>连接断开或工作台锁定后需重新授权。</span>
      {notice&&<span role="status" className="ct-error">{notice}</span>}
      {problem&&<><span role="alert" className="ct-error">{problem}</span>
        <Button size="sm" disabled={waiting} onClick={()=>void update()}>重新核对授权</Button></>}
    </div>
    {multiple && <section className="grid gap-2 border-t border-[var(--cb-border)] pt-2" aria-label="连接动作授权">
      <b>连接动作授权</b>
      <p className="text-xs text-[var(--cb-secondary)]">只对当前选择的连接和字段生效。切换连接不会撤销其他目标的授权。</p>
      {actions.map(action=>{
        const tokens=action.roles.flatMap(role=>grants.filter(g=>g.role===role).map(g=>g.token));
        const ready=!waiting && !problem && tokens.length===action.roles.length;
        const approvals=routes.filter(route=>route.action===action.id);
        return <div className="grid gap-2 py-1" key={action.id}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-all">{action.label} · {action.id}</span>
            {action.channels.map(channel=>{
              const existing=approvals.find(a=>a.channel===channel && a.tokens.length===tokens.length &&
                a.tokens.every((token,i)=>token===tokens[i]));
              return <Button key={channel} size="sm" disabled={busy||!ready||!!existing}
                aria-label={(existing?'已授权 ':'授权 ')+channel.toUpperCase()+' · '+action.label}
                onClick={()=>void update(()=>getApi().plugins.grantBoundAction({tool:bindingRef(tool),channel,action:action.id,tokens}))}>
                {channel.toUpperCase()}{existing?' 已授权':' 授权'}
              </Button>
            })}
          </div>
          <details className="text-xs break-words">
            <summary className="cursor-pointer text-[var(--cb-accent)]">{action.description} · 查看参数和所需角色</summary>
            {action.roles.map(role=><p key={role}>{roles.find(r=>r.role===role)?.label} · {role}</p>)}
            <pre className="whitespace-pre-wrap break-all">{JSON.stringify(action.inputSchema,null,2)}</pre>
          </details>
          {approvals.map(item=><div className="flex items-center gap-2 min-w-0" key={item.target}>
            <div className="flex-1 min-w-0 break-all text-xs">
              {item.channel.toUpperCase()} · {item.label}
              {item.channel==='cli' && <code className="block select-text">{
                'connbase plugin run '+tool.id+' --action '+action.id+' --target '+item.target+' --stdin --json'}</code>}
            </div>
            <Button size="sm" disabled={waiting} aria-label={'撤销 '+item.channel.toUpperCase()+' · '+action.label+' · '+item.label}
              onClick={()=>void update(()=>getApi().plugins.revokeBoundAction(item.target))}>撤销</Button>
          </div>)}
        </div>
      })}
    </section>}
  </div>;
}
