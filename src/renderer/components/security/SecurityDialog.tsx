import { LockKeyhole, Shield, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { LOCK_MINUTES, type SecurityStatus } from '../../../shared/types/security';
import { formatError } from '../../../shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input, Select } from '../../design-system';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { useSecurityStatus } from './SecurityGate';

type Props = { onClose: () => void };
type Action = 'save' | 'clear' | 'lock';
type Issue = { field: 'current' | 'next' | 'repeat' | 'general'; message: string };

function SecuritySettings({ status, onClose }: Props & { status: SecurityStatus }) {
  const [enabled, setEnabled] = useState(status.enabled);
  const [changePassword, setChangePassword] = useState(false);
  const [idle, setIdle] = useState(status.idleMinutes);
  const [confirmProd, setConfirmProd] = useState(status.confirmProduction);
  const [clearing, setClearing] = useState(false);
  const [issue, setIssue] = useState<Issue>();
  const [busy, setBusy] = useState<Action>();
  const current = useRef<HTMLInputElement>(null);
  const next = useRef<HTMLInputElement>(null);
  const repeat = useRef<HTMLInputElement>(null);
  const form = useId();
  const needsNew = enabled && (!status.enabled || changePassword);
  const resetIssue = () => setIssue(undefined);
  const errorFor = (field: Issue['field']) => issue?.field === field ? issue.message : undefined;

  // A failed verification must unlock the fieldset before restoring focus.
  useEffect(() => {
    if (!issue || issue.field === 'general') return;
    const input = { current, next, repeat }[issue.field].current;
    input?.focus();
    input?.select();
  }, [issue]);

  function close() {
    if (busy) return;
    if (!clearing) return onClose();
    setClearing(false);
    resetIssue();
  }

  async function run(action: Action) {
    if (busy) return;
    const existing = current.current?.value ?? '';
    const replacement = next.current?.value ?? '';
    if (action !== 'lock' && status.enabled && !existing) {
      setIssue({ field: 'current', message: '请输入当前主密码。' });
      return;
    }
    if (action === 'save' && needsNew) {
      const count = Array.from(replacement).length;
      if (!replacement.trim() || count < 10 || count > 128) {
        setIssue({ field: 'next', message: '主密码需为 10–128 个字符，不能全是空白。' });
        return;
      }
      if (replacement !== repeat.current?.value) {
        setIssue({ field: 'repeat', message: '两次输入的主密码不一致。' });
        return;
      }
    }

    resetIssue();
    setBusy(action);
    try {
      const security = getApi().security;
      // Lock and clear both reload the window. Do not reactivate the old form.
      if (action === 'lock') return await security.lock();
      if (action === 'clear') return await security.clearCredentials(existing);
      const password = needsNew ? replacement : status.enabled && !enabled ? '' : null;
      await security.configure(existing, password, idle, confirmProd);
      onClose();
      useAppStore.getState().pushToast({ level: 'success', title: '安全设置已保存' });
    } catch (cause) {
      const message = formatError(cause) || '操作未完成，请重试。';
      const verify = status.enabled && action !== 'lock' && /主密码/.test(message);
      setIssue({ field: verify ? 'current' : 'general', message });
      setBusy(undefined);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(clearing ? 'clear' : 'save');
  }

  return (
    <Dialog open title={clearing ? '清除连接凭据' : '安全与隐私'} width={490}
      icon={clearing ? <Trash2 size={18} /> : <Shield size={18} />} onClose={close}>
      <DialogBody>
        <form id={form} autoComplete="off" onSubmit={submit} onChange={resetIssue} noValidate>
          <fieldset disabled={!!busy} className="cbui-stack cb-security-settings">
            {clearing ? (
              <Alert tone="warning">
                将清除所有连接保存的密码、私钥、口令、URI、API Key，以及 SSH 私钥和 TLS 客户端证书、私钥的路径。同时关闭定时上传，移除其本机凭据、片段服务令牌及本机保存的 S3 配置与密钥。保留连接、磁盘文件和模型设置。
                工作台将重新加载，未保存内容会丢失。此操作无法撤销。
              </Alert>
            ) : <>
              <div className="cb-security-row">
                <span>凭据保护</span><span className="cb-security-backend">{status.backend}</span>
              </div>
              <label className="cb-security-check">
                <input type="checkbox" checked={confirmProd} onChange={e => setConfirmProd(e.target.checked)} />
                生产环境二次确认
              </label>
              {!confirmProd && <Alert tone="warning">连接或测试生产库时将不再确认。</Alert>}
              <div className="cb-security-row cb-security-divider">
                <label className="cb-security-check">
                  <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
                  应用锁
                </label>
                {status.enabled && <Button size="sm" busy={busy === 'lock'} onClick={() => void run('lock')}>
                  <LockKeyhole size={14} />立即锁定
                </Button>}
              </div>
              {enabled && (
                <Field label="自动锁定" className="cb-security-time">
                  <Select value={idle} onChange={e => setIdle(Number(e.target.value))}>
                    {LOCK_MINUTES.map(n => <option key={n} value={n}>{n ? '空闲 ' + n + ' 分钟' : '关闭'}</option>)}
                  </Select>
                </Field>
              )}
              {(enabled || status.enabled) && <p className="cb-security-note">
                锁定将断开连接、停止 MCP / CLI 并重新加载工作台，未保存内容会丢失。
              </p>}
              {status.enabled && !enabled && <Alert tone="warning">关闭后，打开工作台无需输入主密码。</Alert>}
            </>}

            {status.enabled && (
              <Field key={clearing ? 'clear' : 'settings'} label="当前主密码 *" error={errorFor('current')}>
                <Input type="password" ref={current} required autoComplete="off" />
              </Field>
            )}
            {!clearing && status.enabled && enabled && (
              <label className="cb-security-check">
                <input type="checkbox" checked={changePassword} onChange={e => setChangePassword(e.target.checked)} />
                修改主密码
              </label>
            )}
            {!clearing && needsNew && <>
              <Field label="新主密码 *" error={errorFor('next')} hint="10–128 个字符，不能全是空白。">
                <Input type="password" ref={next} required autoComplete="new-password" />
              </Field>
              <Field label="确认主密码 *" error={errorFor('repeat')}>
                <Input type="password" ref={repeat} required autoComplete="new-password" />
              </Field>
              <Alert tone="warning">请妥善保管主密码，遗忘后无法恢复工作台数据。</Alert>
            </>}
            {issue?.field === 'general' && <Alert tone="danger">{issue.message}</Alert>}
          </fieldset>
        </form>
      </DialogBody>
      <DialogFooter>
        {!clearing && <Button variant="ghost" className="cb-security-clear" disabled={!!busy}
          onClick={() => { resetIssue(); setClearing(true); }}>
          <Trash2 size={14} />清除连接凭据
        </Button>}
        <Button variant="ghost" onClick={close} disabled={!!busy}>取消</Button>
        <Button form={form} type="submit" variant={clearing ? 'danger' : 'primary'}
          disabled={!!busy} busy={busy === 'save' || busy === 'clear'}>
          {clearing ? '确认清除' : '保存'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function SecurityDialog({ onClose }: Props) {
  const { status, error, retry } = useSecurityStatus();
  if (status?.locked === false) return <SecuritySettings status={status} onClose={onClose} />;
  return (
    <Dialog open title="安全与隐私" width={490} onClose={onClose}>
      <DialogBody>
        {error ? <Alert tone="danger">{error}</Alert> :
          <span role="status">{status?.locked ? '工作台已锁定' : '正在读取安全设置…'}</span>}
      </DialogBody>
      {error && <DialogFooter><Button onClick={retry}>重试</Button></DialogFooter>}
    </Dialog>
  );
}
