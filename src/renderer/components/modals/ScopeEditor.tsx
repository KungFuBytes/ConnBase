import React,{useState} from 'react';
import type {PreferenceKey,Selection,SyncCatalog,SyncPreferences,SyncScope} from '../../../shared/types/sync';
import {ServiceOptions} from './ServiceOptions';
import {accessChoices,LoginOptions} from './LoginOptions';
import {Alert,Button,DialogBody,DialogFooter,Input} from '../../design-system';

const preferences:Record<PreferenceKey,string>={
  theme:'主题',sidebarWidth:'侧栏宽度',fontSize:'编辑器字号',defaultPageSize:'每页行数',pluginLocale:'插件语言',
};
export function preferenceSummary(s:SyncPreferences){
  return [s.theme&&(s.theme==='dark'?'深色主题':'浅色主题'),s.sidebarWidth&&'侧栏 '+s.sidebarWidth+' px',
    s.fontSize&&'字号 '+s.fontSize,s.defaultPageSize&&'每页 '+s.defaultPageSize+' 行',s.pluginLocale&&'插件语言 '+s.pluginLocale]
    .filter(Boolean).join(' · ')||'不含工作台设置';
}
export function scopeSummary(s:SyncScope){
  const amount=(v:Selection,name:string)=>v==='all'?'全部'+name:
    v.length?v.length+(name==='设置'||name==='网络配置'||name==='模型'||name==='面板设置'?' 项':' 条')+name:'不含'+name;
  const logins=s.serviceSecrets.length+s.profileSecrets.length+s.connectionSecrets.length+s.modelSecrets.length;
  return [amount(s.connections,'连接'),s.profiles.length&&amount(s.profiles,'网络配置'),s.models.length&&amount(s.models,'模型'),
    s.panels.length&&amount(s.panels,'面板设置'),logins&&logins+' 项凭据',
    amount(s.snippets,'收藏 SQL'),amount(s.settings,'设置')].filter(Boolean).join(' · ');
}

type Row<T>={id:T;name:string;detail?:string;disabled?:boolean};
function Options<T extends string>({title,rows,value,onChange}:{
  title:string;rows:Row<T>[];value:Selection<T>;onChange:(v:Selection<T>)=>void;
}){
  const [search,filter]=useState('');
  const [limit,show]=useState(60);
  const all=value==='all';
  const ids=rows.filter(r=>!r.disabled).map(r=>r.id);
  const selected=new Set(all?ids:value);
  const matches=rows.filter(r=>(r.name+' '+(r.detail??'')).toLowerCase().includes(search.trim().toLowerCase()));
  const toggle=(id:T,checked:boolean)=>{
    if(checked)selected.add(id);else selected.delete(id);
    onChange(ids.filter(k=>selected.has(k)));
  };
  return <section aria-label={title} className="space-y-1">
    <div className="flex flex-wrap items-center gap-1.5">
      <strong>{title}</strong>
      <span className="mr-auto text-[var(--cb-secondary)]">{all?'全部':selected.size+' / '+rows.length}</span>
      {search.trim()?<Button size="sm" variant="ghost" disabled={!matches.some(r=>!r.disabled)}
        onClick={()=>onChange(matches.filter(r=>!r.disabled).map(row=>row.id))}>只选匹配项</Button>:
        <Button aria-label={'全选'+title} disabled={all||!ids.length} size="sm" variant="ghost" onClick={()=>onChange('all')}>全部</Button>}
      <Button aria-label={'清空'+title} disabled={!all&&!selected.size} size="sm" variant="ghost" onClick={()=>onChange([])}>清空</Button>
    </div>
    {rows.length>6&&<Input type="search" size="sm" aria-label={'搜索'+title} placeholder={'搜索'+title}
      value={search} onChange={e=>{filter(e.target.value);show(60);}}/>}
    {!!rows.length&&<div className={'max-h-36 overflow-y-auto rounded border border-[var(--cb-border)] py-0.5 '+
      (title==='界面设置'?'grid grid-cols-2':'')}>
      {matches.slice(0,limit).map(row=><label key={row.id}
        className="flex min-w-0 cursor-pointer items-center gap-2 px-2 py-1 hover:bg-[var(--cb-hover)] focus-within:bg-[var(--cb-hover)]">
        <input type="checkbox" className="shrink-0" disabled={row.disabled} checked={selected.has(row.id)} onChange={e=>toggle(row.id,e.target.checked)}/>
        <span className="min-w-0 break-all">
          {row.name}{row.detail&&<span className="ml-2 text-[var(--cb-secondary)]">{row.detail}</span>}
        </span>
      </label>)}
      {!matches.length&&<p className="px-2 py-1">没有匹配项，试试其他关键词。</p>}
      {matches.length>limit&&<Button size="sm" variant="ghost" onClick={()=>show(limit+60)}>显示更多</Button>}
    </div>}
    {!rows.length&&<p className="text-[var(--cb-secondary)]">当前没有{title}。</p>}
  </section>;
}

interface Props {
  catalog:SyncCatalog;
  scope:SyncScope;
  send:boolean;
  busy:boolean;
  cancel:()=>void;
  confirm:(next:SyncScope)=>void;
}

export function ScopeEditor({catalog,scope,send,busy,cancel,confirm}:Props){
  const [draft,update]=useState(()=>({...scope,serviceSecrets:scope.serviceSecrets.filter(id=>
    catalog.services.some(p=>!p.blocked&&p.id===id))}));
  const choices=accessChoices(catalog,draft);
  const set=(value:SyncScope)=>update(accessChoices(catalog,value).selected);
  const namesById=new Map(catalog.profiles.map(p=>[p.id,p.name]));
  const profiles=catalog.profiles.map(p=>({id:p.id,name:p.name,detail:[
    p.kind.toUpperCase(),p.env.toUpperCase(),p.host+':'+p.port,
  ].join(' · ')}));
  const names=new Map(catalog.connections.map(c=>[c.id,c.name]));
  const chosen=new Set(draft.connections==='all'?names.keys():draft.connections);
  const connections=catalog.connections.map(c=>({id:c.id,name:c.name,
    detail:[c.type,c.env.toUpperCase(),c.host?c.host+(c.port?':'+c.port:''):'',
      Array.isArray(c.route)?c.route.map(id=>namesById.get(id)).join(' → '):c.route?'待重新配置路由':''].filter(Boolean).join(' · ')}));
  const snippets=catalog.snippets.map(s=>({id:s.id,name:s.title,detail:[
    s.dbType,s.connectionId&&chosen.has(s.connectionId)?names.get(s.connectionId):'未绑定',
    new Date(s.updatedAt).toLocaleString(),
  ].join(' · ')}));
  const settings=catalog.settings.map(id=>({id,name:preferences[id]}));
  const models=catalog.models.map(p=>({id:p.id,name:p.name,detail:p.model+' · '+p.baseUrl}));
  const panels=catalog.panels.map(p=>({id:p.id,name:p.key,disabled:!p.available,
    detail:p.pluginId+' · '+p.version+(p.available?'':' · 请安装相同插件包并授权面板存储')}));
  const sqlCount=draft.snippets==='all'?snippets.length:draft.snippets.length;
  const modelCount=draft.models==='all'?models.length:draft.models.length;
  const empty=!draft.serviceSecrets.length&&!modelCount&&!draft.panels.length&&!chosen.size&&!choices.profiles.length&&!sqlCount&&!(draft.settings==='all'?settings.length:draft.settings.length);
  return <>
    <DialogBody>
      <fieldset disabled={busy} className="min-w-0 space-y-3 text-[length:var(--cb-font-sm)]">
        {send&&<p className="text-[var(--cb-secondary)]">定时上传时，「全部」包含以后新增的条目。逐项勾选只跟踪选中的条目。</p>}
        {(send||!!connections.length)&&<>
          <Options title="连接" rows={connections} value={draft.connections} onChange={connections=>set({...draft,connections})}/>
          <label className="flex items-center gap-2">
            <input type="checkbox" disabled={!draft.connections.length} checked={!!draft.connections.length&&draft.pins} onChange={e=>set({...draft,pins:e.target.checked})}/>
            包含所选连接的固定对象
          </label>
        </>}
        {!!profiles.length&&<>
          <Options title="网络配置" rows={profiles} value={draft.profiles} onChange={profiles=>set({...draft,profiles})}/>
          {!!choices.missing.length&&<div className="flex flex-wrap items-center gap-1.5">
            <p className="mr-auto">缺少 {choices.missing.length} 项网络配置，相关连接将待重新配置。</p>
            <Button size="sm" onClick={()=>set({...draft,profiles:[...choices.profiles.map(p=>p.id),...choices.missing]})}>补齐所需网络配置</Button>
          </div>}
        </>}
        {!!models.length&&<Options title="AI 模型" rows={models} value={draft.models} onChange={models=>set({...draft,models})}/>}
        <LoginOptions choices={choices} send={send} onChange={set}/>
        <ServiceOptions rows={catalog.services} scope={draft} send={send} onChange={set}/>
        {(send||!!snippets.length)&&<Options title="收藏 SQL" rows={snippets} value={draft.snippets} onChange={snippets=>set({...draft,snippets})}/>}
        {!!sqlCount&&<p className="text-[var(--cb-secondary)]">没选对应连接的 SQL 会解除绑定，省略库名。正文和说明会保留。</p>}
        {!!panels.length&&<>
          <Options title="插件面板设置" rows={panels} value={draft.panels} onChange={value=>{
            const panelsToUse=value==='all'?panels.filter(p=>!p.disabled).map(p=>p.id):value;
            set({...draft,panels:panelsToUse});
          }}/>
          <p className="text-[var(--cb-secondary)]">{send?'只保存勾选的设置项，值可能包含敏感信息。定时上传会跟踪这些项的新值。':
            '请核对版本和设置名称。勾选的同名设置会替换本机值，插件授权不会迁移。'}</p>
        </>}
        {(send||!!settings.length)&&<Options title="界面设置" rows={settings} value={draft.settings} onChange={settings=>set({...draft,settings})}/>}
        {empty&&<Alert tone="warning">请选择至少一项要同步的内容。</Alert>}
      </fieldset>
    </DialogBody>
    <DialogFooter>
      <Button disabled={busy} onClick={cancel}>放弃修改</Button>
      <Button variant="primary" busy={busy} disabled={empty} onClick={()=>confirm(draft)}>{send?'使用所选内容':'更新预览'}</Button>
    </DialogFooter>
  </>;
}
