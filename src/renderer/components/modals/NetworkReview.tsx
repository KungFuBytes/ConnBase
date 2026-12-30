import React from 'react';
import type {SyncPreview} from '../../../shared/types/sync';
import {Alert} from '../../design-system';

export function NetworkReview({preview:p,send}:{preview:SyncPreview;send:boolean}){
  return <>
    {!!p.profiles.length&&<section>
      <p className="font-medium">所选网络配置 · {p.profiles.length} 项</p>
      <ul className="max-h-32 overflow-auto break-all select-text" tabIndex={0}>
        {p.profiles.map(n=><li key={n.id}>{n.name} · {n.kind.toUpperCase()} · {n.env.toUpperCase()} · {n.host}:{n.port}
          {n.auth!=='none'&&!n.login&&' · 需补凭据'}</li>)}
      </ul>
    </section>}
    {!!p.unbound&&<Alert tone="warning">{p.unbound} 条连接缺少完整路由。使用前须重新配置，不会自动直连。</Alert>}
    {!send&&!!p.hostKeys.length&&<section>
      <p className="font-medium">请通过可信渠道核对 SSH 主机指纹</p>
      <ul className="max-h-36 overflow-auto break-all select-text" tabIndex={0}>
        {p.hostKeys.map((key,i)=><li key={i}>{key}</li>)}
      </ul>
    </section>}
    {!send&&p.availableLogins>p.logins.length&&<Alert tone="info">
      快照含 {p.availableLogins} 项凭据，已选 {p.logins.length} 项。可在「选择恢复内容」中逐项勾选。
      {!!p.catalog?.services.length&&'服务账号请展开「同步服务凭据」。'}
    </Alert>}
    {!send&&!!p.counts.serviceSecrets&&<p>账号将加密保存在本机，不会自动联网或开启定时上传。</p>}
    {!!p.logins.length&&<section>
      <p className="font-medium">{send?'将加密保存':'将恢复'} {p.logins.length} 项登录凭据</p>
      <ul className="max-h-32 overflow-auto break-all select-text" tabIndex={0}>
        {p.logins.map((line,i)=><li key={i}>{line}</li>)}
      </ul>
      {send&&<Alert tone="warning">持有快照和同步口令的人可以读取这些凭据。</Alert>}
    </section>}
  </>;
}
