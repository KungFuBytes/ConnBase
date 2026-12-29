import { Button } from '../../design-system';
import { useEffect, useRef, useState } from 'react';
import { AppWindow, FolderOpen, PanelTop, RefreshCw, ShieldCheck, Unlink } from 'lucide-react';
import {panelServices,type LocalTool} from '../../../shared/types/localTools';
import type { ExtensionAccess } from '../../../shared/types/pluginScript';
import { formatError } from '../../../shared/utils/formatters';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import {actionGrants,toolActions} from '../../../shared/utils/pluginActions';
import { invocationChannels } from './PluginInfo';
import { grantLabel, PluginAccessDialog } from './PluginAccessDialog';
import './capabilities.css';

export const pluginError = (error: unknown) => formatError(error)
  .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');

// The library and a running tool can stay mounted together. Both read grants from the host.
const accessChanges = new EventTarget();

export function useExtensionActions(tool: LocalTool, disabled: boolean) {
  const ext = tool.extension;
  const stdio = ext?.runtime.type === 'stdio';
  const pipeline = ext?.runtime.type === 'pipeline';
  const structured=toolActions(ext).length>0;
  const channels = [...(structured?actionGrants(ext):invocationChannels(tool)),...panelServices(ext)];
  const requested = stdio || channels.length > 0;
  const [open, setOpen] = useState(false);
  const [access, setAccess] = useState<ExtensionAccess>();
  const granted = channels.filter(channel => access?.[channel]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const lock = useRef(false);
  const id = tool.id;

  useEffect(() => {
    setAccess(undefined);
    setOpen(false);
    setError('');
    if (!requested) return;
    async function refresh() {
      if (lock.current) return;
      const rev = ++seq.current;
      try {
        const latest = await getApi().plugins.getAccess(id);
        if (rev === seq.current) {setAccess(latest);setError('');}
      } catch (err) {
        if (rev === seq.current) {setAccess(undefined);setError(pluginError(err));}
      }
    }
    void refresh();
    accessChanges.addEventListener(id, refresh);
    window.addEventListener('focus', refresh);
    // Updating a member resets the pipeline's grants even if the pipeline package is unchanged.
    const unsubscribe = pipeline ? useAppStore.subscribe((state, previous) => {
      if (state.localTools !== previous.localTools) void refresh();
    }) : undefined;
    return () => {
      seq.current++;
      unsubscribe?.();
      accessChanges.removeEventListener(id, refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [id, requested, pipeline, tool.scriptHash, tool.enabled]);

  async function perform(action?: () => Promise<void>, revoking = false) {
    if (lock.current || (action && disabled && !revoking)) return;
    lock.current = true;
    const rev = ++seq.current;
    setBusy(true); setError('');
    try {
      await action?.();
    } catch (err) {
      if (seq.current === rev) setError(pluginError(err));
    } finally {
      if (requested && seq.current === rev) {
        try {
          const latest = await getApi().plugins.getAccess(id);
          if (seq.current === rev) setAccess(latest);
        } catch (err) {
          if (seq.current === rev) {setAccess(undefined);setError(pluginError(err));}
        }
      }
      if (action && rev === seq.current) accessChanges.dispatchEvent(new Event(id));
      lock.current = false;
      setBusy(false);
      if (rev !== seq.current) accessChanges.dispatchEvent(new Event(id));
    }
  }

  const controls = (requested || ext?.ui) && <div className="px-actions">
    <div className="cb-row">
      {ext?.ui && <>
        <Button disabled={busy || disabled}
          onClick={()=>useAppStore.getState().openPanelTab(id)}><PanelTop/>在工作台打开面板</Button>
        <Button disabled={busy || disabled}
          onClick={() => void perform(() => getApi().plugins.openPanel(id))}><AppWindow/>在独立窗口打开</Button>
      </>}
      {channels.length > 0 && access && <>
        <Button aria-haspopup="dialog" disabled={busy || (disabled && !granted.length)}
          onClick={() => { setOpen(true); void perform(); }}>
          <ShieldCheck/>调用权限</Button>
        <span className="px-channel-summary" data-granted={!!granted.length}>
          {structured ? '已授权 '+granted.length+' / '+channels.length+' 项' :
            granted.length ? '已授权 ' + granted.map(grantLabel).join('、') : channels.map(grantLabel).join(' · ') + ' 未授权'}
        </span>
      </>}
      {stdio && access && <>
        <Button disabled={busy || disabled}
          onClick={() => void perform(() => getApi().plugins.bindProgram(id))}>
          <FolderOpen/>{access.program ? '更换程序' : '绑定程序'}</Button>
        {access.program && <><Button disabled={busy || disabled}
          onClick={() => void perform(() => getApi().plugins.unbindProgram(id))}><Unlink/>解除绑定</Button>
          <span>已绑定 <code>{access.program}</code></span></>}
      </>}
      {requested && !open && !access && (error
        ? <button className="ct-link" disabled={busy} onClick={() => void perform()}><RefreshCw size={14}/>重试</button>
        : <span role="status">读取授权状态…</span>)}
    </div>
    {!open && error && <p role="alert" className="ct-error">{error}</p>}
    {open && <PluginAccessDialog {...{tool,channels,access,busy,disabled,error}}
      onChange={(channel, enabled) => perform(() => getApi().plugins.setAccess(id, channel, enabled), !enabled)}
      onRetry={() => void perform()} onClose={() => setOpen(false)}/>}
  </div>;
  return { controls, busy, ready: !busy && (!stdio || !!access?.program) };
}
