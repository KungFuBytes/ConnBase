import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ScriptResult } from '../../shared/types/pluginScript';
import { scriptLimits } from '../../shared/types/pluginScript';
import { validResult } from './scriptRunner';

/** Only for a locally chosen executable. No argument, environment or program is supplied by a manifest. */
export async function runProgram(path:string,text:string,signal:AbortSignal):Promise<ScriptResult> {
  signal.throwIfAborted();
  const id=randomUUID();
  const cwd=mkdtempSync(join(tmpdir(),'connbase-rpc-'));
  try {
    return await new Promise<ScriptResult>((resolve,reject)=>{
      const env:NodeJS.ProcessEnv={TMP:cwd,TEMP:cwd,LANG:'C.UTF-8'};
      if (process.env.SystemRoot) env.SystemRoot=process.env.SystemRoot;
      const child=spawn(path,[],{stdio:['pipe','pipe','ignore'],shell:false,windowsHide:true,cwd,env});
      const chunks:Buffer[]=[];
      let size=0,reason='';
      const stop=(message:string)=>{
        if (reason) return;
        reason=message;
        child.kill('SIGKILL');
      };
      const cancel=()=>stop('运行已取消');
      const timer=setTimeout(()=>stop('本机程序运行超时'),10000);
      signal.addEventListener('abort',cancel,{once:true});
      child.once('error',()=>stop('无法启动绑定程序'));
      child.stdin.on('error',()=>stop('本机程序未接收请求'));
      child.stdout.on('data',(chunk:Buffer)=>{
        size+=chunk.length;
        if (size>scriptLimits.maxResultBytes+1024) stop('本机程序输出过大');
        else chunks.push(chunk);
      });
      child.once('close',status=>{
        clearTimeout(timer);
        signal.removeEventListener('abort',cancel);
        if (reason || status!==0) return reject(new Error(reason || '本机程序异常退出'));
        try {
          const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)).trim();
          if (raw.includes('\n') || raw.includes('\r')) throw Error();
          const reply=JSON.parse(raw);
          if (reply.jsonrpc!=='2.0'||reply.id!==id||'error' in reply||!validResult(reply.result)||
              Buffer.byteLength(JSON.stringify(reply.result))>scriptLimits.maxResultBytes) throw Error();
          resolve(reply.result);
        } catch {reject(new Error('本机程序返回了无效的 JSON-RPC 结果'));}
      });
      child.stdin.end(JSON.stringify({jsonrpc:'2.0',id,method:'run',params:{text}})+'\n');
    });
  } finally {
    try {rmSync(cwd,{recursive:true,force:true});} catch { /* Program may still hold a Windows file lock. */ }
  }
}
