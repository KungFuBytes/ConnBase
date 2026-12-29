import {useLayoutEffect,useMemo,useState} from 'react';
import {ArrowLeft,X} from 'lucide-react';
import {resultViews,snapshotLimits} from '../../../shared/types/pluginSnapshot';
import type {ScriptResult} from '../../../shared/types/pluginScript';
import {toolViews} from '../../../shared/types/localTools';
import {toolRevision} from '../../../shared/utils/binlogAnalysis';
import {Button,Select} from '../../design-system';
import {useAppStore} from '../../store/useAppStore';
import {ScriptOutput} from '../tools/ScriptRunner';
import {PluginSnapshotDialog} from './PluginSnapshotDialog';

interface Source {
  connectionId:string;
  source?:string;
  rows:number[];
  columns:{name:string}[];
}
interface View {
  revision:string;
  scope:string;
  result?:ScriptResult;
  collapsed?:boolean;
}

/** Keep the selected view local to this grid. Never replay a snapshot on a new selection. */
export function usePluginResult({connectionId,source,columns,rows}:Source) {
  const installed=useAppStore(s=>s.localTools);
  const status=useAppStore(s=>s.statuses[connectionId]);
  const [view,setView]=useState<View>();
  const available=!!source && status?.status==='connected' && rows.length>0 && rows.length<=snapshotLimits.rows;
  const scope=available?JSON.stringify([connectionId,status.connectedAt,source,rows]):'';
  const tools=useMemo(()=>available?resultViews(installed):[],[installed,available]);
  const current=view && scope===view.scope?tools.find(t=>toolRevision(t)===view.revision):undefined;
  const label=toolViews(current?.extension)?.result;
  useLayoutEffect(()=>{
    if(view && !current)setView(undefined);
  },[view,current]);
  const close=()=>setView(undefined);

  const picker=tools.length>0 && <>
    {view?.result && current && <Button size="sm" onClick={()=>setView({...view,collapsed:false})}
      title={current.name+' · '+current.id}>查看 {label}</Button>}
    <div className="w-32 shrink-0">
      <Select aria-label="插件结果视图" size="sm" value="" onChange={event=>{
        const tool=tools.find(t=>t.id===event.target.value);
        if(tool)setView({scope,revision:toolRevision(tool)});
      }}>
        <option value="" disabled>插件视图</option>
        {tools.map(t=><option value={t.id} key={t.id}>
          {toolViews(t.extension)?.result} · {t.name} · {t.author} · {t.id}
        </option>)}
      </Select>
    </div>
  </>;
  const dialog=view && current && !view.result && <PluginSnapshotDialog source={source}
    rows={rows} columns={columns} onClose={close} view={{revision:view.revision,
      accept:result=>setView(active=>active===view?{...view,result}:active)}}/>;
  const panel=view?.result && current && !view.collapsed && <section className="h-full flex flex-col min-h-0"
    aria-label={'结果视图 · '+label}>
    <div className="flex flex-wrap shrink-0 items-center gap-2 border-b border-[var(--cb-border)] px-2 py-1 text-xs">
      <Button size="sm" autoFocus onClick={()=>setView({...view,collapsed:true})}><ArrowLeft/>返回原表</Button>
      <strong className="truncate">{label}</strong>
      <span className="text-[var(--cb-muted)] truncate" title={current.id}>
        {current.name} · {current.author} · v{current.version} · 快照 {rows.length} 行
      </span>
      <Button size="sm" className="ml-auto" variant="ghost" onClick={close}><X/>清除视图</Button>
    </div>
    <div className="flex-1 min-h-0 overflow-auto"><ScriptOutput value={view.result}/></div>
  </section>;
  return {picker,dialog,panel};
}
