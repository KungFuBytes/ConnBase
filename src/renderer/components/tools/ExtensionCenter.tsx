import {desktop} from '../../desktop';
import {PublisherCatalog} from './PublisherCatalog';
import {PluginLanguage} from './PluginLanguage';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { OfficialPlugins, type BrowseOfficial } from './OfficialPlugins';
import { ArrowLeft, FolderOpen } from 'lucide-react';
import { Button } from '../../design-system';
import { useAppStore } from '../../store/useAppStore';
import { dependencyStatus } from '../../store/dependency';
import './extensions.css';

interface Props {
  busy: boolean;
  error: string;
  clearError: () => void;
  importLocal: () => void;
  previewOfficial: BrowseOfficial;
  loading: boolean;
  installedRevision: number;
  children: ReactNode;
}

export function ExtensionCenter({ busy, error, clearError, importLocal, previewOfficial, loading, installedRevision, children }: Props) {
  const [browse,setBrowse]=useState(false);
  useEffect(()=>setBrowse(false),[installedRevision]);
  const { electronMode, localTools, plugins, dependency, returnFromDependency } = useAppStore();
  const missing = dependency && dependencyStatus(dependency, localTools, plugins);
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) alert.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  return <>
    <div className="cb-row cb-title ex-header">
      <h1>扩展中心</h1>
      <span className="cb-fill"/>
      {desktop && <Button disabled={busy} onClick={()=>void desktop?.manage()}>{desktop.data?'卸载数据工作台':'安装数据工作台'}</Button>}
      {electronMode && <PluginLanguage/>}
      {electronMode && <PublisherCatalog busy={busy}/>}
      <Button variant="primary" disabled={busy || !electronMode} onClick={importLocal}>
        <FolderOpen/>导入本地插件
      </Button>
    </div>
    {dependency && <div className="ex-dependency cb-row" role="status" aria-label="处理插件依赖">
      <div>
        <strong>{dependency.taskName} · {dependency.id}{dependency.version && ' v' + dependency.version}</strong>
        <p>{missing ? [dependency.reason, missing].filter(Boolean).join(' ') : '所需插件已就绪，可以返回原任务。'}</p>
      </div>
      <Button type="button" variant={missing ? 'secondary' : 'primary'} disabled={busy}
        onClick={() => { clearError(); returnFromDependency(!!missing); }}>
        <ArrowLeft/>{missing ? '取消并返回' : '返回原任务'}
      </Button>
    </div>}
    {!electronMode && <p className="ct-hint">请在 ConnBase 桌面端导入本地插件。</p>}
    {error && <div className="ct-error cb-row" role="alert" ref={alert}>
      <span>{error}</span>
      <span className="cb-fill"/>
      <button className="ct-link" onClick={clearError}>关闭</button>
    </div>}
    {electronMode && <div className="pl-kinds oc-toggle" role="group" aria-label="扩展目录">
      <button aria-pressed={!browse} disabled={busy} onClick={()=>{clearError();setBrowse(false);}}>已安装</button>
      <button aria-pressed={browse} disabled={busy} onClick={()=>{clearError();setBrowse(true);}}>官方目录</button>
    </div>}
    {browse ? <OfficialPlugins busy={busy} loading={loading} preview={previewOfficial}
      initial={missing ? dependency?.id : undefined}/> : children}
  </>;
}
