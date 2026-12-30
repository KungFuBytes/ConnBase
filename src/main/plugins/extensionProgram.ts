import type { LocalTool } from '../../shared/types/localTools';
import type { ScriptResult } from '../../shared/types/pluginScript';
import { canCompose } from '../../shared/plugins/catalog';
import { requireValid } from '../tools/localToolPackage';
import type { LocalToolStore } from '../tools/localTools';
import { runScript } from './scriptRunner';
import { reportPluginFailure } from '../diagnostics/capture';
import { runProgram } from './stdioRunner';
import type { ExtensionGrants } from './extensionGrants';

export function resolveMembers(root:LocalTool,installed:LocalTool[]) {
  const runtime=root.extension?.runtime;
  if (runtime?.type!=='pipeline') return [];
  return runtime.steps.map(step=>{
    const child=installed.find(p=>canCompose(step,p));
    requireValid(child,'组合依赖不可用，请在本地安装并启用 '+step.id+' v'+step.version);
    return child;
  });
}

export async function compute(tool:LocalTool,text:string,store:LocalToolStore,
  worker:string,signal:AbortSignal,grants?:ExtensionGrants,
  {view,call,onProgress}:{
    view?:import('../../shared/types/localTools').ViewContext;
    call?:import('../../../sdk').ActionCall;
    onProgress?:(percent:number)=>void;
  }={}):Promise<ScriptResult> {
  const runtime=tool.extension?.runtime;
  requireValid(runtime,'无效的计算工具');
  const {code}=store.extensionFiles(tool);
  if (runtime.type==='stdio') {
    requireValid(grants,'未配置本机程序');
    const program=grants.executable(tool);
    const identity={id:tool.id,version:tool.version,service:runtime.service,protocolVersion:runtime.protocolVersion};
    return runProgram(program,identity,text,signal,onProgress).catch(error => {
      if (!signal.aborted) reportPluginFailure('execution_failed',tool);
      throw error;
    });
  }
  requireValid(code && (runtime.type==='quickjs'||runtime.type==='wasm'),'此类型不支持直接执行');
  return runScript(worker,runtime.type==='wasm'?code:code.toString('utf8'),{text,...(view && {view}),...call},signal,
    () => reportPluginFailure('execution_failed',tool));
}
export function asText(output:ScriptResult) {
  return output.type==='text'?output.text:JSON.stringify(output.type==='json'?output.value:output);
}
