import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpCircle, Download, FolderOpen, RefreshCw } from 'lucide-react';
import { version } from '../../../../package.json';
import type { UpdateChannel, UpdatePreferences, UpdateState } from '../../../shared/types/updates';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Select } from '../../design-system';
import { getApi, isElectronAvailable } from '../../services/api';
import { ConnBaseLogo } from '../common/DbIcon';
import { DiagnosticSettings } from './DiagnosticSettings';
import './updates.css';

const labels = { normal: '可用更新', recommended: '建议更新', required: '必须更新' };
const mb = (value: number) => (value / 1048576).toFixed(1) + ' MB';

export function UpdateCenter() {
  const [state, setState] = useState<UpdateState>();
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState('');
  const announced = useRef('');
  const api = isElectronAvailable() ? getApi().updates : undefined;
  const show = () => setOpen(true);

  useEffect(() => {
    if (!api) return;
    let active = true;
    function receive(next: UpdateState) {
      if (!active) return;
      setState(next);
      const release = next.release;
      if (release && release.policy !== 'normal' && announced.current !== release.version) {
        announced.current = release.version;
        setOpen(true);
      }
    }
    const unsubscribe = api.subscribe(receive);
    api.state().then(receive).catch(() => { if (active) setFailure('读取更新设置失败，请重新打开工作台。'); });
    window.addEventListener('connbase:about', show);
    return () => { active = false; unsubscribe(); window.removeEventListener('connbase:about', show); };
  }, [api]);

  if (!api) return <div className="app-no-drag cb-brand" title={'ConnBase v' + version}><ConnBaseLogo />ConnBase</div>;
  const { release, preferences: prefs, phase, target, preferencesError } = state ?? {};
  const running = phase === 'checking' || phase === 'downloading' || phase === 'installing';
  const required = release?.policy === 'required';
  const error = failure || preferencesError || state?.error;
  const act = async (fn: () => Promise<void>) => {
    setFailure('');
    try { await fn(); }
    catch (e) { setFailure(e instanceof Error ? e.message.replace(/^.*?Error: /, '') : '操作失败，请重试'); }
  };
  const configure = (value: Partial<UpdatePreferences>) =>
    prefs && act(() => api.configure({ ...prefs, ...value }));

  return <>
    <button type="button" className="app-no-drag cb-brand cb-about" onClick={show}
      title={release ? '可更新至 v' + release.version : '关于 ConnBase · 检查更新'}
      aria-label="关于 ConnBase 与检查更新">
      <ConnBaseLogo />ConnBase
      {release && <span aria-hidden="true"><ArrowUpCircle size={14} /></span>}
    </button>
    {createPortal(<Dialog open={open || required} onClose={() => { if (!required) setOpen(false); }}
      title="关于 ConnBase" width={490} description={'当前版本 v' + version +
        (target ? '  ·  ' + target.variant + ' / ' + target.arch : '')}>
      <DialogBody>
        <div className="cbui-stack cb-updates">
          {!state && !failure && <span role="status">正在读取版本信息…</span>}
          {state && !target && <Alert tone="warning">此平台暂未提供客户端更新。</Alert>}
          {error && <Alert tone="danger">{error}</Alert>}
          {state && prefs && target && !preferencesError && <>
            <div className="cb-update-channel">
              <Field label="更新渠道">
                <Select disabled={running || required} value={prefs.channel}
                  onChange={e => configure({ channel: e.target.value as UpdateChannel })}>
                  <option value="stable">正式版</option><option value="beta">测试版和正式版</option>
                </Select>
              </Field>
              <span>来源 · {state.source}</span>
            </div>
            <label><input type="checkbox" checked={prefs.checkAtStartup} disabled={running || required}
              onChange={e => configure({ checkAtStartup: e.target.checked })} />启动时自动检查更新</label>
            <label><input type="checkbox" checked={prefs.autoDownload} disabled={running}
              onChange={e => configure({ autoDownload: e.target.checked })} />自动下载更新包，安装前由我确认</label>
            {state.reporting && <label><input type="checkbox" checked={prefs.report} disabled={running}
              onChange={e => configure({ report: e.target.checked })} />发送匿名更新统计（版本、平台、渠道和更新结果）</label>}
            {phase === 'current' && !error && <Alert tone="success">当前渠道没有更高版本。</Alert>}
            {phase === 'checking' && <span role="status">正在检查可用版本…</span>}
            {release && <section className="cbui-stack">
              <strong>{labels[release.policy]} · v{release.version} · {mb(release.size)}</strong>
              <div className="cb-update-notes" tabIndex={0}>{release.notes}</div>
              {required && <Alert tone="warning">当前版本需要更新才能继续使用。请完成安装或退出客户端。</Alert>}
              {phase === 'downloading' && <div className="cbui-stack" role="status">
                <progress aria-label="下载进度" max={release.size} value={state.received} />
                {mb(state.received)} / {mb(release.size)}
              </div>}
              {phase === 'ready' && <Alert tone="success">{state.installable ? '已校验更新包。请保存工作并处理未提交的事务。'
                : target.variant === 'portable' ? '校验通过。退出客户端后，用新文件替换原便携版。'
                : '校验通过。请打开文件夹，退出客户端后手动安装。'}</Alert>}
            </section>}
          </>}
          {!required && <DiagnosticSettings />}
        </div>
      </DialogBody>
      <DialogFooter>
        {required && <Button variant="ghost" disabled={phase === 'installing'} onClick={() => getApi().window.close()}>退出</Button>}
        {phase === 'checking' || phase === 'downloading'
          ? <Button onClick={() => act(api.cancel)}>取消{phase === 'checking' ? '检查' : '下载'}</Button>
          : state && target && !preferencesError &&
            <Button variant={release ? 'secondary' : 'primary'} disabled={running} onClick={() => act(api.check)}>
              <RefreshCw size={15}/>检查更新
            </Button>}
        {phase === 'available' && <Button variant="primary" onClick={() => act(api.download)}><Download size={15}/>下载更新</Button>}
        {(phase === 'ready' || phase === 'installing') &&
          <Button variant="primary" busy={running} onClick={() => act(api.install)}>
            {state?.installable ? '退出并安装' : <><FolderOpen size={15}/>打开文件夹</>}
          </Button>}
      </DialogFooter>
    </Dialog>, document.body)}
  </>;
}
