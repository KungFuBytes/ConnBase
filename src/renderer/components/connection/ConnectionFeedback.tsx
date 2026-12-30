import { CheckCircle2, Loader2, XCircle } from 'lucide-react';
import { Alert, Button } from '../../design-system';
import type { ConnectionStep,ConnectionTestResult } from '../../../shared/types/connection';

export function ConnectionFeedback({testing,step,result,trust,configureSsh,copy}:{
  testing:boolean;
  step:ConnectionStep;
  result:ConnectionTestResult|null;
  trust:(fingerprint:string)=>void;
  configureSsh?:()=>void;
  copy:()=>void;
}) {
  if(!testing && !result)return null;
  const diag=result?.diagnostic;
  const tone = testing ? undefined : result?.success ? 'success' : diag?.fingerprint ? 'warning' : 'danger';
  return <Alert tone={tone} className="cb-connection-notice">
    {testing && <div className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin"/>
      {{route:'正在连接网络路由…',plugin:'正在检查连接器…',ssh:'正在连接 SSH 跳板机…',connect:'正在连接数据库服务…',ping:'正在检测服务响应…'}[step]}
    </div>}
    {result && <div className="flex gap-2 items-start">
      {result.success ? <CheckCircle2 className="w-4 h-4 shrink-0"/> : <XCircle className="w-4 h-4 shrink-0"/>}
      <div className="min-w-0 flex-1">
        <strong>{result.success ? '连接测试通过 · 延迟 '+result.latencyMs+' ms' : diag?.fingerprint?'核对 SSH 主机':'连接测试失败'}</strong>
        <p className="mt-1 break-words">{result.success ? result.serverVersion : result.message}</p>
        {diag && <>
          <p className="mt-1 text-[var(--cb-secondary)]">{diag.hint}</p>
          {diag.fingerprint && <code className="break-all block my-2">{diag.fingerprint}</code>}
          <div className="mt-2 flex flex-wrap items-center gap-3">
            {diag.fingerprint && <Button variant="primary" size="sm" onClick={()=>trust(diag.fingerprint!)}>指纹一致，信任此主机</Button>}
            {configureSsh && ['dns','tcp','handshake'].includes(diag.stage) &&
              <Button size="sm" onClick={configureSsh}>配置 SSH 隧道</Button>}
            <Button size="sm" variant="ghost" onClick={copy}>复制诊断信息</Button>
            <code className="break-all text-[var(--cb-secondary)]">{diag.code}</code>
          </div>
        </>}
      </div>
    </div>}
  </Alert>;
}
