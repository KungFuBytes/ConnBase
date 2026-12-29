import React from 'react';
import type {SyncCatalog,SyncScope,Selection} from '../../../shared/types/sync';
import {Alert} from '../../design-system';

function chosen<T extends {id:string}>(rows:T[],ids:Selection){
  const selected=new Set(ids==='all'?rows.map(r=>r.id):ids);
  return rows.filter(r=>selected.has(r.id));
}

export function accessChoices(catalog:SyncCatalog,draft:SyncScope){
  const profiles=chosen(catalog.profiles,draft.profiles);
  const connections=chosen(catalog.connections,draft.connections);
  const active=new Set(profiles.map(p=>p.id));
  const required=new Set(connections.flatMap(c=>Array.isArray(c.route)?c.route:[]));
  const missing=[...required].filter(n=>!active.has(n));
  const logins=new Set(draft.profileSecrets);
  const ready=new Set(profiles.filter(p=>p.auth==='none'||(p.login&&logins.has(p.id))).map(p=>p.id));
  const locations=(p:{env:string;host:string;port:number})=>p.env.toUpperCase()+' · '+p.host+':'+p.port;
  const models=chosen(catalog.models,draft.models).filter(p=>p.hasKey);
  const availableModels=new Set(models.map(p=>p.id));
  const rows=[
    ...profiles.filter(p=>p.login).map(p=>({kind:'profileSecrets' as const,id:p.id,
      title:p.name+' · '+p.login,detail:locations(p),blocked:false})),
    ...connections.filter(c=>c.login).map(c=>({kind:'connectionSecrets' as const,id:c.id,
      title:c.name+' · '+c.login,detail:locations(c),blocked:!!c.route&&(!Array.isArray(c.route)||!c.route.every(n=>ready.has(n)))})),
    ...models.map(m=>({kind:'modelSecrets' as const,id:m.id,title:m.name+' · API Key',detail:m.baseUrl,blocked:false})),
  ];
  const available=new Set(rows.filter(r=>!r.blocked&&r.kind==='connectionSecrets').map(r=>r.id));
  const selected:SyncScope={...draft,modelSecrets:draft.modelSecrets.filter(id=>availableModels.has(id)),
    connectionSecrets:draft.connectionSecrets.filter(id=>available.has(id)),
    profileSecrets:draft.profileSecrets.filter(id=>active.has(id))};
  return {rows,profiles,missing,selected};
}

export function LoginOptions({choices,onChange,send}:{
  choices:ReturnType<typeof accessChoices>;onChange:(next:SyncScope)=>void;send:boolean;
}){
  const {rows,selected}=choices;
  if(!rows.length)return null;
  const count=selected.profileSecrets.length+selected.connectionSecrets.length+selected.modelSecrets.length;
  return <details className="space-y-1.5">
    <summary className="cursor-pointer font-medium">登录凭据 · {count?'已选 '+count+' 项':'未选择'}</summary>
    <p className="text-[var(--cb-secondary)]">{send?'只保存逐项勾选的凭据。私钥包含已保存的口令。':'仅恢复逐项勾选的凭据，保留本机原件。'}</p>
    {rows.some(r=>r.blocked)&&<p>要带上连接凭据，请先选全路由与各跳凭据。</p>}
    <div className="max-h-44 overflow-y-auto rounded border border-[var(--cb-border)]">
      {rows.map(({id,kind,title,detail,blocked})=>{
        const ids=selected[kind];
        return <label key={kind+id} className="flex items-center gap-2 px-2 py-1 hover:bg-[var(--cb-hover)] focus-within:bg-[var(--cb-hover)]">
          <input type="checkbox" disabled={blocked} checked={ids.includes(id)} onChange={e=>
            onChange({...selected,[kind]:e.target.checked?[...ids,id]:ids.filter(n=>n!==id)})}/>
          <span className="min-w-0 break-all">{title}<span className="ml-2 text-[var(--cb-secondary)]">{detail}</span></span>
        </label>;
      })}
    </div>
    {!!count&&send&&<Alert tone="warning">持有快照和同步口令的人可以读取这些凭据。请分开保管。</Alert>}
  </details>;
}
