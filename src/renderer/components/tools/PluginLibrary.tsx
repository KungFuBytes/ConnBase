import { appVersionIssue } from '../../../shared/utils/pluginCompatibility';
import { Button, Input } from '../../design-system';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Blocks, FolderOpen, ChevronDown, FileCode2, Network, Search, Trash2, X } from 'lucide-react';
import { isBinlogTool, isConnector, missingRoles, canCompose, supportsRequirements, toolRequirements, type Plugin } from '../../../shared/plugins/catalog';
import {connectionBindings} from '../../../shared/types/localTools';
import type { LocalTool } from '../../../shared/types/localTools';
import { useAppStore } from '../../store/useAppStore';
import { DbIcon } from '../common/DbIcon';
import { binlogRequirement, driverLabel, pluginTerms } from '../../../shared/plugins/labels';
import { binlogScope, capabilityLabel, ExtensionInfo, filterLabel, transportLabel } from './PluginInfo';
import { useExtensionActions } from './ExtensionActions';
import { PackageCheck } from './PackageCheck';
import './pluginLibrary.css';

/** Offer one explicit action per missing dependency. */
export function PluginNeeds({plugin, busy}:{plugin: Plugin; busy: boolean}) {
  const {localTools, plugins, resolveDependency, dependency} = useAppStore();
  if (dependency || plugin.available || !plugin.enabled || plugin.kind !== 'tool') return null;
  const tool = localTools.find(item => item.id === plugin.id);
  if (!tool || !!appVersionIssue(tool.minAppVersion)) return null;
  const runtime = plugin.extension?.runtime;
  const request = { taskName:plugin.name, parentId:plugin.id };
  if (runtime?.type === 'pipeline') return <div className="cb-row ex-missing">
    {runtime.steps.filter(step => !localTools.some(t => canCompose(step, t))).map(step =>
      <button key={step.id} className="ct-link" disabled={busy} onClick={() => resolveDependency({
        ...request, ...step, reason:'组合工具需要指定版本的插件。',
      })}>处理 {step.id} v{step.version} <ArrowRight size={13}/></button>)}
  </div>;
  const providers=plugins.filter(isConnector);
  const roles=missingRoles(providers,connectionBindings(plugin.extension));
  if (roles.length) return <div className="cb-row ex-missing">
    {roles.map(({binding,reason})=>{
      const disabled=providers.find(p=>!p.enabled && supportsRequirements(p,binding));
      const label=binding.targets.map(driverLabel).join(' 或 ');
      return <button key={binding.role} className="ct-link" disabled={busy} onClick={()=>resolveDependency({
        ...request,id:disabled?.id ?? 'drivers.'+binding.targets[0],requirements:binding,reason,
      })}>{disabled?'启用 '+disabled.name:'查找 '+label+' 连接器'} · {binding.label}<ArrowRight size={13}/></button>;
    })}
  </div>;
  if (!isBinlogTool(plugin)) return null;
  const requirements = toolRequirements(plugin);
  const disabled = plugins.find(p => p.kind === 'connector' && supportsRequirements(p,requirements) && !p.enabled);
  return <button className="ct-link ex-missing" disabled={busy} onClick={() => resolveDependency({
    ...request, id:disabled?.id ?? 'drivers.mysql', driver:'mysql', requirements,
    reason:'需要声明 mysql.binlog.read 能力的 MySQL 连接器。'
  })}>{disabled ? '启用 MySQL 连接器' : '导入 MySQL 连接器'} <ArrowRight size={13}/></button>;
}

export function PluginSearch({ label, value, onChange }: {
  label: string; value: string; onChange: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const focus = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f') return;
      const state = useAppStore.getState();
      if (state.commandPaletteOpen || state.agentModalOpen || state.connectionModalOpen ||
          document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      input.current?.select();
    };
    window.addEventListener('keydown', focus);
    return () => window.removeEventListener('keydown', focus);
  }, []);
  const clear = () => { onChange(''); input.current?.focus(); };
  return <div className="pl-search">
    <Search size={15} aria-hidden="true"/>
    <Input type="search" ref={input} aria-label={label} aria-keyshortcuts="Control+F Meta+F"
      placeholder="搜索名称、标识或类型" maxLength={128} value={value}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (value) clear();
        else input.current?.blur();
      }}/>
    {value ? <button type="button" aria-label="清空搜索" title="清空搜索 (Esc)" onClick={clear}><X size={14}/></button>
      : <kbd aria-hidden="true">{navigator.platform.includes('Mac') ? '⌘F' : 'Ctrl F'}</kbd>}
  </div>;
}

const kinds = [
  { value: 'connector', label: '连接器' },
  { value: 'tool', label: '工具' },
] as const;
const icons = { 'binlog-filter': Blocks, quickjs: FileCode2, extension: FileCode2 };
const groupKind = (plugin: Plugin) => plugin.kind === 'protocol' ? 'connector' : plugin.kind;

interface Actions {
  pending: boolean;
  hasMysql: boolean;
  launch: (plugin: Plugin) => void;
  toggle: (plugin: Plugin) => void;
  remove: (item: LocalTool) => void;
}

function PluginIcon({ plugin }: { plugin: Plugin }) {
  if (plugin.kind === 'protocol') return <Network size={20}/>;
  if (plugin.kind === 'connector') return <DbIcon type={plugin.driver} size={28}/>;
  const Icon = icons[plugin.runtime];
  return <Icon size={19}/>;
}

function Launch({ plugin, actions }: { plugin: Plugin; actions: Actions }) {
  if(plugin.kind==='connector' && plugin.profile.transport==='standalone')return null;
  if (!plugin.available) return null;
  const create = plugin.kind !== 'tool' || (isBinlogTool(plugin) && !actions.hasMysql);
  return <Button size="sm" className="pl-launch" disabled={actions.pending} onClick={() => actions.launch(plugin)}>
    {create ? '新建连接' : '打开'}<ArrowRight size={14}/>
  </Button>;
}

function InstalledPlugin({ plugin, item, actions }: {
  plugin: Plugin;
  item: LocalTool;
  actions: Actions;
}) {
  const privileges = useExtensionActions(item, !plugin.available || actions.pending);
  const installed = useAppStore(s => s.localTools);
  const runtime = item.extension?.runtime;
  const missing = runtime?.type === 'pipeline' ? runtime.steps.filter(step => !installed.some(dep => canCompose(step, dep))) : [];
  return <article className="ct-row pl-row" data-plugin={plugin.id} data-enabled={plugin.enabled}>
    <span className="pl-symbol" aria-hidden="true"><PluginIcon plugin={plugin}/></span>
    <div className="pl-identity">
      <div className="cb-row ex-line">
        <b>{plugin.name}</b><code>v{plugin.version}</code>
        {!plugin.available && <span className="ex-tag">
          {plugin.enabled ? plugin.reason : '已停用'}
        </span>}
      </div>
      <div className="ex-details"><code>{item.id}</code><span>{item.author}</span><span>需要 ConnBase {item.minAppVersion} 或更高版本</span></div>
    </div>
    <div className="ct-summary">
      <p>{item.description}</p>
      {item.publisherBlock && <p role="alert" className="px-warning">{item.publisherBlock}。请核对发行信息或卸载插件。</p>}
      {!item.publisherBlock && <PluginNeeds plugin={plugin} busy={actions.pending}/>}
      {item.extension ? <>
        <ExtensionInfo extension={item.extension}/>
        {!!missing.length && <p className="px-warning">请导入或启用 {missing.map(s => s.id + ' v' + s.version).join('、')}</p>}
      </> : <div className={plugin.kind==='connector'?'pl-meta':'cb-row pl-meta'}>
        {plugin.kind === 'connector'
          ? <>{driverLabel(plugin.driver)} 连接器 · <code>{transportLabel(plugin)}</code>
              {capabilityLabel(plugin) && <details className="mt-1">
                <summary className="cursor-pointer text-[var(--cb-secondary)]">查看连接器能力</summary>
                <p className="break-words">{capabilityLabel(plugin)}</p>
              </details>}</>
          : <><span>{binlogRequirement}</span><code>{filterLabel(item)}</code>
              {item.script === 'mysql-binlog' && <span>{binlogScope}，禁止联网和文件访问</span>}</>}
      </div>}
      {plugin.kind==='connector' && plugin.available && !item.publisherBlock && plugin.profile.filesystems?.filter(f=>f.scope==='standalone').map(f=>
        <Button key={f.id} size="sm" className="max-w-full" disabled={actions.pending} title={f.label+' · '+f.rootUri}
          onClick={()=>useAppStore.getState().openIndependentFiles(plugin.id,f.id)}>
          <FolderOpen size={14}/><span className="truncate">打开 {f.label}</span>
        </Button>)}
      {privileges.controls}
      {!item.publisherBlock && (item.connector || item.script || item.publisher) && <PackageCheck item={item} key={item.id+'/'+item.version}/>}
    </div>
    <div className="cb-row pl-actions">
      <Button size="sm" variant="ghost" disabled={!!item.publisherBlock || actions.pending || privileges.busy || (!plugin.enabled && !!appVersionIssue(item.minAppVersion))} onClick={() => actions.toggle(plugin)}>
        {plugin.enabled ? '停用' : '启用'}
      </Button>
      <Button size="sm" variant="ghost" className="pl-remove" disabled={actions.pending || privileges.busy} aria-label={'卸载 ' + item.name}
        title="卸载" onClick={() => actions.remove(item)}><Trash2/></Button>
      <Launch plugin={plugin} actions={actions}/>
    </div>
  </article>;
}

export function PluginLibrary({ actions, children, focusId }: { actions: Actions; children: ReactNode; focusId?: string }) {
  const plugins = useAppStore(s => s.plugins);
  const local = useAppStore(s => s.localTools);
  const [kind, setKind] = useState<Plugin['kind'] | ''>('');
  const [query, setQuery] = useState(focusId ?? '');
  const term = query.trim().toLowerCase();
  const items = new Map(local.map(item => [item.id, item]));
  const matches = plugins.filter(p => (!kind || groupKind(p) === kind) &&
    (!term || [p.id, p.name, p.description, items.get(p.id)?.author, ...pluginTerms(items.get(p.id))]
      .some(value => value?.toLowerCase().includes(term))));
  if (!plugins.length) return <section className="ct-empty pl-empty" aria-label="已安装插件">
    <b>还没有安装插件</b>
    <p>打开「官方目录」选择插件，或导入 .cbp 插件包或 .json 筛选清单。</p>
  </section>;
  return <section className="pl-library" aria-label="已安装插件">
    <div className="cb-row pl-controls">
      <div className="pl-kinds" role="group" aria-label="插件类型">
        <button aria-pressed={!kind} onClick={() => setKind('')}>全部</button>
        {kinds.map(({ value, label }) => <button key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>
          {label}<span aria-hidden="true">{plugins.filter(p => groupKind(p) === value).length}</span>
        </button>)}
      </div>
      <span className="cb-fill"/>
      <PluginSearch label="搜索已安装插件" value={query} onChange={setQuery}/>
    </div>
    {matches.some(p => p.kind === 'tool' && isBinlogTool(p) && p.available) && children}
    {kinds.map(k => {
      const group = matches.filter(p => groupKind(p) === k.value);
      if (!group.length) return null;
      return <details className="pl-group" key={[k.value, kind, !!term].join(':')} open>
        <summary>
          <ChevronDown size={15}/>{k.label}
          <span className="cb-fill"/>
          <span className="pl-count">{group.filter(p => p.available).length} / {group.length} 可用</span>
        </summary>
        <div>
          {group.map(plugin => {
            const item = items.get(plugin.id);
            return item && <InstalledPlugin key={plugin.id + '/' + item.scriptHash} {...{ plugin, item, actions }}/>;
          })}
        </div>
      </details>;
    })}
    {!matches.length && <div className="ct-empty pl-empty"><b>没有匹配的插件</b>
      <button className="ct-link" onClick={() => {setKind('');setQuery('');}}>清除筛选条件</button>
    </div>}
    {!!matches.length && matches.some(p => p.kind === 'connector') && <p className="ct-hint">停用连接器前，请先断开使用它的连接。</p>}
  </section>;
}
