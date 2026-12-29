import {randomUUID} from 'node:crypto';
import {connectorFor,pluginCatalog,supportsRequirements} from '../../shared/plugins/catalog';
import {connectionBindings,toolViews,type LocalTool,type ToolBinding} from '../../shared/types/localTools';
import {scriptLimits,type ScriptResult} from '../../shared/types/pluginScript';
import {planScope} from './toolPlans';
import {routineInput} from './routineInput';
import type {BindingGrant,BindingRef,BindingRequest,BindingReview,BindingRun,BindingSelection} from '../../shared/types/toolBindings';
import type {ConnectionRegistry} from '../drivers/registry';
import {inspectTable} from '../ipc/schemaPlan';
import {isRecord,requireValid} from '../tools/localToolPackage';
import {identity} from './extensionGrants';
import type {ScriptHost} from './scriptHost';
import {executeToolQuery,planToolQuery} from './toolQuery';
import {pluginColumnType} from './snapshotSources';

type Session=ReturnType<ConnectionRegistry['getSession']>;
type Check=()=>void;
interface Grant {
  info:BindingGrant;
  review:BindingReview;
  check:Check;
  payload(signal:AbortSignal,check:Check,text:string,propose:(input:string)=>Promise<ScriptResult>):Promise<object>;
}
interface Job {controller:AbortController;tokens:string[];worker:string}
const expired='连接或插件授权已失效，请重新选择并授权';
const invalid='请检查连接角色、读取范围和授权顺序';
const mismatch='连接器类型、能力或来源与工具要求不符';
const changed='未能核实表结构，请重新选择字段并授权';
const identifier=(s:unknown):s is string=>typeof s==='string' && !!s.trim() && s.length<=255 &&
  !/[;\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ufffd\ud800-\udfff]|--|\/\*/u.test(s);
function shape(item:unknown,keys:string[]) {
  requireValid(isRecord(item) && Object.keys(item).length===keys.length && keys.every(k=>Object.hasOwn(item,k)),invalid);
}

function selection(role:ToolBinding,s:BindingSelection|undefined,session:Session) {
  const engine=session.config.type;
  const rows=role.access==='rows';
  if(role.access==='summary'||role.access==='plan'||role.access==='routine') {requireValid(s===undefined,invalid);return;}
  requireValid(s && (engine==='mysql'||engine==='postgresql'||engine==='sqlite') && session.adapter.kind==='sql',mismatch);
  shape(s,['database','table','columns',...(engine==='postgresql'?['schema']:[]),...(rows?['limit']:[])]);
  // The signed schema session resolves its own catalog name and checks the file
  // stamp. A sanitized registry session deliberately has no SQLite file path.
  requireValid(identifier(s.database) && identifier(s.table) &&
    (engine!=='postgresql'||identifier(s.schema)) &&
    Array.isArray(s.columns) && s.columns.length>0 && s.columns.length<=32 &&
    new Set(s.columns).size===s.columns.length && Array.from(s.columns).every(identifier) &&
    (!rows || (Number.isSafeInteger(s.limit) && s.limit!>=1 && s.limit!<=200)),invalid);
  return structuredClone(s);
}

async function tableInput(session:Session,scope:BindingSelection,signal:AbortSignal,check:Check) {
  const {config,adapter}=session,engine=config.type;
  requireValid((engine==='mysql'||engine==='postgresql'||engine==='sqlite') && adapter.kind==='sql',mismatch);
  const inspect=adapter.capabilities?.['sql.schema-session'];
  requireValid(inspect,mismatch);
  const {database,schema,table:tableName,columns:selected,limit}=scope;
  const table={connectionId:config.id,database,schema,table:tableName};
  const active=()=>{signal.throwIfAborted();check();};
  const look=async(signal:AbortSignal,check:Check)=>{
    const active=()=>{signal.throwIfAborted();check();};
    active();
    let result:Awaited<ReturnType<typeof inspectTable>>|undefined;
    try {
      await inspect({database,schema,table:tableName,write:false},async context=>{
        active();
        requireValid(!result,changed);
        result=await inspectTable(context,table);
        active();
      },signal);
    }catch {active();throw Error(changed);}
    active();
    requireValid(result,changed);
    return result;
  };
  const {structure,identity:id,revision}=await look(signal,check);
  const names=structure.columns.map(field=>field.name);
  const columns=selected.map(name=>{
    const field=structure.columns.find(c=>c.name===name);
    requireValid(field && typeof field.type==='string' &&
      typeof field.nullable==='boolean' && typeof field.primaryKey==='boolean',changed);
    return {name,type:pluginColumnType(field.type),nullable:field.nullable,primaryKey:field.primaryKey};
  });
  const target=[database,schema,tableName].filter(Boolean).join(' / ');
  const source={engine,adapter,table,target,names,selected,check} as const;
  const plan=limit?planToolQuery(source,{type:'json',value:{
    queryData:'SELECT '+selected.map((_,i)=>'c'+(i+1)).join(',')+' FROM current_table LIMIT '+limit,
  }},limit):undefined;
  active();
  return {
    detail:[target,'字段名及基础类型 '+JSON.stringify(selected),
      ...(plan?['整表范围内最多 '+limit+' 行原值',plan.statement]:['不提供行值'])].join('\n'),
    async read(signal:AbortSignal,validate:Check){
      if(plan) {
        const result=await executeToolQuery(source,plan,signal,validate,id+revision);
        return {columns,rows:JSON.parse(result).rows};
      }
      const next=await look(signal,validate);
      requireValid(next.identity===id && next.revision===revision,changed);
      return {columns};
    },
  };
}

// Grants are owned by the desktop window, the installed artifact, the named role and
// the exact live session. A reconnect with the same saved id never revives a grant.
export class ToolBindings {
  private grants=new Map<string,Grant>();
  private jobs=new Map<string,Job>();
  private pending=new Map<string,{connectionId:string;controller:AbortController}>();
  constructor(private registry:Pick<ConnectionRegistry,'getSession'>,private scripts:Pick<ScriptHost,'runBound'|'cancel'>,
    private installed:()=>LocalTool[],private verify:(tool:LocalTool)=>Promise<unknown>|unknown,
    private owner:()=>unknown,private confirm:(detail:string,plan?:boolean)=>Promise<boolean>,private privateMode:()=>boolean) {}

  private tool(ref:BindingRef) {
    shape(ref,['id','version','scriptHash']);
    const all=this.installed();
    const tool=all.find(t=>t.id===ref.id);
    requireValid(tool && tool.script==='extension' && !!tool.scriptHash && tool.scriptHash===ref.scriptHash &&
      tool.version===ref.version && connectionBindings(tool.extension).length>0 &&
      pluginCatalog(all).some(t=>t.id===ref.id && t.kind==='tool' && t.available),expired);
    return tool;
  }

  list(ref:BindingRef):BindingGrant[] {
    this.invalidate();
    this.tool(ref);
    return Array.from(this.grants.values()).filter(g=>g.info.tool.id===ref.id).map(g=>structuredClone(g.info));
  }

  forConnection(id:string):BindingReview[] {
    requireValid(typeof id==='string' && id.length>0 && id.length<=128,invalid);
    this.invalidate();
    return Array.from(this.grants.values()).filter(g=>g.info.connectionId===id).map(g=>structuredClone(g.review));
  }

  private session(id:string) {
    try {return this.registry.getSession(id);} catch {throw Error(expired);}
  }

  async grant(input:BindingRequest):Promise<BindingGrant> {
    requireValid(isRecord(input),invalid);
    shape(input,['tool','role','connectionId',...(input.selection!==undefined?['selection']:[]),
      ...(input.planDatabase!==undefined?['planDatabase']:[]),...(input.routine!==undefined?['routine']:[])]);
    const request=structuredClone(input);
    const {tool:ref,connectionId}=request;
    const tool=this.tool(ref),signature=identity(tool),owner=this.owner();
    const role=connectionBindings(tool.extension).find(b=>b.role===request.role);
    requireValid(owner && role && typeof connectionId==='string' && connectionId.length>0 && connectionId.length<=128,invalid);
    const session=this.session(connectionId);
    const plans=role.access==='plan';
    requireValid(role.access==='routine'?isRecord(request.routine):request.routine===undefined,invalid);
    requireValid(plans?identifier(request.planDatabase):request.planDatabase===undefined,invalid);
    const {config,driver,adapter}=session;
    const label=()=>JSON.stringify([config.name,config.env,config.type,config.readOnly===true]);
    const initial=label();
    const check=()=>{
      const current=this.tool(ref);
      requireValid(this.owner()===owner && identity(current)===signature &&
        this.session(connectionId)===session && session.config===config && session.adapter===adapter &&
        session.driver===driver && config.id===connectionId && label()===initial,expired);
      const provider=connectorFor(pluginCatalog(this.installed()),config);
      requireValid(provider?.available && driver && provider.id===driver.id && provider.version===driver.version &&
        provider.driver===driver.driver && provider.profile.kind===adapter.kind &&
        supportsRequirements(provider,role) && supportsRequirements(driver,role),mismatch);
      requireValid(role.access!=='rows'||!this.privateMode(),'结构保护已开启，不能向工具提供行值');
      requireValid(!plans||!this.privateMode(),'结构保护已开启，不能向工具提供执行计划');
    };
    check();
    const scope=selection(role,request.selection,session);
    const key=tool.id;
    requireValid(!this.pending.has(key),'此工具正在等待授权');
    const controller=new AbortController(),{signal}=controller;
    const active=()=>{requireValid(!signal.aborted,expired);check();};
    this.pending.set(key,{connectionId,controller});
    try {
      await this.verify(tool);
      active();
      const data=scope?await tableInput(session,scope,signal,active):
        request.routine?await routineInput(session,request.routine,signal,active):undefined;
      const planner=plans?await planScope(session,request.planDatabase!,signal,active):undefined;
      active();
      const recipient=[tool.name+' · '+tool.id+' v'+tool.version+' · '+tool.author,
        role.label+' ('+role.role+') · '+JSON.stringify(config.name)+' · '+config.env+' · '+config.type].join('\n');
      const detail=[recipient,
        '提供角色、驱动类型、所需能力及只读标志，不提供地址、账号、密码或连接句柄。',
        planner?.detail ?? data?.detail ?? '不提供表结构和行值。',
        '此连接断开、工作台锁定或手动撤权后失效。工具箱中每次运行都会重新读取授权范围。'].join('\n');
      requireValid(await this.confirm(detail),'已取消连接授权');
      active();
      await this.verify(tool);
      active();
      const info={...request,token:randomUUID()};
      const review:BindingReview={id:tool.id,name:tool.name,author:tool.author,version:tool.version,
        role:role.role,label:role.label,access:role.access,token:info.token,selection:scope,
        ...(planner && {planDatabase:request.planDatabase}),...(request.routine && {routine:request.routine})};
      const grant:Grant={info,review,check,payload:async(signal,validate,text,propose)=>{
        const plan=planner && await planner.read(signal,validate,planner.request(role.role,text),propose,
          message=>this.confirm(recipient+'\n'+message,true));
        const result=await data?.read(signal,validate);
        validate();
        return {role:role.role,driver:config.type,capabilities:[...role.capabilities],
          readOnly:config.readOnly===true,...result,...(plan && {plan})};
      }};
      this.pending.delete(key);
      for (const g of this.grants.values()) if(g.info.tool.id===tool.id && g.info.role===role.role) this.revoke(g.info.token);
      this.grants.set(info.token,grant);
      return structuredClone(info);
    } finally {this.pending.delete(key);}
  }

  async run(input:BindingRun) {
    shape(input,['tool','tokens','text','requestId',...(input.workbenchId!==undefined?['workbenchId']:[])]);
    const {tool:ref,requestId,text,tokens,workbenchId}=structuredClone(input);
    const tool=this.tool(ref),roles=connectionBindings(tool.extension);
    requireValid(workbenchId===undefined || toolViews(tool.extension,'workbench').some(v=>v.id===workbenchId),invalid);
    const route=workbenchId?{workbenchId}:{};
    requireValid(typeof requestId==='string' && /^[a-zA-Z0-9_-]{1,80}$/.test(requestId) &&
      typeof text==='string' && Buffer.byteLength(text)<=scriptLimits.maxTextBytes &&
      Array.isArray(tokens) && tokens.length===roles.length,invalid);
    const grants=roles.map((r,i)=>{
      const g=this.grants.get(tokens[i]);
      requireValid(g && g.info.tool.id===tool.id && g.info.role===r.role,expired);
      return g;
    });
    requireValid(!this.jobs.has(requestId) && this.jobs.size<scriptLimits.maxParallel &&
      !Array.from(this.jobs.values()).some(j=>j.tokens.some(token=>tokens.includes(token))),
      '工具正在运行，请等待或停止当前任务');
    const controller=new AbortController(),worker=randomUUID(),{signal}=controller;
    const check=()=>{
      requireValid(!signal.aborted,expired);
      for(const g of grants) {
        requireValid(this.grants.get(g.info.token)===g,expired);
        g.check();
      }
    };
    const timer=setTimeout(()=>this.cancel(requestId),60_000);
    timer.unref();
    this.jobs.set(requestId,{controller,tokens,worker});
    try {
      check();
      await this.verify(tool);
      check();
      const propose=async(input:string)=>{
        check();
        requireValid(Buffer.byteLength(input)<=scriptLimits.maxTextBytes,'计划请求超过 64 KiB，请缩短输入');
        const response=await this.scripts.runBound({...ref,...route,requestId:worker,text:input},check);
        check();
        return response.result;
      };
      const connections=[];
      for(const grant of grants) {
        connections.push(await grant.payload(signal,check,text,propose));
        check();
      }
      const body=JSON.stringify({kind:'connections',text,connections});
      requireValid(Buffer.byteLength(body)<=scriptLimits.maxTextBytes,'输入和授权内容合计超过 64 KiB，请减少行数、列数或文本');
      const response=await this.scripts.runBound({...ref,...route,requestId:worker,text:body},check);
      check();
      return response.result;
    } finally {clearTimeout(timer);this.jobs.delete(requestId);}
  }

  cancel(id:string) {
    const job=this.jobs.get(id);
    if(job) {job.controller.abort();this.scripts.cancel(job.worker);}
  }
  revoke(token:string) {
    const existing=this.grants.get(token);
    if(!existing) return;
    this.grants.delete(token);
    this.pending.get(existing.info.tool.id)?.controller.abort();
    for(const [id,j] of this.jobs) if(j.tokens.includes(token)) this.cancel(id);
  }
  invalidate() {
    for(const [key,g] of this.grants) {
      try {g.check();} catch {this.revoke(key);}
    }
  }
  clear(connectionId?:string,toolId?:string) {
    for(const [id,item] of this.pending) {
      if((toolId===undefined||toolId===id)&&(connectionId===undefined||connectionId===item.connectionId)) item.controller.abort();
    }
    for(const [token,{info}] of this.grants) {
      if((connectionId===undefined||connectionId===info.connectionId) && (toolId===undefined||toolId===info.tool.id)) this.revoke(token);
    }
  }
}
