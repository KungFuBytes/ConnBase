import {useEffect,useState} from 'react';
import {FolderOpen} from 'lucide-react';
import type {PanelRoute} from '../../../shared/types/pluginScript';
import {connectorFor,independentServices} from '../../../shared/plugins/catalog';
import {toolRevision} from '../../../shared/utils/binlogAnalysis';
import {Button,Dialog,DialogBody,DialogFooter,Field,Select} from '../../design-system';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';
import {fileTab} from '../workbench/fileTab';

type Chooser=Extract<PanelRoute,{source:string}>;

// Only the shell receives these routes. The originating panel never learns the selected service.
export function PanelRoutes(){
  const [request,choose]=useState<Chooser>();
  const [selection,select]=useState('');
  const connections=useAppStore(s=>s.connections);
  const plugins=useAppStore(s=>s.plugins);
  const statuses=useAppStore(s=>s.statuses);
  const tool=useAppStore(s=>request && s.localTools.find(t=>t.id===request.toolId && toolRevision(t)===request.revision));
  useEffect(()=>getApi().plugins.onPanelRoute(route=>{
    if(route.op==='cancelFiles'){
      choose(last=>last?.source===route.source?undefined:last);
      return;
    }
    const state=useAppStore.getState();
    const {toolId,revision}=route;
    if(!state.localTools.some(t=>t.id===toolId && toolRevision(t)===revision) ||
      !state.plugins.some(p=>p.id===toolId && p.available && p.kind==='tool'))return;
    if(route.op==='openPanel'){
      state.openPanelTab(toolId,route.viewId===null?undefined:{viewId:route.viewId,...(route.context!==undefined && {context:route.context})});
    }else if(route.op==='openWorkbench'){
      state.openToolWorkbench(toolId,route.viewId);
    }else{
      select('');
      choose(route);
    }
  }),[]);
  if(!request || !tool)return null;
  const options=connections.flatMap(connection=>{
    const driver=connectorFor(plugins,connection);
    const status=statuses[connection.id];
    if(!driver?.available || status?.status!=='connected')return [];
    return (driver.profile.filesystems??[]).filter(f=>f.scope==='connection').map(provider=>({
      connection,provider,key:JSON.stringify([connection.id,status.connectedAt,provider.id]),
    }));
  });
  const independent=independentServices(plugins).map(({plugin,provider})=>({
    plugin,provider,key:JSON.stringify(['independent',plugin.id,plugin.version,provider.id]),
  }));
  const available=options.length+independent.length>0;
  const selected=options.find(item=>item.key===selection)??independent.find(item=>item.key===selection);
  const close=()=>choose(undefined);
  function open(){
    if(!selected)return;
    // Each visit starts with no session, even when an authorized tab already exists.
    if('plugin' in selected)useAppStore.getState().openIndependentFiles(selected.plugin.id,selected.provider.id,true);
    else useAppStore.getState().openTab(fileTab(selected.connection,selected.provider),false);
    close();
  }
  return <Dialog open title="选择文件服务" icon={<FolderOpen/>} onClose={close}
    description={tool.name+' 请求打开一个新标签。插件看不到你选择的连接或文件。'}>
    <DialogBody>{available?<Field label="连接与文件服务" hint="打开后需在新标签中单独授权浏览。">
      <Select value={selection} onChange={e=>select(e.target.value)}>
        <option value="">请选择文件服务</option>
        {independent.map(({key,plugin,provider})=>
          <option key={key} value={key}>{plugin.name} · {provider.label}（独立）</option>)}
        {options.map(({key,connection,provider})=>
          <option key={key} value={key}>{connection.name} · {provider.label}</option>)}
      </Select>
    </Field>:<p>请先安装独立文件服务或连接提供文件服务的连接器。</p>}</DialogBody>
    <DialogFooter>
      <Button onClick={close}>{available?'取消':'关闭'}</Button>
      {available && <Button variant="primary" disabled={!selected} onClick={open}>打开新标签</Button>}
    </DialogFooter>
  </Dialog>;
}
