import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { BindingReview } from '../../../shared/types/toolBindings';
import { Alert, Button, Dialog, DialogBody, DialogFooter } from '../../design-system';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import {invalidateBindings} from '../../store/bindingChanges';
import { pluginError } from './ExtensionActions';
import { bindingScope } from './PluginInfo';

export function ConnectionBindingDialog({id,onClose}:{id:string;onClose:()=>void}) {
  const connection=useAppStore(s=>s.connections.find(c=>c.id===id));
  const status=useAppStore(s=>s.statuses[id]);
  const plugins=useAppStore(s=>s.plugins);
  const [items,setItems]=useState<BindingReview[]>([]);
  const [problem,setProblem]=useState('');
  const [pending,setPending]=useState(false);
  const sequence=useRef(0);
  const connected=!!connection && status?.status==='connected';
  const refresh=useCallback(async (item?:BindingReview)=>{
    const ticket=++sequence.current;
    setPending(true);
    setProblem('');
    try {
      const api=getApi().plugins;
      if(item){
        await api.revokeBinding(item.token);
        invalidateBindings(item.id);
      }
      if(ticket!==sequence.current)return;
      const current=await api.listConnectionBindings(id);
      if(ticket===sequence.current)setItems(current);
    } catch(error) {
      if(ticket===sequence.current) {
        setItems([]);
        setProblem(pluginError(error));
      }
    } finally {
      if(ticket===sequence.current)setPending(false);
    }
  },[id]);
  useLayoutEffect(()=>{
    setItems([]);
    if(connected)void refresh();
    return ()=>{sequence.current++;};
  },[refresh,connected,status?.connectedAt,plugins]);

  return <Dialog open title="本连接工具授权" onClose={onClose} width={580}
    description={connection && <span className="break-all">{connection.name} · {connection.env.toUpperCase()} · {connection.type}</span>}>
    <DialogBody>
      {!connected ? <Alert tone="warning">连接已断开，授权已失效。</Alert>
        : problem ? <Alert tone="danger">{problem}</Alert>
        : !items.length ? <p role="status">{pending?'正在核对授权…':'本连接暂无工具授权。'}</p>
        : <>
          <p>仅在本次会话有效。撤销会停止使用该授权的任务，已交付的数据无法收回。</p>
          <ul aria-label="已授权的工具角色" aria-busy={pending}>
            {items.map((item,index)=><li key={item.token}
              className="flex flex-wrap items-start gap-3 border-t border-[var(--cb-border)] py-3">
              <div className="min-w-0 flex-1 basis-64 break-all select-text" id={'binding-scope-'+index}>
                <strong>{item.name} · {item.label}</strong>
                <p className="text-xs text-[var(--cb-muted)]">{item.id} v{item.version} · {item.author}</p>
                <p className="break-all">{bindingScope(item.access,item.selection,item.planDatabase,item.routine)}</p>
              </div>
              <Button size="sm" disabled={pending} aria-describedby={'binding-scope-'+index}
                onClick={()=>void refresh(item)}>撤销授权</Button>
            </li>)}
          </ul>
        </>}
    </DialogBody>
    <DialogFooter>
      {connected && <Button disabled={pending} onClick={()=>void refresh()}>刷新</Button>}
      <Button onClick={onClose}>完成</Button>
    </DialogFooter>
  </Dialog>;
}
