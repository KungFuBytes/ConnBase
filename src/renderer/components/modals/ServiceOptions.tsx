import React from 'react';
import type {SyncServiceItem,SyncScope} from '../../../shared/types/sync';
import {Alert} from '../../design-system';

export function ServiceOptions({rows,scope,send,onChange}:{
  rows:SyncServiceItem[]; scope:SyncScope; send:boolean; onChange:(s:SyncScope)=>void;
}){
  if(!rows.length)return null;
  const selected=new Set(scope.serviceSecrets);
  const choose=(id:string,on:boolean)=>{
    if(on)selected.add(id);else selected.delete(id);
    onChange({...scope,serviceSecrets:rows.filter(p=>!p.blocked&&selected.has(p.id)).map(p=>p.id)});
  };
  return <details className="space-y-1.5">
    <summary className="cursor-pointer font-medium">同步服务凭据 · {selected.size?'已选 '+selected.size+' 项':'未选择'}</summary>
    <p className="text-[var(--cb-secondary)]">{send?
      '勾选的账号将包含应用密码、密钥或令牌。同步口令和定时任务留在本机。':
      '请核对地址。恢复会在本机加密保存账号，不会启动定时任务或连接服务。'}</p>
    <div className="max-h-44 overflow-auto rounded border border-[var(--cb-border)]">
      {rows.map(p=><label key={p.id} className="flex items-center gap-2 px-2 py-1 hover:bg-[var(--cb-hover)] focus-within:bg-[var(--cb-hover)]">
        <input type="checkbox" disabled={!!p.blocked} checked={selected.has(p.id)} onChange={e=>choose(p.id,e.target.checked)}/>
        <span className="min-w-0 break-all">{p.name} <span dir="ltr" className="text-[var(--cb-secondary)]">{p.detail}</span>
          {p.blocked&&<span className="block">{p.blocked}</span>}</span>
      </label>)}
    </div>
    {send&&!!selected.size&&<Alert tone="warning">这些凭据可能允许读写其他文件或片段。仅在自己的设备间迁移。</Alert>}
  </details>;
}
