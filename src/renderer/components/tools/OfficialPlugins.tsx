import {desktop} from '../../desktop';
import {useEffect,useState} from 'react';
import {Search} from 'lucide-react';
import type {OfficialEntry, OfficialSource} from '../../../shared/types/localTools';
import {driverLabel,pluginTerms} from '../../../shared/plugins/labels';
import {appVersionIssue} from '../../../shared/utils/pluginCompatibility';
import {newer} from '../../../shared/utils/toolVersion';
import {Button, Select} from '../../design-system';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';
import {capabilityLabel, PluginSpec} from './PluginInfo';
import {PluginSearch} from './PluginLibrary';

export const channelName = {offline:'离线包',github:'GitHub',gitee:'Gitee'};
export type BrowseOfficial = (id:string,source:OfficialSource)=>void;

export function OfficialPlugins({busy,loading,preview,initial}:{
  busy:boolean; loading:boolean; preview:BrowseOfficial; initial?:string;
}) {
  const installed=useAppStore(s=>s.localTools);
  const [rows,setRows]=useState<OfficialEntry[]>();
  const [problem,setProblem]=useState(false);
  const [query,setQuery]=useState(initial ?? '');
  const [source,setSource]=useState<OfficialSource>(desktop?'github':'offline');
  const [category,setCategory]=useState('all');
  useEffect(()=>{
    let active=true;
    getApi().tools.official().then(value=>{if(active)setRows(value);},()=>{if(active)setProblem(true);});
    return ()=>{active=false;};
  },[]);
  if (problem) return <p role="alert" className="ct-error">官方目录不可用，请核对客户端安装文件。</p>;
  if (!rows) return <p role="status">正在读取插件目录…</p>;
  const entries=rows.map(entry=>{
    const {tool,id,version}=entry;
    const current=installed.find(p=>p.id===id);
    const update=!!current && newer(version,current.version);
    const connector=id.startsWith('drivers.');
    const name=tool?.name ?? (connector ? driverLabel(id.slice(8)) : id);
    const keywords=[id,name,tool?.description,...(tool ? pluginTerms(tool) : []),
      ...(tool?.connector ? [capabilityLabel(tool.connector),...tool.connector.profile.capabilities] : [])].join(' ').toLowerCase();
    return {entry,current,update,connector,name,keywords};
  });
  const matches=entries.filter(item=>(category==='all' || (category==='updates' ? item.update :
    category==='missing' ? !item.current : category==='drivers' ? item.connector : !item.connector))
    && query.trim().toLowerCase().split(/\s+/).every(part=>item.keywords.includes(part)));
  return <section aria-label="官方插件目录" className="oc-directory">
    <div className="cb-row ex-line">
      <PluginSearch label="搜索官方插件" value={query} onChange={setQuery}/>
      <Select aria-label="官方插件类型" value={category} onChange={event=>setCategory(event.target.value)}>
        <option value="all">全部 · {rows.length}</option>
        <option value="drivers">连接器</option><option value="tools">工具</option>
        <option value="missing">未安装</option>
        <option value="updates">可更新 · {entries.filter(p=>p.update).length}</option>
      </Select>
      <span className="cb-fill"/>
      <label>获取方式
        <Select aria-label="获取方式" disabled={busy} value={source}
          onChange={event=>setSource(event.target.value as OfficialSource)}>
          {Object.entries(channelName).filter(([id])=>!desktop||id!=='offline').map(([id,name])=><option key={id} value={id}>{name}</option>)}
        </Select>
      </label>
    </div>
    <p className="ct-hint">随客户端发布的免费开源插件 · 仅选择在线渠道并点击预览后才下载。</p>
    {loading && <div className="cb-row ex-line" role="status">正在获取并核验 {channelName[source]}…
      <Button size="sm" onClick={()=>void getApi().tools.cancelPreview()}>取消获取</Button></div>}
    {!matches.length && <div className="ct-empty pl-empty"><Search/>没有匹配的插件
      <Button variant="ghost" onClick={()=>{setCategory('all');setQuery('');}}>清除筛选</Button></div>}
    {matches.map(({entry,current,update,name,connector})=>{
      const {tool,id,version,sha256}=entry;
      const issue=tool && appVersionIssue(tool.minAppVersion);
      const unavailable=!!entry.problem && source==='offline';
      return <article key={id} className="oc-row" data-release={id}>
        <div>
          <div className="cb-row ex-line"><b>{name}</b><code>v{version}</code>
            <span className="ex-tag">{connector?'连接器':'工具'}</span>
            {current && <span className="ex-tag" data-kind={update?'active':undefined}>
              已安装 v{current.version}{!current.enabled && ' · 已停用'}</span>}
          </div>
          <p>{tool?.description || id}</p>
          {entry.problem && <p className="px-warning">{entry.problem}可选择 GitHub 或 Gitee。</p>}
          {issue && <p className="px-warning">{issue}</p>}
          <details>
            <summary>来源、权限与依赖</summary>
            <div className="ct-spec">
              <span>标识</span><code>{id}</code>
              <span>发行标签</span><code>{id}-v{version}</code>
              <span>开源仓库</span><div className="oc-links">
                <code>https://github.com/KungFuBytes/ConnBase-Plugins</code>
                <code>https://gitee.com/chaolemen/connbase-plugins</code>
              </div>
              <span>SHA-256</span><code className="ex-sha">{sha256}</code>
              {tool && <><span>最低版本</span><b>ConnBase {tool.minAppVersion}</b>
                <span>离线校验</span><b>{connector?'包摘要与驱动签名已验证':'包摘要已验证'}</b>
                <PluginSpec item={tool}/></>}
            </div>
          </details>
        </div>
        {(!current || update) && <Button size="sm" disabled={busy || !!issue || unavailable}
          onClick={()=>preview(id,source)}>{update?'预览更新':'预览安装'}</Button>}
      </article>;
    })}
  </section>;
}
