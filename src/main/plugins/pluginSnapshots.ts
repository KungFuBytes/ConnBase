import { randomUUID } from 'node:crypto';
import {toolViews,type LocalTool} from '../../shared/types/localTools';
import { snapshotTools, snapshotLimits, type SnapshotPreview, type SnapshotRequest, type ToolQueryRequest } from '../../shared/types/pluginSnapshot';
import { executeToolQuery, planToolQuery } from './toolQuery';
import { isRecord, requireValid } from '../tools/localToolPackage';
import { resolveMembers } from './extensionProgram';
import { identity } from './extensionGrants';
import type { ScriptHost } from './scriptHost';
import type { SnapshotSources } from './snapshotSources';
import {TaskSources} from './taskSources';
import {taskViews,type TaskPreview,type TaskViewRequest} from '../../shared/types/pluginSnapshot';

interface Approval {
  token: string;
  check(): void;
  run(): ReturnType<ScriptHost['run']>;
  message: string;
  timer: ReturnType<typeof setTimeout>;
  running: boolean;
  query?: AbortController;
}

const expired = '快照预览已失效，请重新预览。';
const changed = '插件或组合依赖已变更、停用或不可用，请重新选择。';

function recipients(tool: SnapshotRequest['tool'], installed: LocalTool[]) {
  requireValid(isRecord(tool) && Object.keys(tool).length === 3, '插件参数无效。');
  const root = snapshotTools(installed).find(item => item.id === tool.id);
  requireValid(root && root.version === tool.version && root.scriptHash === tool.scriptHash, changed);
  return [root, ...resolveMembers(root, installed)];
}

/** Exactly one pending or running grant per workspace. Confirmation consumes it even on failure. */
export class PluginSnapshots {
  private pending?: Approval;
  readonly tasks:TaskSources;

  constructor(readonly sources: SnapshotSources, private scripts: Pick<ScriptHost, 'run' | 'cancel'>,
    private list: () => LocalTool[], private verify: (tool: LocalTool) => void,
    private owner: () => object | undefined, private confirm: (detail: string,query?:boolean) => Promise<boolean>) {
    this.tasks=new TaskSources(list,owner);
  }

  revoke(token?: string) {
    const current = this.pending;
    if (!current || (token !== undefined && current.token !== token)) return;
    this.pending = undefined;
    clearTimeout(current.timer);
    current.query?.abort();
    if (current.running) this.scripts.cancel(current.token);
  }

  invalidate() {
    this.tasks.invalidate();
    try { this.pending?.check(); }
    catch { this.revoke(); }
  }

  previewTask(request:TaskViewRequest):TaskPreview {
    requireValid(!this.pending?.running,'请等待或撤销当前快照任务。');
    this.revoke();
    requireValid(isRecord(request) && Object.keys(request).length===3 && typeof request.source==='string' &&
      typeof request.viewId==='string' && isRecord(request.tool),'任务结果参数无效。');
    const {producer,type,text,check:checkSource}=this.tasks.read(request.source);
    const ref={...request.tool},id=request.viewId;
    const resolve=()=>{
      const all=this.list(),[tool]=recipients(ref,all);
      const match=taskViews(all,producer.id,type).find(item=>item.tool.id===tool.id && item.view.id===id);
      requireValid(match,'该视图不接受此任务来源或输出类型。');
      return match;
    };
    const {tool,view}=resolve(),revision=identity(tool);
    this.verify(tool);
    const describe=(item:LocalTool)=>item.name+' · '+item.id+' v'+item.version+' · '+item.author;
    const target='来源工具 '+describe(producer);
    const recipient='接收工具 '+describe(tool)+' · 任务视图 '+view.label+' · '+id;
    const bytes=Buffer.byteLength(text);
    const message=[target,recipient,'',type+' · '+bytes+' 字节',
      '只发送本次预览中的完整输出。请确认输出中没有密码或私人信息。'].join('\n');
    const token=randomUUID(),expires=Date.now()+90_000;
    const check=()=>{
      requireValid(this.pending?.token===token && Date.now()<expires,expired);
      checkSource();
      const current=resolve();
      requireValid(identity(current.tool)===revision && current.view.label===view.label,changed);
    };
    const timer=setTimeout(()=>this.revoke(token),90_000);
    timer.unref();
    this.pending={token,check,message,timer,running:false,run:()=>{
      this.verify(tool);
      return this.scripts.run({...ref,requestId:token,text},check,{slot:'task',id});
    }};
    return {target,recipients:[recipient],token,text,bytes};
  }

  preview(request: SnapshotRequest): SnapshotPreview {
    requireValid(!this.pending?.running, '请等待或撤销当前快照任务。');
    this.revoke();
    const owner = this.owner();
    requireValid(owner, expired);
    const {resultViewId,...snapshot}=request;
    const { check: checkSource, preview } = this.sources.prepare(snapshot);
    const ref = { ...request.tool };
    const tools = recipients(ref, this.list());
    const view=toolViews(tools[0].extension,'result').find(v=>v.id===resultViewId);
    requireValid(!Object.hasOwn(request,'resultViewId') || (request.kind==='rows' && view),
      '请选择当前插件声明的行结果视图');
    tools.forEach(tool => this.verify(tool));
    const names = tools.map(tool => tool.name + ' · ' + tool.id + ' v' + tool.version + ' · ' + tool.author);
    if(view)names[0]+=' · 结果视图 '+view.label+' · '+view.id;
    const token = randomUUID();
    const expires = Date.now() + 90_000;
    const check = () => {
      requireValid(this.pending?.token === token && Date.now() < expires && this.owner() === owner, expired);
      checkSource();
      const current = recipients(ref, this.list());
      requireValid(!view || toolViews(current[0].extension,'result').some(v=>v.id===view.id && v.label===view.label),changed);
      requireValid(current.length === tools.length && current.every((t, i) => identity(t) === identity(tools[i])), changed);
    };
    const action = preview.rowCount
      ? preview.rowCount + ' 行 · ' + preview.plainCount + ' 列原值 · ' + (preview.includeNames ? '包含原列名' : '使用别名')
      : '仅表结构 · ' + preview.plainCount + ' 个原列名';
    const message = [
      ...names, '', preview.target, action + ' · 共 ' + preview.columnCount + ' 列 · ' + preview.bytes + ' 字节',
      '仅本次运行可使用刚才预览的 JSON。工具无法访问数据库或本机文件。',
    ].join('\n');
    const timer = setTimeout(() => this.revoke(token), 90_000);
    timer.unref();
    this.pending = { token, check, message, timer, running: false, run: () => {
      tools.forEach(tool => this.verify(tool));
      const input={ ...ref, requestId: token, text: preview.text };
      return view?this.scripts.run(input,check,{slot:'result',id:view.id}):this.scripts.run(input,check);
    } };
    return { ...preview, recipients: names, token };
  }

  async previewQuery(request:ToolQueryRequest):Promise<SnapshotPreview> {
    requireValid(!this.pending?.running,'请等待当前工具完成或先撤销。');
    this.revoke();
    const owner=this.owner();
    requireValid(owner && isRecord(request) && Object.keys(request).length===4 &&
      typeof request.source==='string' && Number.isSafeInteger(request.limit) &&
      request.limit>=1 && request.limit<=snapshotLimits.rows,'请选定表格、工具、列和 1 至 200 行的上限。');
    const scope=this.sources.liveTable(request.source,request.columns);
    const ref={...request.tool},maximum=request.limit;
    const direct=()=>{
      const [tool]=recipients(ref,this.list());
      requireValid(tool.extension?.runtime.type==='quickjs' || tool.extension?.runtime.type==='wasm',
        '实时查询仅支持单个 QuickJS 或 Wasm 工具。');
      return tool;
    };
    const tool=direct(),signature=identity(tool);
    const name=tool.name+' · '+tool.id+' v'+tool.version+' · '+tool.author;
    const token=randomUUID(),controller=new AbortController();
    const expires=Date.now()+90_000;
    const check=()=>{
      requireValid(this.pending?.token===token && !controller.signal.aborted && this.owner()===owner &&
        Date.now()<expires,expired);
      scope.check();
      const now=direct();
      requireValid(identity(now)===signature && now.name===tool.name && now.author===tool.author,changed);
    };
    const step=(text:string)=>{
      check();
      this.verify(tool);
      return this.scripts.run({...ref,requestId:token,text},check);
    };
    const timer=setTimeout(()=>this.revoke(token),90_000);
    timer.unref();
    // The planning call learns only aliases and the user-specified ceiling.
    // No query, table metadata or values are sent before native approval.
    const current:Approval={token,check,message:'',timer,running:true,query:controller,
      run:async()=>{throw Error(expired);}};
    this.pending=current;
    try {
      const columns=scope.selected.map((_,i)=>'c'+(i+1));
      const plan=await step(JSON.stringify({kind:'queryData',phase:'plan',columns,maxRows:maximum}));
      check();
      const query=planToolQuery(scope,plan.result,maximum);
      const {statement,fields,limit}=query;
      const detail=fields.map((field,i)=>query.aliases[i]+' = '+field).join('、');
      current.message=[name,scope.target,detail,'',statement,'',
        '从整表查询，最多 '+limit+' 行原值。只向此工具发送结果和别名，不传递凭据。'].join('\n');
      current.run=async()=>{
        const text=await executeToolQuery(scope,query,controller.signal,check);
        return step(text);
      };
      current.running=false;
      return {query:true,token,target:scope.target,recipients:[name],text:statement,bytes:Buffer.byteLength(statement),
        rowCount:limit,columnCount:fields.length,plainCount:fields.length,includeNames:false};
    } catch(error) {
      this.revoke(token);
      throw error;
    }
  }

  async run(token: string) {
    const current = this.pending;
    requireValid(current && current.token === token && !current.running, expired);
    current.running = true;
    try {
      current.check();
      const approved=current.query ? await this.confirm(current.message,true) : await this.confirm(current.message);
      requireValid(approved, '已取消本次授权。');
      current.check();
      const { result } = await current.run();
      current.check();
      return result;
    } finally {
      this.revoke(token);
    }
  }
}
