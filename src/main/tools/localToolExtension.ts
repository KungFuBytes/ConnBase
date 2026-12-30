import {validActions,orderedFields} from '../../shared/utils/pluginActions';
import {validRecommendations} from '../../shared/utils/panelAi';
import { connectionBindings,validPanelServices, type ToolBinding, type ExtensionRuntime, type PluginExtension } from '../../shared/types/localTools';
import { isToolVersion } from '../../shared/utils/toolVersion';
import { isRecord, requireValid } from './localToolPackage';

const ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const WASM_HEADER = Buffer.from('0061736d01000000', 'hex');

export function isPluginId(id: string, connector: boolean): boolean {
  return id.length <= 100 && ID.test(id) && !/^(?:connbase|builtin|binlog)(?:[.-]|$)/.test(id);
}

function exact(value: Record<string, unknown>, ...keys: string[]) {
  requireValid(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)),
    '扩展配置包含未知字段或缺少必要字段');
}

function names(items:unknown,max:number,pattern:RegExp,empty=false):string[] {
  requireValid(Array.isArray(items) && items.length<=max && (empty||items.length>0) &&
    new Set(items).size===items.length &&
    Array.from(items).every(value=>typeof value==='string' && pattern.test(value)),
    '请使用不重复的连接器类型或能力标识');
  return [...items];
}

function bindings(input:unknown):ToolBinding[] {
  requireValid(Array.isArray(input) && input.length>=1 && input.length<=4,'工具需声明 1 至 4 个连接角色');
  const ids=new Set<string>(),labels=new Set<string>();
  return Array.from(input,(item:unknown)=>{
    requireValid(isRecord(item),'无效的工具连接角色');
    exact(item,'role','label','targets','capabilities','access');
    const {role,label,access}=item;
    requireValid(typeof role==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(role) && !ids.has(role) &&
      typeof label==='string' && /^[\p{L}\p{N}_ .-]{1,32}$/u.test(label) && label.trim()===label &&
      !labels.has(label) && (access==='summary'||access==='schema'||access==='rows'||access==='plan'||access==='routine'),
      '请核对工具连接角色、显示名和读取范围');
    ids.add(role);labels.add(label);
    const targets=names(item.targets,8,/^[a-z][a-z0-9_]{0,31}$/);
    const capabilities=names(item.capabilities,16,/^[a-z][a-z0-9.-]{0,63}$/,true);
    if(access==='routine') {
      requireValid(capabilities.includes('sql.catalog-search') && capabilities.includes('sql.routines'),
        '读取例程标识需要 sql.catalog-search 和 sql.routines');
    } else if(access==='plan') {
      requireValid(targets.every(driver=>['mysql','postgresql','sqlite'].includes(driver)) &&
        capabilities.includes('sql.catalog-search'),'预计执行计划需要支持 sql.catalog-search 的 MySQL、PostgreSQL 或 SQLite 连接器');
    } else if (access!=='summary') {
      requireValid(targets.every(driver=>['mysql','postgresql','sqlite'].includes(driver)) &&
        capabilities.includes('sql.schema-session') && (access!=='rows'||capabilities.includes('sql.stream-rows')),
        '表结构需要 sql.schema-session，读取列值还需要 sql.stream-rows');
    }
    return {role,label,targets,capabilities,access};
  });
}

function viewConfig(input:unknown, bound:boolean, recommendationsAllowed:boolean) {
  requireValid(Array.isArray(input) && input.length>=1 && input.length<=8,'views 须为包含 1 至 8 项的视图数组');
  const ids=new Set<string>(),labels=new Set<string>();
  return Array.from(input,(item:unknown):import('../../shared/types/localTools').ToolView=>{
    requireValid(isRecord(item),'每个视图需声明 id、slot 和 label');
    const {id,slot,label,source,output}=item;
    const suggestions=Object.hasOwn(item,'recommendations');
    exact(item,'id','slot','label',...(slot==='task'?['source','output']:[]),...(suggestions?['recommendations']:[]));
    requireValid(typeof id==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(id) && !ids.has(id) &&
      (slot==='workbench'||(!bound && (slot==='result'||slot==='task'))) && typeof label==='string' &&
      /^[\p{L}\p{N}_ .-]{1,32}$/u.test(label) && label.trim()===label && !labels.has(slot+'/'+label),
      '请核对视图标识、类型和名称。标识及同类名称不得重复，绑定连接的工具仅支持工作台');
    ids.add(id);labels.add(slot+'/'+label);
    if(suggestions){
      requireValid(slot==='workbench' && recommendationsAllowed && validRecommendations(item.recommendations),
        '推荐问题仅用于声明 workspace:tabs 和 ai:conversation 的工作台，请核对问题模板');
      return {id,slot,label,recommendations:item.recommendations.map(({id,label,prompt,order})=>
        ({id,label,prompt,...(order!==undefined && {order})}))};
    }
    if(slot==='task'){
      requireValid(typeof source==='string' && isPluginId(source,false) &&
        (output==='text'||output==='json'||output==='table'),'任务视图须指定来源工具和输出类型');
      return {id,slot,label,source,output};
    }
    return {id,slot,label};
  });
}

function runtimeConfig(runtime: Record<string, unknown>, id: string): ExtensionRuntime {
  const { type, entry, defaultPort, tls, service, steps } = runtime;
  const bound=Object.hasOwn(runtime,'bindings');
  switch (type) {
    case 'quickjs':
    case 'wasm': {
      const declared=Object.hasOwn(runtime,'views');
      const services=Object.hasOwn(runtime,'services');
      const hasActions=Object.hasOwn(runtime,'actions');
      exact(runtime, 'type', 'entry',...(bound?['bindings']:[]),...(declared?['views']:[]),
        ...(services?['services']:[]),...(hasActions?['actions']:[]));
      const roles=bound?bindings(runtime.bindings):undefined;
      let actions:import('../../../sdk').ToolAction[]|undefined;
      if(hasActions){
        requireValid(validActions(runtime.actions,roles?.map(r=>r.role)),'请核对插件动作、连接角色、调用入口及参数结构');
        actions=JSON.parse(JSON.stringify(runtime.actions,orderedFields));
      }
      const requested=services?runtime.services:undefined;
      requireValid(!services || validPanelServices(requested),'面板服务必须为非空、不重复且受支持的服务列表');
      const options={...(roles && {bindings:roles}),...(declared && {views:viewConfig(runtime.views,bound,
        validPanelServices(requested) && requested.includes('workspace:tabs') && requested.includes('ai:conversation'))}),
        ...(actions && {actions}),
        ...(validPanelServices(requested) && {services:[...requested]})};
      if(type==='quickjs'){
        requireValid(entry === 'index.mjs', 'QuickJS 入口必须为 index.mjs');
        return {type,entry,...options};
      }
      requireValid(entry === 'index.wasm', 'Wasm 入口必须为 index.wasm');
      return {type,entry,...options};
    }
    case 'protocol': {
      const {deviceModels} = runtime;
      const hasModels = Object.hasOwn(runtime, 'deviceModels');
      exact(runtime, 'type', 'entry', 'defaultPort', 'tls', ...(hasModels ? ['deviceModels'] : []));
      requireValid(isPluginId(id, true), '协议连接器不能占用内置标识');
      requireValid(entry === 'index.mjs' && typeof tls === 'boolean' && typeof defaultPort === 'number'
        && Number.isInteger(defaultPort) && defaultPort >= 1 && defaultPort <= 65535,
      '协议连接器需声明 index.mjs、TLS 开关和有效默认端口');
      if (!hasModels) return { type, entry, defaultPort, tls };
      requireValid(Array.isArray(deviceModels) && deviceModels.length >= 1 && deviceModels.length <= 8
        && new Set(deviceModels).size === deviceModels.length
        && deviceModels.every(model => typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(model)),
      'deviceModels 需要 1 至 8 个不重复的设备型号，每项 1 至 40 个字符，以英文字母或数字开头，可含 . _ -');
      return { type, entry, defaultPort, tls, deviceModels:[...deviceModels] };
    }
    case 'stdio':
      exact(runtime, 'type', 'service', 'protocolVersion');
      requireValid(runtime.protocolVersion === 1, '本机程序只支持协议版本 1');
      requireValid(typeof service === 'string' && service.length <= 100 && ID.test(service), '本地服务标识无效');
      return { type, service, protocolVersion:1 };
    case 'pipeline': {
      exact(runtime, 'type', 'steps');
      requireValid(Array.isArray(steps) && steps.length >= 2 && steps.length <= 8, '组合工具需要 2 至 8 个步骤');
      const ids = new Set([id]);
      return { type, steps: steps.map(step => {
        requireValid(isRecord(step), '组合步骤无效');
        exact(step, 'id', 'version');
        requireValid(typeof step.id === 'string' && isPluginId(step.id, false) && !ids.has(step.id)
          && isToolVersion(step.version), '组合步骤需要唯一的外部工具标识和精确版本');
        ids.add(step.id);
        return { id: step.id, version: step.version };
      }) };
    }
    default: throw new Error('不支持的扩展运行方式');
  }
}

/** 对清单和本地记录执行相同校验，固定字段顺序，保留步骤顺序。 */
export function validateExtension(input: unknown, id: string): PluginExtension {
  requireValid(isRecord(input), '缺少 extension 声明');
  exact(input, 'runtime', 'ui', 'ai');
  const { ui, ai } = input;
  requireValid(typeof ui === 'boolean' && typeof ai === 'boolean' && isRecord(input.runtime), '扩展配置无效');
  const runtime = runtimeConfig(input.runtime, id);
  const actions='actions' in runtime?runtime.actions??[]:[];
  requireValid(!actions.length || ai===actions.some(action=>action.channels.includes('ai')),'动作的 AI 入口与扩展声明不一致');
  requireValid(ui || !('services' in runtime),'面板服务需要声明自定义面板');
  requireValid(!connectionBindings({runtime,ui,ai}).length || (!ui && (!ai || actions.length>0)),
    '需绑定连接的工具禁止独立面板，AI 只能调用明确声明的连接动作');
  requireValid(runtime.type !== 'protocol' || (!ui && !ai), '协议连接器不允许申请面板和 AI 权限');
  requireValid(runtime.type !== 'stdio' || !ai, '本地服务不允许申请 AI 权限');
  return { runtime, ui, ai };
}

export function requireUtf8File(bytes: Buffer | undefined, name: string): asserts bytes is Buffer {
  requireValid(Buffer.isBuffer(bytes), '请使用包含 ' + name + ' 的 .cbp 工具包');
  requireValid(bytes.length > 0 && bytes.length <= 65536 && !bytes.includes(0),
    name + ' 必须非空、不含 NUL 且不超过 64 KiB');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error(name + ' 必须使用有效的 UTF-8 编码'); }
  requireValid(text.trim(), name + ' 不能只包含空白字符');
}

export function checkExtensionFiles(ext: PluginExtension, code?: Buffer, panel?: Buffer) {
  if (ext.ui) requireUtf8File(panel, 'panel.html');
  else requireValid(panel === undefined, '该插件不允许包含 panel.html');
  switch (ext.runtime.type) {
    case 'quickjs':
    case 'protocol':
      requireUtf8File(code, 'index.mjs');
      break;
    case 'wasm':
      requireValid(Buffer.isBuffer(code) && code.length <= 65536 && code.subarray(0, 8).equals(WASM_HEADER),
        'index.wasm 文件头无效或超过 64 KiB');
      break;
    default:
      requireValid(code === undefined, '组合工具或本地服务不允许包含代码入口');
  }
}
