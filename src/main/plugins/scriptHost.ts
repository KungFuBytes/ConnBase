import { requireAppVersion } from '../../shared/utils/pluginCompatibility';
import { PluginCapabilities } from './capabilities';
import { identity, type ExtensionGrants } from './extensionGrants';
import { asText, compute, resolveMembers } from './extensionProgram';
import type { ConnectionRegistry } from '../drivers/registry';
import type { LocalToolStore } from '../tools/localTools';
import { readBinlog } from '@workbench/main/tools/binlog';
import { requireValid, isRecord } from '../tools/localToolPackage';
import { runScript } from './scriptRunner';
import { reportPluginFailure } from '../diagnostics/capture';
import { checkViewInput,scriptInput } from './scriptInput';
import { scriptLimits as limits, type ScriptRequest, type ScriptResponse } from '../../shared/types/pluginScript';
import {connectionBindings,toolViews,type LocalTool,type ViewContext} from '../../shared/types/localTools';

import type {ActionCall} from '../../../sdk';
import {checkActionInput,toolActions} from '../../shared/utils/pluginActions';
interface ActiveJob {
  request: ScriptRequest;
  tool: LocalTool;
  controller: AbortController;
  members: LocalTool[];
  checkAccess?: () => void;
}

const cancelled = '插件运行已取消';
const changed = '插件已停用、变更或移除，请重新打开';
const allowed = new Set(['requestId','id','version','scriptHash','text','binlog','workbenchId']);

/** The renderer supplies a reference, never a program, a connection configuration or events. */
export class ScriptHost {
  private jobs = new Map<string,ActiveJob>();

  readonly capabilities: PluginCapabilities;

  constructor(private registry: ConnectionRegistry, private tools: LocalToolStore,
    private worker: string, private grants?: ExtensionGrants) {
    this.capabilities = new PluginCapabilities(this, () => this.tools.list(), grants);
  }

  private resolve(request: ScriptRequest, previous?: LocalTool) {
    const current = this.tools.list().find(item=>item.id===request.id);
    requireValid(current?.enabled && current.script &&
      current.version === request.version && current.scriptHash === request.scriptHash, changed);
    requireAppVersion(current.minAppVersion);
    requireValid(current.extension?.runtime.type!=='protocol','请从协议连接器发送请求');
    if (previous) requireValid(current.script === previous.script, changed);
    if (current.script === 'mysql-binlog') {
      requireValid(isRecord(request.binlog) && typeof request.binlog.connectionId === 'string','请先选择 MySQL 事件页');
    } else requireValid(request.binlog === undefined,'独立工具无权访问数据库');
    return current;
  }

  private verifyMembers(job:ActiveJob) {
    requireValid(!job.controller.signal.aborted,cancelled);
    this.resolve(job.request,job.tool);
    job.checkAccess?.();
    const members=resolveMembers(job.tool,this.tools.list());
    requireValid(members.length===job.members.length && members.every((p,i)=>identity(p)===identity(job.members[i])),changed);
  }

  async run(request: ScriptRequest, checkAccess?: () => void,snapshot?:ViewContext,
    onProgress?:(percent:number)=>void): Promise<ScriptResponse> {
    return this.execute(request,false,checkAccess,{snapshot,onProgress});
  }

  // Separate from the renderer's text, workbench and connection entry points.
  async runAction(request:ScriptRequest,action:string,args:unknown,checkAccess:()=>void):Promise<ScriptResponse>{
    checkAccess();
    const tool=this.resolve(request);
    const spec=toolActions(tool.extension).find(a=>a.id===action);
    requireValid(spec && request.text==='' && !request.binlog && !request.workbenchId,'未声明该插件动作');
    const call={action,arguments:checkActionInput(spec,args)};
    return this.execute(request,false,checkAccess,{call});
  }

  // Only the main-process binding authority calls this entry after validating all roles.
  async runBound(request:ScriptRequest,checkAccess:()=>void):Promise<ScriptResponse> {
    checkAccess();
    return this.execute(request,true,checkAccess);
  }

  private async execute(request:ScriptRequest,bound:boolean,checkAccess?:()=>void,
    {snapshot,call,onProgress}:{snapshot?:ViewContext;call?:ActionCall;onProgress?:(percent:number)=>void}={}):Promise<ScriptResponse> {
    requireValid(isRecord(request) && Object.keys(request).every(key => allowed.has(key)) &&
      typeof request.requestId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(request.requestId) &&
      typeof request.scriptHash === 'string' && typeof request.text === 'string' &&
      Buffer.byteLength(request.text) <= limits.maxTextBytes,'插件参数无效或文本超过 64 KiB');
    requireValid(!this.jobs.has(request.requestId) && this.jobs.size < limits.maxParallel &&
      ![...this.jobs.values()].some(job=>job.tool.id === request.id),'插件正在运行，请等待或停止当前任务');
    const tool = this.resolve(request);
    requireValid(!!connectionBindings(tool.extension).length===bound,'请先在工具箱选择并授权匹配的连接');
    // A result view can only be selected by the main-process snapshot authority.
    let view:ViewContext|undefined;
    if(snapshot || Object.hasOwn(request,'workbenchId')){
      requireValid(!snapshot || (checkAccess && snapshot.slot!=='workbench' &&
        !Object.hasOwn(request,'workbenchId')),'结果视图需要独立的快照授权');
      const id=snapshot?snapshot.id:request.workbenchId;
      const slot=snapshot?snapshot.slot:'workbench';
      const selected=toolViews(tool.extension,slot).find(v=>v.id===id);
      requireValid(typeof id==='string' && selected,'插件未声明此视图');
      checkViewInput(selected,request.text);
      view={id,slot};
    }
    const controller = new AbortController();
    const job={request,tool,controller,members:resolveMembers(tool,this.tools.list()),checkAccess};
    this.jobs.set(request.requestId,job);
    try {
      const session = request.binlog && this.registry.getSession(request.binlog.connectionId);
      const check = () => {
        this.verifyMembers(job);
        if (request.binlog) requireValid(this.registry.getSession(request.binlog.connectionId) === session,'连接已改变');
      };
      if (tool.extension) {
        check();
        this.tools.extensionFiles(tool);
        const steps=job.members.length?job.members:[tool];
        let text=request.text;
        let result:ScriptResponse['result']|undefined;
        for (const step of steps) {
          check();
          requireValid(Buffer.byteLength(text)<=limits.maxTextBytes,'上一步输出超过下一步的输入上限');
          result=await compute(step,text,this.tools,this.worker,controller.signal,this.grants,{view,call,onProgress});
          check();
          text=asText(result);
        }
        check();
        requireValid(result,'组合缺少可执行步骤');
        return {result};
      }
      const code = this.tools.scriptSource(tool);
      const page = request.binlog ? await readBinlog(this.registry,request.binlog,async () => check()) : undefined;
      check();
      const input=scriptInput(tool.script!,request.text,page?.events);
      const result=await runScript(this.worker,code,input,controller.signal,
        () => reportPluginFailure('execution_failed',tool));
      check();
      return page ? {result,page} : {result};
    } finally {
      this.jobs.delete(request.requestId);
    }
  }

  cancel(requestId: string) { this.jobs.get(requestId)?.controller.abort(); }

  cancelPlugin(id:string) {
    for (const job of this.jobs.values()) {
      if (job.tool.id===id || job.members.some(member=>member.id===id)) job.controller.abort();
    }
  }

  invalidate() {
    for (const job of this.jobs.values()) {
      try { this.verifyMembers(job); }
      catch { job.controller.abort(); }
    }
  }

  cancelAll() {
    for (const job of this.jobs.values()) job.controller.abort();
  }
}
