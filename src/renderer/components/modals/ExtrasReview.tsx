import React from 'react';
import type {SyncPreview} from '../../../shared/types/sync';
import {Alert} from '../../design-system';

export function ExtrasReview({preview:p,send}:{preview:SyncPreview;send:boolean}){
  const remaining=(p.catalog?.panels.length??0)-p.panels.length;
  const changed=p.counts.conflicts.filter(c=>c.kind==='panel');
  return <>
    {!!p.models.length&&<section>
      <p className="font-medium">所选 AI 模型 · {p.models.length} 项</p>
      <ul className="max-h-28 overflow-auto break-all select-text" tabIndex={0}>
        {p.models.map(m=><li key={m.id}>{m.name} · {m.model} · {m.baseUrl}{m.hasKey?' · 含 API Key':''}</li>)}
      </ul>
      {!send&&<p>保留本机当前模型、离线模式和工具权限。恢复不会发起模型请求。</p>}
    </section>}
    {!send&&remaining>0&&<p>还有 {remaining} 项面板设置未选。点击「选择恢复内容」逐项勾选。</p>}
    {!!p.panels.length&&<section>
      <p className="font-medium">所选面板设置 · {p.panels.length} 项</p>
      <ul className="max-h-28 overflow-auto break-all select-text" tabIndex={0}>
        {p.panels.map(r=><li key={r.id}>{r.pluginId} · {r.version} · {r.key}</li>)}
      </ul>
      {send?<p>设置值可能包含敏感信息。只将快照保存在可信位置。</p>:<p>重新打开面板后读取恢复的设置。授权不变。</p>}
    </section>}
    {!!changed.length&&<Alert tone="warning">
      将替换 {changed.length} 项本机面板设置。要保留原值，请取消勾选对应项。
      <ul className="max-h-24 overflow-auto break-all" tabIndex={0}>
        {changed.map((r,i)=><li key={i}>{r.name} · {r.copy}</li>)}
      </ul>
    </Alert>}
  </>;
}
