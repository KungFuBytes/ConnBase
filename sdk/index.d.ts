/** CBP 发布清单与 QuickJS 运行接口。仅包含类型，无宿主或 Node.js 依赖。 */
export type Driver = string;
export type FilesystemCapability='read'|'write'|'mkdir'|'rename'|'delete'|'download'|'upload';
export interface FilesystemDeclaration {
  scope:'connection'|'standalone';
  id:string;
  label:string;
  rootUri:string;
  capabilities:FilesystemCapability[];
}
export interface VirtualEntry {
  name:string;
  uri:string;
  kind:'file'|'directory'|'symlink'|'other';
  size?:number;
  modifiedAt?:string;
  contentType?:string;
}
export interface VirtualContent {
  dataBase64:string;
  truncated:boolean;
  contentType?:string;
  etag?:string;
}
export interface VirtualMutation {
  success:boolean;
  entry?:VirtualEntry;
  message?:string;
}
export type DriverValue = string | number | boolean;
export interface DriverAction {
  id:string;
  label:string;
  writes:string[];
  when?:'create'|'edit'|'always';
  variant?:'primary'|'secondary'|'ghost'|'danger';
  timeoutMs?:number;
  requiresValidForm?:boolean;
  closeOnSuccess?:boolean;
}
export type FieldCondition = {field:string; oneOf:DriverValue[]} |
  {allOf:FieldCondition[]} | {anyOf:FieldCondition[]} | {not:FieldCondition};
export type DriverField = {
  key:string;
  label:string;
  description?:string;
  required?:boolean;
  visibleWhen?:FieldCondition;
  requiredWhen?:FieldCondition;
} & (
  | {type:'text'|'textarea';placeholder?:string;default?:string}
  | {type:'password';placeholder?:string;default?:never}
  | {type:'file';accept?:string[];default?:never}
  | {type:'number';min?:number;max?:number;default?:number}
  | {type:'boolean';default?:boolean}
  | {type:'select'|'radio';options:{label:string;value:string}[];default?:string}
);
export type Operation = 'INSERT' | 'UPDATE' | 'DELETE';

export type PluginLocalizations=Record<string,{
  name?:string;
  description?:string;
  views?:Record<string,string>;
  bindings?:Record<string,string>;
  actions?:Record<string,string>;
  filesystems?:Record<string,string>;
  fields?:Record<string,{label?:string;description?:string;placeholder?:string;options?:Record<string,string>}>;
}>;

interface Identity {
  localizations?:PluginLocalizations;
  /** 最多 100 个小写字母、数字和分隔符 . 或 -。 */
  id: string;
  name: string;
  /** SemVer，最多 64 字符。 */
  version: string;
  description: string;
  author?: string;
}

export type BinlogFilter = { database?: string; table?: string; operation?: Operation } &
  ({ database: string } | { table: string } | { operation: Operation });

/** 仅受信任的驱动包可附带 driver.cjs。本机文件与独立文件服务端口为 0，网络端口为 1 至 65535。 */
export interface ConnectorRuntime {
  type: 'connector';
  driver: Driver;
  defaultPort: number;
  profile: {
    kind: 'sql' | 'mongodb' | 'redis' | 'elasticsearch' | 'ssh' | 'filesystem';
    filesystems?:FilesystemDeclaration[];
    transport: 'tcp' | 'file' | 'ssh' | 'standalone';
    accentColor: string;
    capabilities: string[];
    defaults?: {username?:string; database?:string};
    fields?: DriverField[];
    actions?: DriverAction[];
  };
}
export type PipelineStep = { id: string; version: string };
export type PipelineSteps = [
  PipelineStep, PipelineStep, PipelineStep?, PipelineStep?, PipelineStep?, PipelineStep?, PipelineStep?, PipelineStep?,
];
export interface PanelRecommendation {id:string;label:string;prompt:string;order?:number}
export type PanelAiCommand=
  | {op:'openConversation';title:string;prompt:string;context:Record<string,unknown>;mode?:'ask'|'agent';send?:boolean}
  | {op:'setRecommendations';context:Record<string,unknown>;items?:PanelRecommendation[]}
  | {op:'clearRecommendations'};
/** Host-rendered surfaces. Declaring a view grants no data access. */
export type ToolView = {id:string;label:string} & (
  | {slot:'workbench';recommendations?:PanelRecommendation[]}
  | {slot:'result'}
  | {slot:'task';source:string;output:ScriptResult['type']}
);
export interface TaskViewInput {kind:'task';source:string;result:ScriptResult}
export type ToolViews = ToolView[];
export type ViewContext = Pick<ToolView,'id'|'slot'>;
export type ActionObject={
  type:'object';description?:string;properties:Record<string,ActionSchema>;additionalProperties:false;required?:string[];
};
export type ActionSchema=ActionObject | ({description?:string} & (
  | {type:'array';items:ActionSchema;minItems?:number;maxItems?:number}
  | {type:'string';enum?:string[];minLength?:number;maxLength?:number}
  | {type:'integer'|'number';minimum?:number;maximum?:number}
  | {type:'boolean'}
));
export interface ToolAction {
  id:string;
  label:string;
  description:string;
  channels:Array<'ai'|'mcp'|'cli'>;
  inputSchema:ActionObject;
}
export interface ActionCall {action:string;arguments:Record<string,JsonValue>}
export type BoundToolAction = ToolAction & {roles:string[]};
export type ComputeRuntime =
  | { type: 'quickjs'; entry: 'index.mjs'; views?: ToolViews; actions?:ToolAction[] }
  | { type: 'wasm'; entry: 'index.wasm'; views?: ToolViews; actions?:ToolAction[] }
  | { type: 'pipeline'; steps: PipelineSteps };
export type ProtocolRuntime = { type: 'protocol'; entry: 'index.mjs'; defaultPort: number; tls: boolean; deviceModels?: string[] };
export type StdioRuntime = { type: 'stdio'; service: string; protocolVersion: 1 };
export type ExtensionRuntime = ConnectorRuntime | ComputeRuntime | ProtocolRuntime | StdioRuntime
  | { type: 'binlog'; entry: 'index.mjs' }
  | { type: 'binlog-filter'; filter: BinlogFilter };

export interface ToolPublisher {keyId:string;githubUrl:string;giteeUrl:string}
interface Manifest<R extends ExtensionRuntime, P extends string[], UI extends boolean = false, AI extends boolean = false>
  extends Identity {
  schemaVersion: '1.3';
  minAppVersion: string;
  kind: R extends ConnectorRuntime | ProtocolRuntime ? 'connector' : 'tool';
  publisher?: R extends ConnectorRuntime | ProtocolRuntime ? never : ToolPublisher;
  targets: R extends { type: 'binlog' | 'binlog-filter' } ? ['mysql'] : [];
  permissions: P;
  assets?: UI extends true ? [string,...string[]] : never;
  extension: { runtime: R; ui: UI; ai: AI };
}

export type ConnectorManifest = Manifest<ConnectorRuntime, []>;
export type BinlogFilterManifest = Manifest<{ type: 'binlog-filter'; filter: BinlogFilter }, ['connector:read:mysql']>;
export type MysqlBinlogManifest = Manifest<{ type: 'binlog'; entry: 'index.mjs' }, ['binlog:read:mysql']>;
export type ProtocolManifest = Manifest<ProtocolRuntime, ['network:connection']>;
export type StdioManifest =
  | Manifest<StdioRuntime, ['process:local']>
  | Manifest<StdioRuntime, ['process:local', 'ui:panel'], true>;
type ServiceRuntime = Extract<ComputeRuntime,{type:'quickjs'|'wasm'}> & {services:[PanelService,...PanelService[]]};
export type ComputeManifest =
  | Manifest<ServiceRuntime, ['ui:panel',PanelService,...PanelService[]], true>
  | Manifest<ServiceRuntime, ['ui:panel',PanelService,...PanelService[],'ai:tool'], true, true>
  | Manifest<ComputeRuntime, []>
  | Manifest<ComputeRuntime, ['ui:panel'], true>
  | Manifest<ComputeRuntime, ['ai:tool'], false, true>
  | Manifest<ComputeRuntime, ['ui:panel', 'ai:tool'], true, true>;

export interface ToolBinding {
  role:string;
  label:string;
  targets:string[];
  capabilities:string[];
  access:'summary'|'schema'|'rows'|'plan'|'routine';
}
type BoundRuntime=({type:'quickjs';entry:'index.mjs'}|{type:'wasm';entry:'index.wasm'}) & {
  bindings:[ToolBinding,...ToolBinding[]]; views?:Array<ToolView & {slot:'workbench'}>;
  actions?:BoundToolAction[];
};
type BasePermissions=['connections:bind']|['connections:bind','schema:read']|
  ['connections:bind','data:read']|['connections:bind','schema:read','data:read'];
type BoundPermissions=BasePermissions|[...BasePermissions,'plans:read'];
export type BoundManifest=(Omit<Manifest<BoundRuntime,BoundPermissions>,'targets'> |
  Omit<Manifest<BoundRuntime & {actions:[BoundToolAction,...BoundToolAction[]]},[...BoundPermissions,'ai:tool'],false,true>,'targets'>)
  & {targets:[string,...string[]]};
/** Only approved plan roles receive this request. No session id or database name crosses the boundary. */
export interface PlanRequest {
  kind:'planRequest';
  text:string;
  role:string;
  driver:'mysql'|'postgresql'|'sqlite';
  limits:{maxTimeoutMs:number;maxPlanBytes:number;maxRows:number;maxSqlBytes:number};
}
export interface PlanProposal {mode:'estimated';sql:string;timeoutMs?:number}
export type EstimatedPlan = {
  mode:'estimated';
  truncated:boolean;
  warnings:('plan_rows_truncated'|'plan_truncated')[];
} & ({format:'text';rawPlan:string}|{format:'table';rawPlan:{
  columns:string[];rows:(string|number|boolean|null)[][];
}});
export interface SqlRoutine {
  database: string;
  schema?: string;
  packageName?: string;
  name: string;
  type: 'function' | 'procedure';
  signature?: string;
}
export type BoundActionInput=Omit<BoundToolInput,'text'> & ActionCall;
export interface BoundToolInput {
  kind:'connections';
  text:string;
  connections:Array<{
    role:string;
    driver:string;
    capabilities:string[];
    readOnly:boolean;
    plan?:EstimatedPlan;
    routine?:SqlRoutine;
    columns?:Array<{name:string;type:string;nullable:boolean;primaryKey:boolean}>;
    rows?:(string|number|boolean|null)[][];
  }>;
}

export type PluginManifest = ConnectorManifest | BinlogFilterManifest | MysqlBinlogManifest | BoundManifest
  | ProtocolManifest | StdioManifest | ComputeManifest;
export type PluginExtension = PluginManifest['extension'];
export type ScriptProfile = 'extension' | 'mysql-binlog';

/** 仅提供事件元数据。一个事件可以涉及多行。 */
export interface ScriptEvent {
  position: number;
  endPosition: number;
  serverId: number;
  eventType: string;
  database?: string;
  table?: string;
  operation?: Operation;
}

/** text 上限 64 KiB，事件上限 500 条，整个输入上限 512 KiB。 */
export type ScriptInput<Profile extends ScriptProfile = ScriptProfile> =
  Profile extends 'mysql-binlog' ? { text: string; events: ScriptEvent[] } :
  | { text: string; events?: never; view?: ViewContext; action?:never; arguments?:never }
  | ({text:'';events?:never;view?:never} & ActionCall);

/** 数值必须有限，JSON 最大嵌套深度为 24。 */
export type TableCell = string | number | boolean | null;
/** 用户从桌面表格明确发起实时只读查询时，解析 run({text}) 中的 JSON。每阶段都创建独立沙箱。 */
export type QueryDataInput =
  | { kind:'queryData'; phase:'plan'; columns:string[]; maxRows:number }
  | { kind:'queryData'; phase:'result'; columns:string[]; rows:TableCell[][] };
export type QueryDataPlan = { type:'json'; value:{ queryData:string } };
export type JsonValue = TableCell | JsonValue[] | { [key: string]: JsonValue };

/** 整个结果上限 256 KiB。表格有 1 至 32 个非空列名，最多 1000 行，每行与列数等宽。 */
export type ScriptResult =
  | { type: 'text'; text: string }
  | { type: 'json'; value: JsonValue }
  | { type: 'table'; columns: string[]; rows: TableCell[][] };

/** 在 index.mjs 中导出同步函数 run(input)，禁止返回 Promise。 */
export type Run<Profile extends ScriptProfile = ScriptProfile> = (input: ScriptInput<Profile>) => ScriptResult;
export interface Guest<Profile extends ScriptProfile = ScriptProfile> {
  run: Run<Profile>;
}

/** WebAssembly run 的 i64 返回值高 32 位为输出偏移，低 32 位为字节数。 */
export type WasmRun = (ptr: number, len: number) => bigint;
export type ProtocolInput = { phase: 'encode' | 'decode'; text: string };
export type ProtocolRequest = { type: 'json'; value: { hex: string } &
  ({ untilHex: string; length?: never } | { length: number; untilHex?: never }) };
export type ProtocolRun = (input: ProtocolInput) => ProtocolRequest | ScriptResult;
export type PanelRequest = { type: 'connbase.run'; id: string; text: string };
export type PanelCancelRun = { type: 'connbase.cancelRun'; id: string };
export type PanelProgress = { type: 'connbase.progress'; id: string; percent: number };
export type EditFields=Partial<Record<'name'|'note'|'color'|'host'|'username'|'password'|'database',string>> & {port?:number};
export type EditField=
  | {key:'port';type:'integer';min:number;max:number}
  | {key:Exclude<keyof EditFields,'port'>;type:'text'|'hostname'|'password'|'color';maxLength:number;allowEmpty:boolean};
export type EditChoice={ticket:string;fields:EditField[]};
export type EditCommand={op:'getEditFields'}|{op:'openEdit';ticket:string;fields?:EditFields};
export type WorkspaceService='workspace:tabs'|'workspace:files'|'workspace:floating'|'connections:edit'|'ai:conversation';
export type PanelSurface={kind:'tab'|'window'|'floating';viewId:string|null;context?:string};
export type PanelEnvironment={locale:string;theme:'dark'|'light';fontSize:number;fullscreen:boolean;assetBase?:string;assets?:string[]};
export type PanelEnvironmentChanged={type:'connbase.environment'} & PanelEnvironment;
export type PanelReadAsset={type:'connbase.readAsset';id:string;path:string};
export type PanelAssetReply={type:'connbase.assetResult';id:string} &
  ({bytes:Uint8Array;mime:string;error?:never}|{error:string;bytes?:never;mime?:never});
export type PanelReady={type:'connbase.ready';services:PanelService[];surface?:PanelSurface} & PanelEnvironment;
export type WorkspaceCommand=
  | EditCommand
  | PanelAiCommand
  | {op:'openPanel';viewId:null}
  | {op:'openPanel';viewId:string;context?:string}
  | {op:'openWorkbench';viewId:string}
  | {op:'openFiles'}
  | {op:'getTitle'|'close'}
  | {op:'setTitle';title:string|null}
  | {op:'openFloating';viewId:string;context?:string;width:number;height:number}
  | {op:'closeFloating';viewId?:string}
  | {op:'beginDrag'}
  | {op:'endDrag';snap?:boolean}
  | {op:'setSize';width:number;height:number};
export type WorkspaceRequest={type:'connbase.workspace';id:string} & WorkspaceCommand;
export type WorkspaceResult={value:null|string|{reused:boolean}|EditChoice|{opened:true};error?:never}|{error:string;value?:never};
export type WorkspaceReply={type:'connbase.workspaceResult';id:string} & WorkspaceResult;
export type WorkspaceRevoked={type:'connbase.workspaceRevoked';service:WorkspaceService};
export type EventService='events:connections'|'events:queries'|'events:ai'|'events:transfers'|'events:plugins';
export type ClipboardService='clipboard:read'|'clipboard:write';
export type FileService='files:read'|'files:write';
export type NetworkService=`network:https://${string}`;
export type BrowserService=`browser:${'http'|'https'}://${string}`;
export type PanelService='storage:local'|'panel:fullscreen'|EventService|ClipboardService|FileService|NetworkService|BrowserService|WorkspaceService;
export type PanelOpenUrlRequest={type:'connbase.openUrl';id:string;url:string};
export type PanelOpenUrlResult={opened:boolean;error?:never}|{error:string;opened?:never};
export type PanelOpenUrlReply={type:'connbase.openUrlResult';id:string} & PanelOpenUrlResult;
export type PanelBrowserRevoked={type:'connbase.browserRevoked';service:BrowserService};
export type PanelNetworkCommand={url:string} & ({method:'GET'|'HEAD'}|{method:'POST';body:string});
export type PanelNetworkRequest={type:'connbase.network';id:string} & PanelNetworkCommand;
export type PanelNetworkCancel={type:'connbase.networkCancel';id:string};
export type PanelNetworkResponse={status:number;contentType:string;bytes:Uint8Array};
export type PanelNetworkResult={value:PanelNetworkResponse|null;error?:never}|{error:string;value?:never};
export type PanelNetworkReply={type:'connbase.networkResult';id:string} & PanelNetworkResult;
export type PanelNetworkRevoked={type:'connbase.networkRevoked';service:NetworkService};
export type PanelFileCommand=
  | {op:'pick';multiple:boolean}
  | {op:'read';handle:string;offset:number;length?:number}
  | {op:'beginSave';name:string;size?:number;contentType?:string}
  | {op:'write';handle:string;offset:number;bytes:Uint8Array}
  | {op:'finish'|'cancel';handle:string};
export type PanelFileRequest={type:'connbase.files';id:string} & PanelFileCommand;
export interface PanelFile {
  handle:string; name:string; size:number; contentType:string; relativePath?:string;
}
export type PanelFileSelection={files:PanelFile[]};
export type PanelFileDrop=PanelFileSelection & {dropId:string;truncated:boolean};
export type PanelFileValue=PanelFileSelection | {bytes:Uint8Array;eof:boolean}
  | {handle:string;chunkBytes:number} | {written:number;nextOffset:number} | null;
export type PanelFileResult<T=PanelFileValue>={value:T;error?:never}|{error:string;value?:never};
export type PanelFileReply={type:'connbase.filesResult';id:string} & PanelFileResult;
export type PanelFileDrag={type:'connbase.drag';active:boolean;position?:{x:number;y:number}};
export type PanelFilesDropped={type:'connbase.dropped';position:{x:number;y:number}} & PanelFileResult<PanelFileDrop|null>;
export type PanelFilesRevoked={type:'connbase.filesRevoked';service:FileService};
export type PanelClipboardCommand={op:'readText'}|{op:'writeText';text:string}|{op:'writePng';png:Uint8Array};
export type PanelClipboardRequest={type:'connbase.clipboard';id:string} & PanelClipboardCommand;
export type PanelClipboardReply={type:'connbase.clipboardResult';id:string} &
  ({value:string|null;error?:never}|{error:string;value?:never});
export type PanelObserveRequest={type:'connbase.observe';id:string;service:EventService;enabled:boolean};
export type PanelObserveReply={type:'connbase.observed';id:string} &
  ({subscription:string|null;error?:never}|{error:string;subscription?:never});
export type PanelUnsubscribed={type:'connbase.revoked';service:EventService;subscription:string};
export type PanelEventAck={type:'connbase.ack';subscription:string;batch:string};
export type QueryObservationStatus='ok'|'error'|'cancelled';
export type QueryObservationMode='editor'|'transaction'|'temporary'|'explain';
export type PanelObservation={id:number;tsMs:number;task?:string} & (
  | {kind:'connection.opened'|'connection.liveness_lost'|'connection.closed';payload:{session:string}}
  | {kind:'connection.open_failed';payload:Record<string,never>}
  | {kind:'query.started';task:string;payload:{scope:'batch';mode:QueryObservationMode}}
  | {kind:'query.message';task:string;payload:{statementIndex:number}}
  | {kind:'query.finished';task:string;payload:{scope:'statement';statementIndex:number;status:QueryObservationStatus;durationMs:number}
    | {scope:'batch';status:QueryObservationStatus;durationMs:number;completedStatements:number;failedStatements:number}}
  | {kind:'transfer.progress';task:string;payload:{phase:'preview'|'write'|'commit'|'export';rows:number;total?:number;tableIndex?:number}}
  | {kind:'ai.started'|'ai.tool_started'|'ai.approval_required'|'ai.tool_finished'|'ai.finished'|'ai.error';task:string;payload:Record<string,never>}
  | {kind:'plugin.installed'|'plugin.enabled'|'plugin.disabled'|'plugin.removed'|'plugin.activated'|'plugin.activate_failed'|'plugin.stopped';payload:Record<string,never>}
);
export interface PanelEventBatch{
  type:'connbase.events';service:EventService;subscription:string;batch:string;skipped:number;events:PanelObservation[];
}
export type PanelStorageRequest = {type:'connbase.storage';id:string;key:string} &
  ({op:'get'|'delete';value?:never}|{op:'set';value:string});
export type PanelStorageReply = {type:'connbase.storageResult';id:string} &
  ({value:string|null;error?:never}|{error:string;value?:never});
export type PanelReply = { type: 'connbase.result'; id: string } &
  ({ result: ScriptResult; error?: never } | { result?: never; error: string });
export type StdioIdentity = Pick<StdioRuntime,'protocolVersion'|'service'> & {id:string;version:string};
export type StdioHello = StdioIdentity & {capabilities:['run','progress','cancel']};
export type StdioRequest = {jsonrpc:'2.0';id:string} & (
  | {method:'initialize';params:{protocolVersion:1}}
  | {method:'connect'|'disconnect';params:Record<string,never>}
  | {method:'run';params:{text:string}}
);
export type StdioResponse = {jsonrpc:'2.0';id:string} & (
  | {result:StdioHello|{connected:boolean}|ScriptResult}
  | {error:{code:number;message:string}}
);
export type StdioCancel = {jsonrpc:'2.0';method:'cancel';params:{requestId:string}};
export type StdioProgress = {jsonrpc:'2.0';id:number;method:'progress';params:{requestId:string;percent:number}};
export type StdioProgressAck = {jsonrpc:'2.0';id:number;result:{accepted:true}};
