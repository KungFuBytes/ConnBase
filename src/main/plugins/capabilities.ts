import { randomUUID } from 'node:crypto';
import {actionGrants,actionName,parseGrant} from '../../shared/utils/pluginActions';
import { pluginCatalog } from '../../shared/plugins/catalog';
import type { LocalTool } from '../../shared/types/localTools';
import type { PluginCapabilityInfo } from '../../shared/types/pluginCapability';
import { scriptLimits, type PluginChannel, type ScriptRequest, type ScriptResult } from '../../shared/types/pluginScript';
import type { AgentToolSpec } from '../agent/tools';
import { isRecord, requireValid } from '../tools/localToolPackage';
import { identity, type ExtensionGrants } from './extensionGrants';
import { resolveMembers } from './extensionProgram';
import type { ScriptHost } from './scriptHost';

interface Invocation {
  signal?: AbortSignal;
  /** Only the host holding the connection policy can supply this. */
  resolveMySQL?: (ref: string) => string;
  checkAccess?: () => void;
}

export interface PluginCapability {
  /** Internal policy data only. Never copy this to a transport or plugin. */
  targets?:Array<{id:string;revision:string;name:string;role:string}>;
  info: PluginCapabilityInfo;
  toolName: string;
  authorized: () => boolean;
  invoke: (args: unknown, context: Invocation) => Promise<ScriptResult>;
}

const text = { type: 'string', maxLength: scriptLimits.maxTextBytes, description: '输入文本，UTF-8 最多 64 KiB' };
const textSchema = { type: 'object', properties: {text}, required: ['text'], additionalProperties: false };
const binlogSchema = {
  type: 'object',
  properties: {
    text: { ...text, description: '可选的分析条件，UTF-8 最多 64 KiB' },
    connectionId: {type:'string', minLength:1, description:'已连接并允许访问的 MySQL 连接 ID 或名称'},
    file: {type:'string', minLength:1, maxLength:512, description:'MySQL 日志文件名，如 mysql-bin.000001'},
    position: {type:'integer', minimum:4, maximum:0xffffffff},
    limit: {type:'integer', minimum:1, maximum:500},
  },
  required: ['connectionId','file','position','limit'],
  additionalProperties:false,
};

function input(kind: PluginCapabilityInfo['kind'], args: unknown, context: Invocation): Pick<ScriptRequest,'text'|'binlog'> {
  requireValid(isRecord(args),'请输入插件参数对象');
  const value = kind === 'mysql-binlog' && args.text === undefined ? '' : args.text;
  requireValid(typeof value === 'string' && Buffer.byteLength(value) <= scriptLimits.maxTextBytes,'text 必须为不超过 64 KiB 的字符串');
  if (kind === 'text') {
    requireValid(Object.keys(args).length === 1 && Object.hasOwn(args, 'text'),'只允许输入 text');
    return {text:value};
  }
  requireValid(context.resolveMySQL && Object.keys(args).every(k=>Object.hasOwn(binlogSchema.properties,k)), 'Binlog 参数无效');
  const {connectionId, file, position, limit} = args;
  requireValid(typeof connectionId==='string' && connectionId.trim() && typeof file==='string' && file.length<=512 &&
    /^[\p{L}\p{M}\p{N}_.@ -]+\.\d+$/u.test(file) && !file.includes('..'),'请提供有效的 MySQL 连接和日志文件名');
  requireValid(typeof position==='number' && Number.isInteger(position) && position>=4 && position<=0xffffffff &&
    typeof limit==='number' && Number.isInteger(limit) && limit>=1 && limit<=500,'日志位置应为 4 至 4294967295 的整数，每页 1 至 500 条事件');
  return {text:value, binlog:{connectionId:context.resolveMySQL(connectionId), file, position, limit}};
}

/** Discovery is a snapshot. A call keeps its original grant, package and dependencies for the entire job. */
export class PluginCapabilities {
  private bindings?:Pick<import('./toolBindings').ToolBindings,'published'>;
  attachBindings(bindings:Pick<import('./toolBindings').ToolBindings,'published'>){this.bindings=bindings}
  constructor(
    private readonly host: Pick<ScriptHost,'run'|'runAction'|'cancel'>,
    private readonly installed: () => LocalTool[],
    private readonly grants?: ExtensionGrants,
  ) {}

  list(channel: PluginChannel): PluginCapability[] {
    const grants = this.grants;
    if (!grants) return [];
    const capabilities: PluginCapability[] = [];
    try {
      if(this.bindings)capabilities.push(...this.bindings.published(channel));
      const all = this.installed();
      const available = new Set(pluginCatalog(all).filter(p=>p.available).map(p=>p.id));
      for (const item of all) {
        if (!available.has(item.id) || !item.scriptHash) continue;
        const access = grants.state(item);
        if (!access.name) continue;
        const entries=actionGrants(item.extension,channel).filter(grant=>access[grant]);
        if (!access[channel] && !entries.length) continue;
        let members: string[];
        try { members = resolveMembers(item, all).map(identity); } catch { continue; }
        const routes=entries.length?entries:[channel];
        for(const route of routes){
          const action=route==='ai'||route==='mcp'||route==='cli'?undefined:parseGrant(item,route).action;
          const pinned = grants.pin(item,route);
          const key = identity(item);
          const authorized = () => {
            try {
              if (!pinned()) return false;
              const current = this.installed();
              const root = current.find(t=>t.id===item.id);
              if (!root?.enabled || identity(root)!==key) return false;
              if (root.script==='mysql-binlog' && !pluginCatalog(current).some(p=>p.id===root.id && p.available)) return false;
              const deps = resolveMembers(root,current);
              return deps.length===members.length && deps.every((t,i)=>identity(t)===members[i]);
            } catch { return false; }
          };
          const kind = action?'action':item.script==='mysql-binlog' ? 'mysql-binlog' : 'text';
          const info: PluginCapabilityInfo = {
            id:item.id, name:action?item.name+' · '+action.label:item.name, version:item.version, minAppVersion:item.minAppVersion, kind,
            ...(action && {action:action.id}),
            description:action?.description??Array.from(item.description).slice(0,256).join(''),
            inputSchema:action?structuredClone(action.inputSchema):kind==='text'?textSchema:binlogSchema,
          };
          const scriptHash = item.scriptHash;
          capabilities.push({
            info, toolName:action?actionName(item.id,action.id,access.name):access.name, authorized,
            invoke: async (args, context) => {
              const check = () => {
                context.signal?.throwIfAborted();
                requireValid(authorized(),'插件授权或组合依赖已变化，请重新发起请求');
                context.checkAccess?.();
              };
              check();
              const request = action?{text:''}:input(kind,args,context);
              const requestId = randomUUID();
              const cancel = () => this.host.cancel(requestId);
              context.signal?.addEventListener('abort',cancel,{once:true});
              try {
                // Keep page, credentials and connection details inside the host.
                const ref={requestId,id:item.id,version:item.version,scriptHash,...request};
                const {result} = action ? await this.host.runAction(ref,action.id,args,check) : await this.host.run(ref,check);
                check();
                return result;
              } finally {
                context.signal?.removeEventListener('abort',cancel);
              }
            }
          });
        }
      }
    } catch {
      // An unreadable grant file or installation index cannot advertise any plugin.
      return [];
    }
    return capabilities;
  }

  agentTools(signal?:AbortSignal,boundOnly=false,checkAccess?:()=>void):AgentToolSpec[] {
    const entries=boundOnly?this.bindings?.published('ai')??[]:this.list('ai').filter(p=>!p.targets);
    return entries.map(({info,toolName,authorized,invoke,targets})=>({
      name:toolName, label:info.name, risk:'read', authorized, pluginId:info.id,pluginAction:info.action,
      pluginTargets:targets,
      definition:{type:'function',function:{
        name:toolName, description:(targets?'只读连接动作 '+info.name+'。':'用户已授权的本地纯计算插件。')+info.description,
        parameters:info.inputSchema,
      }},
      execute: async args=>{
        const result = await invoke(args,{signal,checkAccess});
        requireValid(Buffer.byteLength(JSON.stringify(result))<=32768,'结果超过 AI 上下文限制，请在工具箱中查看');
        return {summary:'已调用插件 '+(targets?info.id+'/'+info.action:info.name),data:result};
      },
    }));
  }
}
