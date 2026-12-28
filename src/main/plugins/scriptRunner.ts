import { fork } from 'node:child_process';
import { scriptLimits as limits, type ScriptInput, type ScriptResult } from '../../shared/types/pluginScript';

const errors = {
  timeout:'脚本执行超时', module:'index.mjs 载入失败，请检查语法和外部导入',
  entry:'index.mjs 需要具名导出同步函数 run', run:'插件执行失败或超过资源限制',
  result:'插件返回值不符合结果规范，请返回同步 JSON 数据',
  size:'插件输出超过 256 KiB',
};
function launch(path: string): {child:NodeJS.EventEmitter; send:(job:object)=>void; kill:()=>void} {
  const env: Record<string,string> = {};
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.versions.electron) {
    const { utilityProcess } = require('electron') as typeof import('electron');
    const child = utilityProcess.fork(path,[],{env,execArgv:[],stdio:'ignore',serviceName:'ConnBase Plugin'});
    return {
      child, send: (job: object) => child.postMessage(job),
      kill: () => child.kill(),
    };
  }
  const child = fork(path,[],{env,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
  return {child,send:(job: object)=>child.send(job),kill:()=>child.kill('SIGKILL')};
}

function scalar(value: unknown) {
  return value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value);
}

function jsonValue(value: unknown, depth = 0): boolean {
  if (scalar(value)) return true;
  if (typeof value !== 'object' || !value || depth >= limits.maxDepth) return false;
  return Object.values(value).every(child => jsonValue(child, depth + 1));
}

/** Treat the child reply as untrusted even though it has no direct access to the transport. */
export function validResult(value: unknown): value is ScriptResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string,unknown>;
  const size = Object.keys(record).length;
  if (record.type === 'text') return size === 2 && typeof record.text === 'string';
  if (record.type === 'json') return size === 2 && jsonValue(record.value);
  if (record.type !== 'table' || size !== 3) return false;
  const {columns,rows} = record;
  return Array.isArray(columns) && columns.length >= 1 && columns.length <= limits.maxColumns &&
    columns.every(col => typeof col === 'string' && col.trim().length > 0) &&
    Array.isArray(rows) && rows.length <= limits.maxRows &&
    rows.every(row => Array.isArray(row) && row.length === columns.length && row.every(scalar));
}

export async function runScript(path: string, code: string | Buffer, data: ScriptInput & {phase?: "encode"|"decode"},
  signal?: AbortSignal, onFailure?: () => void): Promise<ScriptResult> {
  signal?.throwIfAborted();
  const input = JSON.stringify(data);
  if (Buffer.byteLength(data.text)>limits.maxTextBytes || Buffer.byteLength(input)>limits.maxInputBytes) {
    throw new Error('插件输入过大，请缩短文本或减少事件条数');
  }
  return new Promise<ScriptResult>((resolve,reject) => {
    const {child,send,kill} = launch(path);
    let done = false;
    const finish = (result?: ScriptResult, message = '插件进程异常退出') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      try { kill(); } catch { /* The process can already have exited. */ }
      if (result) resolve(result);
      else reject(new Error(message));
    };
    const cancel = () => finish(undefined,'插件运行已取消');
    const timer = setTimeout(()=>finish(undefined,errors.timeout),limits.processMs);
    signal?.addEventListener('abort',cancel,{once:true});
    child.once('exit',()=>finish());
    child.once('error',()=>finish());
    child.once('message',(reply: unknown) => {
      if (done) return;
      try {
        const {json,error} = reply as {json?: string; error?: keyof typeof errors};
        if (error && Object.hasOwn(errors,error)) return finish(undefined,errors[error]);
        if (typeof json !== 'string' || Buffer.byteLength(json)>limits.maxResultBytes) return finish(undefined,errors.result);
        const result: unknown = JSON.parse(json);
        if (!validResult(result)) return finish(undefined,errors.result);
        finish(result);
      } catch { finish(undefined,errors.result); }
    });
    try { send(typeof code === "string" ? {code,input} : {wasm:code.toString("base64"),input}); } catch { finish(); }
  }).catch(error => {
    // Only sandbox failures reach this point. Do not forward input, guest errors or output.
    if (!signal?.aborted) onFailure?.();
    throw error;
  });
}
