import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { StdioIdentity, StdioRequest, StdioProgressAck, StdioCancel } from '../../../sdk';
import type { ScriptResult } from '../../shared/types/pluginScript';
import { scriptLimits } from '../../shared/types/pluginScript';
import { validResult } from './scriptRunner';

const phaseMs = 5000;
const idleMs = 30000;
const deadlineMs = 600000;
const maxLine = scriptLimits.maxResultBytes + 1024;
const badReply = '本机程序返回了无效的 JSON-RPC 消息';
const failed = '本机程序异常退出，已丢弃本次结果';

function exact(value:unknown,...keys:string[]):value is Record<string,unknown>{
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
}

function matches(result:unknown,identity:StdioIdentity){
  return exact(result,'protocolVersion','service','id','version','capabilities') &&
    result.protocolVersion===1 && result.protocolVersion===identity.protocolVersion &&
    result.id===identity.id && result.version===identity.version && result.service===identity.service &&
    Array.isArray(result.capabilities) && result.capabilities.length===3 &&
    result.capabilities[0]==='run' && result.capabilities[1]==='progress' && result.capabilities[2]==='cancel';
}

/** Bind one trusted local program to one authorized job. Never reuse a process across callers. */
export async function runProgram(path:string,identity:StdioIdentity,text:string,signal:AbortSignal,
  onProgress?:(percent:number)=>void):Promise<ScriptResult> {
  signal.throwIfAborted();
  if(Buffer.byteLength(text)>scriptLimits.maxTextBytes)throw Error('本机程序输入超过 64 KiB');
  const cwd=mkdtempSync(join(tmpdir(),'connbase-rpc-'));
  try {
    return await new Promise<ScriptResult>((resolve,reject)=>{
      const env:NodeJS.ProcessEnv={TMP:cwd,TEMP:cwd,LANG:'C.UTF-8'};
      if (process.env.SystemRoot) env.SystemRoot=process.env.SystemRoot;
      const child=spawn(path,[],{stdio:['pipe','pipe','ignore'],shell:false,windowsHide:true,cwd,env});
      let phase:StdioRequest['method']|'exit'='initialize';
      let pending='', reason='', settled=false;
      let progress=-1,sequence=0;
      let result:ScriptResult|undefined;
      let timer:ReturnType<typeof setTimeout>;
      const deadline=setTimeout(()=>stop('本机程序超过 10 分钟运行时限',true),deadlineMs);
      function finish(status:number|null){
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        clearTimeout(deadline);
        signal.removeEventListener('abort',cancel);
        if(reason || status!==0 || phase!=='exit' || length || !result)reject(Error(reason || failed));
        else resolve(result);
      }
      function terminate(){
        if(settled)return;
        child.kill('SIGKILL');
        // A grandchild may keep an inherited pipe open after the chosen process has exited.
        if(!settled)timer=setTimeout(()=>{
          child.stdin.destroy();
          child.stdout.destroy();
          finish(null);
        },1000);
      }
      function stop(message:string,notify=false){
        if(settled || reason)return;
        reason=message;
        clearTimeout(timer);
        clearTimeout(deadline);
        if(notify && phase==='run' && pending && !child.stdin.destroyed && !child.stdin.writableEnded){
          const notification:StdioCancel={jsonrpc:'2.0',method:'cancel',params:{requestId:pending}};
          child.stdin.end(JSON.stringify(notification)+'\n');
          if(!settled)timer=setTimeout(terminate,400);
        }else terminate();
      }
      function cancel(){stop('运行已取消',true)}
      function arm(){
        clearTimeout(timer);
        timer=setTimeout(()=>stop('本机程序响应超时',true),phase==='run'?idleMs:phaseMs);
      }
      function write(data:StdioRequest|StdioProgressAck){
        if(!settled && !reason)child.stdin.write(JSON.stringify(data)+'\n');
      }
      function request(next:StdioRequest){
        pending=next.id;
        phase=next.method;
        arm();
        write(next);
      }
      function receive(reply:unknown){
        if(phase==='exit')return stop(badReply);
        if(phase==='run' && exact(reply,'jsonrpc','id','method','params') && reply.method==='progress'){
          const {params,id}=reply;
          if(reply.jsonrpc!=='2.0' || id!==sequence+1 || !exact(params,'requestId','percent') ||
            params.requestId!==pending || typeof params.percent!=='number' || !Number.isInteger(params.percent) ||
            params.percent<=progress || params.percent>100)return stop(badReply);
          sequence++;
          progress=params.percent;
          arm();
          onProgress?.(progress);
          write({jsonrpc:'2.0',id:sequence,result:{accepted:true}});
          return;
        }
        if(!exact(reply,'jsonrpc','id','result') || reply.jsonrpc!=='2.0' || reply.id!==pending){
          if(exact(reply,'jsonrpc','id','error') && reply.jsonrpc==='2.0' && reply.id===pending)
            return stop('本机程序报告执行失败');
          return stop(badReply);
        }
        const data=reply.result;
        switch(phase){
          case 'initialize':
            if(!matches(data,identity))return stop('本机程序握手失败，请核对协议、插件、版本和服务标识');
            request({jsonrpc:'2.0',id:randomUUID(),method:'connect',params:{}});
            break;
          case 'connect':
            if(!exact(data,'connected') || data.connected!==true)return stop('本机程序未就绪');
            request({jsonrpc:'2.0',id:randomUUID(),method:'run',params:{text}});
            break;
          case 'run':
            if(!validResult(data) || Buffer.byteLength(JSON.stringify(data))>scriptLimits.maxResultBytes)
              return stop(badReply);
            result=data;
            request({jsonrpc:'2.0',id:randomUUID(),method:'disconnect',params:{}});
            break;
          case 'disconnect':
            if(!exact(data,'connected') || data.connected!==false)return stop('本机程序未确认断开');
            phase='exit';
            arm();
            child.stdin.end();
        }
      }

      // Bound allocation even if an untrusted peer fragments or never terminates a frame.
      const frame=Buffer.alloc(maxLine);
      const decoder=new TextDecoder('utf-8',{fatal:true});
      let length=0;
      child.once('error',()=>stop('无法启动绑定程序'));
      child.stdin.on('error',()=>stop('本机程序未接收请求'));
      child.stdout.on('error',()=>stop('无法读取本机程序响应'));
      child.stdout.on('data',(chunk:Buffer)=>{
        try{
          let start=0;
          while(start<chunk.length && !reason && !settled){
            const newline=chunk.indexOf(10,start);
            const end=newline===-1?chunk.length:newline;
            if(length+end-start>frame.length)return stop('本机程序输出过大');
            length+=chunk.copy(frame,length,start,end);
            if(newline===-1)return;
            const body=decoder.decode(frame.subarray(0,length));
            length=0;
            start=end+1;
            receive(JSON.parse(body));
          }
        }catch{stop(badReply)}
      });
      child.once('close',finish);
      signal.addEventListener('abort',cancel,{once:true});
      request({jsonrpc:'2.0',id:randomUUID(),method:'initialize',params:{protocolVersion:1}});
    });
  } finally {
    try {rmSync(cwd,{recursive:true,force:true});} catch { /* A crashed program may still hold a file lock. */ }
  }
}
