import { Button } from '../../design-system';
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import {useAppStore} from '../../store/useAppStore';
import type {ToolWorkspaceTab} from '../../../shared/types/workspace';
import {toolRevision} from '../../../shared/utils/binlogAnalysis';
import { Braces, FileCode2, Loader2, Play, ShieldCheck, Square } from 'lucide-react';
import type { BinlogRequest } from '../../../shared/types/binlog';
import {connectionBindings,type LocalTool} from '../../../shared/types/localTools';
import {BindingControls,bindingRef} from './BindingControls';
import type {BindingLaunch} from '../../../shared/types/toolBindings';
import { scriptLimits, type ScriptResponse, type ScriptResult } from '../../../shared/types/pluginScript';
import { formatError } from '../../../shared/utils/formatters';
import { getApi } from '../../services/api';
import { ExtensionInfo } from './PluginInfo';
import { useExtensionActions } from './ExtensionActions';
import { TaskOutput } from './TaskOutput';
import {EmbeddedPanel} from './EmbeddedPanel';
import './scriptRunner.css';

export const textBytes = (value: string) => new TextEncoder().encode(value).length;
export const TEXT_LIMIT = scriptLimits.maxTextBytes;

// Each mounted panel represents one plugin version, and for Binlog, one connection session.
// Clearing the id before cancellation also discards a completion already in the IPC queue.
export function useScriptRun() {
  const active = useRef<string | null>(null);
  const [progress,setProgress]=useState<number>();
  const source=useRef<string|undefined>(undefined);
  const forget=useCallback(()=>{
    if(source.current)void getApi().plugins.forgetTask(source.current).catch(()=>{});
    source.current=undefined;
  },[]);
  const cancel = useCallback(() => {
    forget();
    const id = active.current;
    active.current = null;
    if (id) void getApi().plugins.cancel(id).catch(() => {});
  }, [forget]);
  useLayoutEffect(() => cancel, [cancel]);

  async function run(tool: LocalTool, text: string, binlog?: BinlogRequest,tokens?:string[],workbenchId?:string): Promise<ScriptResponse | undefined> {
    if (active.current) return;
    if (!tool.scriptHash) throw new Error('插件缺少校验摘要，请重新安装。');
    if (textBytes(text) > TEXT_LIMIT) throw new Error('输入文本不能超过 64 KiB。');
    const requestId = crypto.randomUUID();
    forget();
    active.current = requestId;
    setProgress(undefined);
    let unsubscribe:(()=>void)|undefined;
    try {
      if(tool.extension?.runtime.type==='stdio'){
        unsubscribe=getApi().plugins.onProgress(update=>{
          if(active.current===requestId && update.requestId===requestId)setProgress(update.percent);
        });
      }
      const route=workbenchId?{workbenchId}:{};
      const response = tokens ? await getApi().plugins.runBound({tool:bindingRef(tool),requestId,text,tokens,...route})
        : await getApi().plugins.run({
        id: tool.id, version: tool.version, scriptHash: tool.scriptHash, requestId, text,...route,
        ...(binlog && { binlog }),
      });
      if (active.current === requestId){
        source.current=response.taskSource;
        return response;
      }
      if(response.taskSource)void getApi().plugins.forgetTask(response.taskSource).catch(()=>{});
    } catch (error) {
      if (active.current === requestId) throw error;
    } finally {
      unsubscribe?.();
      if (active.current === requestId) active.current = null;
    }
  }
  return { run, cancel, forget, progress };
}

export function ScriptOutput({ value }: { value: ScriptResult }) {
  if (value.type === 'table') return <div className="qs-table">
    <table aria-label="插件输出">
      <thead><tr>{value.columns.map((column, i) => <th scope="col" key={i}>{column}</th>)}</tr></thead>
      <tbody>{value.rows.map((row, n) => <tr key={n}>
        {row.map((cell, i) => <td key={i}>{String(cell)}</td>)}
      </tr>)}</tbody>
    </table>
    {!value.rows.length && <p className="qs-none">本次运行没有返回数据行。</p>}
  </div>;
  const content = value.type === 'json' ? JSON.stringify(value.value, null, 2) : value.text;
  return content ? <pre className="qs-output">{content}</pre> : <p className="qs-none">本次运行返回了空文本。</p>;
}

export function ToolWorkbench({tab}:{tab:ToolWorkspaceTab}) {
  const tool=useAppStore(s=>s.localTools.find(t=>t.id===tab.toolId));
  if(!tool || toolRevision(tool)!==tab.revision)return null;
  if(tab.viewId===null)return <EmbeddedPanel tab={tab}/>;
  return <div className="h-full min-w-0 overflow-auto p-3" role="region" aria-label={tab.title}>
    <ExtensionRunner tool={tool} initial={tab.initial} workspace={tab.viewId}/>
  </div>;
}

export function ExtensionRunner({tool,initial,workspace}: {tool:LocalTool;initial?:BindingLaunch;workspace?:string}) {
  const inputId=useId();
  const runner = useScriptRun();
  const [input, setInput] = useState('');
  const [response,setResult]=useState<ScriptResponse>();
  const result=response?.result;
  const [error, setError] = useState('');
  const [status, setStatus] = useState<'idle' | 'running' | 'stopping' | 'stopped'>('idle');
  const busy = status === 'running' || status === 'stopping';
  const privileges = useExtensionActions(tool, busy);
  const count=connectionBindings(tool.extension).length;
  const [tokens,setTokens]=useState<string[]>([]);
  const refresh=useCallback((next:string[])=>{
    runner.cancel();setStatus('idle');setError('');setResult(undefined);setTokens(next);
  },[runner.cancel]);
  const ready=privileges.ready && count===tokens.length;
  const bytes = textBytes(input);
  async function run() {
    if (busy || !ready || bytes > TEXT_LIMIT) return;
    setError('');
    setResult(undefined);
    setStatus('running');
    try {
      const response = await runner.run(tool,input,undefined,count?tokens:undefined,workspace);
      if (!response) {
        setStatus(current=>current==='stopping'?'stopped':current);
        return;
      }
      setResult(response);
    } catch (err) {
      setError(formatError(err).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
    }
    setStatus('idle');
  }
  function stop() {
    runner.cancel();
    setStatus(tool.extension?.runtime.type==='stdio'?'stopping':'stopped');
  }

  return <section className="qs-panel" aria-label={tool.name}>
    <div className="cb-row qs-heading">
      <span className="ct-symbol"><FileCode2 size={19}/></span>
      <div className="ct-summary">
        <b>{tool.name}</b><small>v{tool.version}</small>
        {workspace && <p>{tool.author} · {tool.id}</p>}
        <p>{tool.description}</p>
      </div>
      {busy ? <Button onClick={stop} disabled={status==='stopping'}><Square/>{status==='stopping'?'正在停止…':'停止'}</Button>
        : <Button variant="primary" disabled={!ready || bytes > TEXT_LIMIT} onClick={run}><Play/>运行</Button>}
    </div>
    {tool.extension && <div className="px-run-access">
      <ExtensionInfo extension={tool.extension}/>
      {privileges.controls}
    </div>}
    {count>0 && <BindingControls tool={tool} busy={busy} onTokens={refresh} initial={initial} anchor={!!workspace}/>}
    <div className="qs-columns">
      <div>
        <div className="cb-row qs-label"><label htmlFor={inputId}>输入文本</label>
          <span aria-live="polite" className={bytes > TEXT_LIMIT ? 'qs-limit' : ''}>
            {bytes > TEXT_LIMIT ? '已超出 64 KiB，请缩短输入' : bytes.toLocaleString() + ' / ' + TEXT_LIMIT.toLocaleString() + ' 字节'}
          </span></div>
        <textarea id={inputId} value={input} readOnly={busy} autoComplete="off" spellCheck={false}
          placeholder="输入要处理的文本，请勿填写密码或密钥。" aria-invalid={bytes > TEXT_LIMIT}
          onChange={e => {runner.forget();setInput(e.target.value);setStatus('idle');setError('');setResult(undefined);}}/>
      </div>
      <div>
        <div className="cb-row qs-label"><b>运行结果</b>
          {result && <span>{result.type === 'table' ? result.rows.length + ' 行' : result.type === 'json' ? 'JSON' : '纯文本'}</span>}
        </div>
        <div className="qs-result" aria-live="polite">
          {error ? <p role="alert" className="ct-error">{error}</p>
            : response ? <TaskOutput key={response.taskSource} producer={tool.id} response={response} render={ScriptOutput}/>
            : busy && runner.progress!==undefined ?
              <div className="qs-wait" role="status">
                <progress aria-label="本机程序进度" value={runner.progress} max={100} className="max-w-full"/>
                {runner.progress===100?'等待程序退出…':'已完成 '+runner.progress+'%'}
              </div>
            : <div className="qs-wait" role="status">{busy ? <><Loader2 className="animate-spin"/>正在运行…</>
              : <><Braces/>{status === 'stopped' ? '已停止，本次结果已丢弃。' : '点击「运行」后在这里查看结果。'}</>}</div>}
        </div>
      </div>
    </div>
    <p className="cb-row ct-hint"><ShieldCheck size={15}/>{workspace?'输入和结果仅保留在此标签中，关闭后清空。':'切换工具或离开页面后，输入框和结果区将清空。'}</p>
  </section>;
}
