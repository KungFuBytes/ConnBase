import { LockKeyhole } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type PropsWithChildren } from 'react';
import type { SecurityStatus } from '../../../shared/types/security';
import { formatError } from '../../../shared/utils/formatters';
import { Alert, Button, Field, Input } from '../../design-system';
import { getApi, isElectronAvailable } from '../../services/api';
import { ConnBaseLogo } from '../common/DbIcon';
import { WindowControls } from '../layout/TitleBar';
import './security.css';

export function useSecurityStatus() {
  const [status, setStatus] = useState<SecurityStatus>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!isElectronAvailable()) return;
    let active = true;
    async function read() {
      try {
        const value = await getApi().security.status();
        if (typeof value?.locked !== 'boolean') throw new Error();
        if (active) setStatus(value);
      } catch {
        if (active) setError('无法确认本机安全状态，请重试或重新启动 ConnBase。');
      }
    }
    void read();
    return () => { active = false; };
  }, [attempt]);

  return { status, error, retry: () => { setError(''); setAttempt(value => value + 1); } };
}

function UnlockForm() {
  const password = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function unlock(event: FormEvent) {
    event.preventDefault();
    const input = password.current;
    if (busy || !input) return;
    if (!input.value) {
      setError('请输入主密码。');
      input.focus();
      return;
    }
    setBusy(true);
    try {
      const result = await getApi().security.unlock(input.value);
      if (result.locked !== false) throw new Error('尚未解锁，请检查主密码。');
      input.value = '';
      // Only the fresh page loaded by the host may mount the workspace.
    } catch (cause) {
      setBusy(false);
      setError(formatError(cause) || '无法解锁，请重试。');
      input.focus();
      input.select();
    }
  }

  return (
    <form className="cbui-stack" autoComplete="off" onSubmit={unlock} noValidate>
      <div className="cbui-row cb-security-heading">
        <LockKeyhole aria-hidden="true" size={22} />
        <h1 className="cbui-title">工作台已锁定</h1>
      </div>
      <Field label="主密码 *" error={error}>
        <Input type="password" autoFocus autoComplete="off" ref={password} required
          readOnly={busy} onChange={() => setError('')} />
      </Field>
      <Button type="submit" variant="primary" busy={busy}>{busy ? '正在解锁' : '解锁'}</Button>
    </form>
  );
}

export function SecurityGate({ children }: PropsWithChildren) {
  const { status, error, retry } = useSecurityStatus();
  if (!isElectronAvailable() || status?.locked === false) return children;

  return (
    <div className="cb-security-gate" data-cb-theme={window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'}>
      <header className="app-drag cb-header">
        <div className="cb-brand"><ConnBaseLogo />ConnBase</div>
        <div className="cb-drag-space" />
        <div className="app-no-drag cb-header-actions"><WindowControls /></div>
      </header>
      <main>
        <div className="cbui-stack cb-security-content">
          {error ? <>
            <Alert tone="danger">{error}</Alert>
            <Button onClick={retry}>重试</Button>
          </> : status ? <UnlockForm /> : <span role="status">正在检查安全状态…</span>}
        </div>
      </main>
    </div>
  );
}
