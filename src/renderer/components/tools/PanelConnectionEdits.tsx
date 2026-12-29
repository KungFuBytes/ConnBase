import {useEffect,useRef,useState} from 'react';
import {Pencil} from 'lucide-react';
import {connectorFor} from '../../../shared/plugins/catalog';
import type {EditAnswer} from '../../../shared/types/pluginScript';
import {toolRevision} from '../../../shared/utils/binlogAnalysis';
import {Button,Dialog,DialogBody,DialogFooter,Field,Select} from '../../design-system';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';

const reply=(request:string,answer:EditAnswer)=>
  getApi().plugins.answerPanelEdit(request,answer).catch(()=>false);

// Only this trusted window can choose an ID. Neither the choices nor their names reach the iframe.
export function PanelConnectionEdits(){
  const [chooser,show]=useState<{request:string;author:string}>();
  const [selection,select]=useState('');
  const current=useRef<string|undefined>(undefined);
  const connections=useAppStore(s=>s.connections);
  const plugins=useAppStore(s=>s.plugins);
  const close=()=>{current.current=undefined;show(undefined);select('');};
  useEffect(()=>getApi().plugins.onPanelEdit(message=>{
    const {request,toolId,revision}=message;
    const state=useAppStore.getState();
    const lost=()=>{
      if(current.current===request)close();
      const now=useAppStore.getState();
      if(now.panelDraft?.request===request){
        now.closeConnectionModal();
        now.pushToast({level:'warning',title:'插件编辑请求已失效，未保存的草稿已关闭。'});
      }
    };
    if(message.op==='cancelEdit')return lost();
    const tool=state.localTools.find(t=>t.id===toolId && toolRevision(t)===revision);
    if(!tool || !state.plugins.some(p=>p.id===toolId && p.available && p.kind==='tool') ||
       state.connectionModalOpen || state.connectionImportOpen || current.current ||
       document.querySelector('dialog[open],[role="dialog"],[role="alertdialog"]')){
      void reply(request,{op:'busy'});
      return;
    }
    const author=tool.name+' · '+tool.id;
    if(message.op==='chooseConnection'){
      current.current=request;
      select('');
      show({request,author});
      return;
    }
    if(message.op!=='editConnection')return;
    const target=state.connections.find(c=>c.id===message.id && c.updatedAt===message.revisionAt);
    if(!target || !connectorFor(state.plugins,target)?.available){
      void reply(request,{op:'cancel'});
      state.pushToast({level:'warning',title:'连接或连接器已变化，请重新选择。'});
      return;
    }
    state.openConnectionModal(target,undefined,{...message,author});
    void reply(request,{op:'opened'}).then(ok=>{if(!ok)lost();});
  }),[]);

  if(!chooser)return null;
  const options=connections.flatMap(connection=>{
    const driver=connectorFor(plugins,connection);
    if(!driver?.available || !connection.id)return [];
    return [{connection,driver,key:JSON.stringify([connection.id,connection.updatedAt])}];
  });
  const chosen=options.find(o=>o.key===selection);
  function answer(request:string,answer:EditAnswer){
    if(current.current!==request)return;
    close();
    void reply(request,answer).then(ok=>{
      if(!ok && answer.op==='select')useAppStore.getState().pushToast({level:'warning',title:'请求已失效，请回到插件重新选择连接。'});
    });
  }
  const cancel=()=>answer(chooser.request,{op:'cancel'});
  return <Dialog open title="选择要编辑的连接" icon={<Pencil/>} onClose={cancel}
    description={chooser.author+' 请求预填连接。插件只会收到可编辑字段的名称和格式。'}>
    <DialogBody>{options.length?<Field label="已保存的连接 *"
      hint="请选择一条连接。插件看不到连接列表、当前值或密码。打开后仍需你核对并保存。">
      <Select value={selection} onChange={e=>select(e.target.value)}>
        <option value="">请选择连接</option>
        {options.map(({connection:c,driver,key})=><option key={key} value={key}>
          {c.name} · {driver.name} · {c.env} · {c.id.slice(-8)}
        </option>)}
      </Select>
    </Field>:<p>请先保存连接并启用对应的连接器，再回到插件选择。</p>}</DialogBody>
    <DialogFooter>
      <Button onClick={cancel}>{options.length?'取消':'关闭'}</Button>
      {!!options.length && <Button variant="primary" disabled={!chosen} onClick={()=>chosen && answer(chooser.request,
        {op:'select',id:chosen.connection.id,revision:chosen.connection.updatedAt})}>提供字段说明</Button>}
    </DialogFooter>
  </Dialog>;
}
