import { connectionBindings, extensionPermissions, toolViews, type DriverDescriptor, type LocalTool, type PluginExtension } from '../../../shared/types/localTools';
import {isConnector,missingRoles} from '../../../shared/plugins/catalog';
import {useAppStore} from '../../store/useAppStore';
import { BINLOG_READER } from '../../../shared/types/binlog';
import { binlogRequirement, driverLabel, extensionLabel as runtimeLabel } from '../../../shared/plugins/labels';
import {boundActions,toolActions} from '../../../shared/utils/pluginActions';
import { supportsChannel } from '../../../shared/types/pluginScript';
import {isPanelService,serviceInfo} from '../../../shared/types/localTools';
import {routineLabel,type BindingSelection,type SqlRoutine} from '../../../shared/types/toolBindings';
import { Fragment } from 'react';
import { DbIcon } from '../common/DbIcon';

export const filterLabel = (tool: LocalTool) => tool.extension ? extensionLabel(tool.extension) : tool.script === 'mysql-binlog'
  ? 'QuickJS · 当前页事件分析'
  : [tool.filter.database ?? '*', tool.filter.table ?? '*'].join('.') + ' · ' + (tool.filter.operation ?? '全部操作');

export const binlogScope = '输入文本和所选页的 Binlog 事件元数据，不含 Info、SQL 正文或连接凭据';

export function invocationChannels(tool: LocalTool) {
  return (['ai', 'mcp', 'cli'] as const).filter(channel => supportsChannel(tool, channel));
}

export function portLabel(port?: number) {
  return port ? '默认端口 ' + port : '本地文件';
}

export function transportLabel({ profile, defaultPort }: DriverDescriptor) {
  if(profile.transport==='standalone')return '独立文件服务';
  return profile.transport === 'file' ? '本地文件' : profile.transport.toUpperCase() + ' · ' + portLabel(defaultPort);
}

export function capabilityLabel({ driver, profile }: DriverDescriptor) {
  const capabilities = profile.capabilities.map(cap => {
    if (cap === BINLOG_READER && driver === 'mysql') return 'Binlog 读取';
    if (cap === 'ssh.tunnel') return 'SSH 隧道';
    if (cap === 'connection.input') return '测试或连接时请求验证输入';
    if (cap === 'ssh.shared-tunnel') return '共享 SSH 跳板机';
    if (cap === 'sql.safe-mutations') return '表格写入冲突校验';
    if (cap === 'sql.cancel-query') return '取消查询';
    if (cap === 'sql.manual-transaction') return '手动事务';
    if (cap === 'sql.stream-rows') return '流式读取表数据';
    if (cap === 'sql.verified-append') return '事务追加与回读校验';
    if (cap === 'sql.verified-merge') return '按主键跳过或更新，提交前核对原值';
    if (cap === 'sql.verified-delete') return '按主键核对并删除选定的右方独有行';
    if (cap === 'sql.verified-replace') return '覆盖整表，删除前复核全表，提交前逐行回读';
    if (cap === 'sql.verified-batch') return '多表共用一个目标事务，按行处理外键依赖并一次提交';
    if (cap === 'sql.committed-stream') return '传输前核对文件和未结束的事务';
    if (cap === 'sql.schema-session') return '表结构部署与逐步回读';
    if (cap === 'sql.schema-create') return '核实目标缺表并创建空表';
    if (cap === 'sql.schema-cycle') return '成组创建循环引用的空表并核对外键';
    if (cap === 'sql.catalog-search') return '按库、Schema、对象名或列名在线查找';
    if (cap === 'sql.routines') return '查找并核对函数和存储过程';
    return cap;
  });
  const labels = capabilities.length ? ['提供 ' + capabilities.join('、')] : [];
  if (driver === 'mysql' && !profile.capabilities.includes(BINLOG_READER)) labels.push('未声明 Binlog 读取能力');
  return labels.join(' · ');
}

export function extensionLabel({ runtime }: PluginExtension) {
  const label = runtimeLabel[runtime.type];
  switch (runtime.type) {
    case 'quickjs': case 'wasm': return runtime.bindings ? (runtime.type==='quickjs'?'QuickJS':'WebAssembly')+' 连接工具' : label;
    case 'protocol': return label + ' · ' + (runtime.tls ? 'TLS' : 'TCP 明文') + ' · ' + portLabel(runtime.defaultPort);
    case 'stdio': return label + ' · ' + runtime.service + ' · 协议 v' + runtime.protocolVersion;
    case 'pipeline': return label + ' · ' + runtime.steps.length + ' 步';
  }
}

export function extensionScope({ runtime }: PluginExtension) {
  switch (runtime.type) {
    case 'quickjs': case 'wasm': return runtime.bindings
      ? '运行前按角色选择并授权连接。工具只接收授权内容，不能获取连接配置。'
      : '无需连接。在本机处理输入文本，无法直接访问网络和文件。';
    case 'protocol': return '只连接你指定的主机。发送前请核对目标和实际发送内容。';
    case 'stdio': return '需手动绑定可信程序。程序将以你的本机用户权限运行，可访问文件和网络。';
    case 'pipeline': return '按顺序传递运行结果。需启用版本匹配的独立计算工具，不支持嵌套组合。';
  }
}

const permissionText: Record<string, string> = {
  'connections:bind':'连接摘要',
  'schema:read':'字段结构或例程标识',
  'data:read':'字段结构和原值',
  'plans:read':'预计执行计划（逐次确认）',
  'network:connection': '连接指定主机',
  'process:local': '启动本机程序',
  'ui:panel': '自定义面板',
  'ai:tool': '可授权 AI 调用',
};

export const accessLabel={summary:'仅连接摘要',schema:'指定字段结构',rows:'指定字段结构和原值',plan:'预计执行计划（逐次确认）',routine:'指定函数或存储过程的标识'};

export function bindingScope(access:keyof typeof accessLabel,scope?:BindingSelection,planDatabase?:string,routine?:SqlRoutine) {
  if(access==='routine' && routine)return accessLabel.routine+' · '+routineLabel(routine);
  if(access==='plan' && planDatabase)return accessLabel.plan+' · 默认库 '+JSON.stringify(planDatabase);
  if(!scope)return accessLabel[access];
  const path=[scope.database,scope.schema,scope.table].filter(Boolean).map(s=>JSON.stringify(s)).join(' / ');
  return [accessLabel[access],path,scope.columns.map(s=>JSON.stringify(s)).join('、'),
    ...(scope.limit?['最多 '+scope.limit+' 行']:[])].join(' · ');
}

function BindingRequirements({extension}:{extension:PluginExtension}) {
  const plugins=useAppStore(s=>s.plugins);
  const roles=connectionBindings(extension);
  const missing=missingRoles(plugins.filter(isConnector),roles);
  return <>{roles.map(role=>{
    const reason=missing.find(m=>m.binding===role)?.reason;
    return <div key={role.role} className="break-all">
      {role.label} · {role.targets.map(driverLabel).join(' 或 ')} · {accessLabel[role.access]}
      {!!role.capabilities.length && <div>{role.capabilities.join('、')}</div>}
      {reason && <div className="px-warning">{reason}</div>}
    </div>;
  })}</>;
}

export function ExtensionInfo({ extension }: { extension: PluginExtension }) {
  const { runtime } = extension;
  const views=toolViews(extension);
  const permissions = extensionPermissions(extension);
  return <div className="px-info">
    <div className="cb-row ex-line">
      <span className="ex-tag" data-kind="active">{extensionLabel(extension)}</span>
      {permissions.map(p => <span key={p} title={p} className="ex-tag">{isPanelService(p)?serviceInfo(p).label:permissionText[p] ?? p}</span>)}
      {!permissions.length && <span>未申请额外权限</span>}
    </div>
    {connectionBindings(extension).length>0 && <BindingRequirements extension={extension}/>}
      {views.map(v=><div className="break-all" key={v.id}>
        {v.slot==='workbench'?'工作台标签':v.slot==='task'?'任务视图':'结果视图'} · {v.label} · {v.id}
        {v.slot==='task' && ' · '+v.source+' · '+v.output}
        {v.slot!=='workbench' && '（每次单独确认快照）'}
      </div>)}
    {runtime.type === 'protocol' && runtime.deviceModels && <div>声明适配 · {runtime.deviceModels.join('、')}</div>}
    {runtime.type === 'pipeline' && <code>{runtime.steps.map(step => step.id + ' v' + step.version).join(' → ')}</code>}
    <div className={runtime.type === 'stdio' ? 'px-warning' : undefined}>{extensionScope(extension)}</div>
  </div>;
}

export function PluginSpec({ item }: { item: LocalTool }) {
  return <>
    {item.publisher && <>
      <span>签名作者</span><b className="ex-sha">{item.author}</b>
      <span>公钥指纹</span><code className="ex-sha">{item.publisher.keyId}</code>
      {item.publisher.githubUrl && <><span>GitHub</span><code className="ex-sha">{item.publisher.githubUrl}</code></>}
      {item.publisher.giteeUrl && <><span>Gitee</span><code className="ex-sha">{item.publisher.giteeUrl}</code></>}
    </>}
    <PluginDetails item={item}/>
  </>;
}

function PluginDetails({item}:{item:LocalTool}){
  const connector = item.connector;
  const channels = invocationChannels(item);
  const invocation = channels.length > 0 && <>
    <span>调用权限</span><b>{channels.join('、').toUpperCase()} 默认关闭，可在「扩展中心」中分别授权。</b>
  </>;
  if (item.extension) {
    const permissions = extensionPermissions(item.extension);
    return <>
      <span>插件类型</span><ExtensionInfo extension={item.extension}/>
      <span>声明权限</span><code>{permissions.join(' · ') || '无'}</code>
      {invocation}
      {boundActions(item.extension).map(action=><Fragment key={action.id}>
        <span>{action.label} · 连接动作</span>
        <b>{action.id} · {action.channels.join(' / ').toUpperCase()} · 角色 {action.roles.join('、')} · {action.description}</b>
      </Fragment>)}
      {toolActions(item.extension).map(action=><Fragment key={action.id}>
        <span>{action.label}</span>
        <b>{action.id} · {action.channels.join(' / ').toUpperCase()} · {action.description}</b>
      </Fragment>)}
      {item.scriptHash && <><span>包 SHA-256</span><code className="ex-sha">{item.scriptHash}</code></>}
    </>;
  }
  if (item.script === 'mysql-binlog') return <>
    <span>插件类型</span><b>{filterLabel(item)}</b>
    <span>适用连接</span><b>{binlogRequirement}，账号须有日志读取权限</b>
    <span>读取范围</span><b>{binlogScope}</b>
    {invocation}
    <span>执行限制</span><span>禁止联网、读写文件和执行 SQL。脚本限时 2 秒。</span>
    {item.scriptHash && <><span>脚本摘要</span><code className="ex-sha">{item.scriptHash}</code></>}
  </>;
  if (connector) return <>
    <span>插件类型</span><b>连接器</b>
    <span>签名驱动</span><b className="cb-row"><DbIcon type={connector.driver} size={16}/>{driverLabel(connector.driver)}</b>
    <span>连接方式</span><code>{transportLabel(connector)}</code>
    <span>扩展能力</span><b>{capabilityLabel(connector) || '未声明'}</b>
    {connector.profile.filesystems?.map(f=><Fragment key={'files-'+f.id}>
      <span>{f.scope==='standalone'?'独立文件服务':'连接文件服务'}</span>
      <span className="break-all"><b>{f.label}</b> · {f.capabilities.map(k=>({
        read:'浏览',write:'写入',rename:'重命名',mkdir:'建目录',delete:'删除',download:'下载',upload:'上传'
      })[k]).join('、')}<br/><code>{f.rootUri}</code></span>
    </Fragment>)}
    {connector.profile.actions?.map(a=><Fragment key={'action-'+a.id}>
      <span>连接器操作</span>
      <b className="break-all">{a.label} · {a.when==='create'?'新建':a.when==='edit'?'编辑':'新建和编辑'}
        {a.writes.length?' · 可更新 '+a.writes.map(k=>connector.profile.fields?.find(f=>f.key===k)?.label).join('、'):''}
        {a.variant==='danger'?' · 需确认':''}</b>
    </Fragment>)}
    {connector.profile.fields?.map(f=><Fragment key={f.key}>
      <span>{f.type==='file'?'本机文件':f.type==='password'?'加密凭据':'连接器参数'}</span>
      <b className="break-all">{f.label} · {f.key}{f.required?'（必填）':f.requiredWhen?'（按条件必填）':''}
        {f.type==='file' && ' · '+(f.accept?.join('、')??'任意文件')+'，路径加密，驱动可读取文件'}</b>
    </Fragment>)}
  </>;
  return <>
    <span>插件类型</span><b>工具 · MySQL Binlog 筛选</b>
    <span>适用连接</span><b>{binlogRequirement}，账号须有日志读取权限</b>
    <span>工具权限</span><b>只读 Binlog 事件</b>
    <span>筛选条件</span><code>{filterLabel(item)}</code>
  </>;
}
