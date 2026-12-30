import { useRef, useState } from 'react';
import { driverLabel } from '../../../shared/plugins/labels';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input } from '../../design-system';
import { addressPreview, checkInput, parseSqlAddress, safeInputError, type SqlAddress, type SqlDriver } from './sqlAddress';

type Props = {
  driver: SqlDriver;
  onApply: (address: SqlAddress, password: string) => void;
  onClose: () => void;
};

export function SqlAddressDialog({ driver, onApply, onClose }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<{ address: SqlAddress; hasPassword: boolean }>();
  const [includePassword, setIncludePassword] = useState(false);
  const [error, setError] = useState('');
  const read = (value: string) => {
    const parsed = parseSqlAddress(value);
    checkInput(parsed.address.type === driver, '连接类型不符，请先切换到 ' + driverLabel(parsed.address.type) + ' 连接器。');
    return parsed;
  };
  const inspect = (value: string) => {
    setIncludePassword(false);
    setPreview(undefined);
    setError('');
    if (!value) return;
    try {
      const { address, password } = read(value);
      setPreview({ address, hasPassword: !!password });
    } catch (err) { setError(safeInputError(err)); }
  };
  const apply = () => {
    const raw = input.current?.value;
    if (!raw || !preview) return;
    try {
      const { address, password } = read(raw);
      onApply(address, includePassword && password ? password : '');
    } catch (err) { setError(safeInputError(err)); }
  };
  const name = driverLabel(driver);
  return (
    <Dialog open title={`粘贴 ${name} 连接串`} initialFocusRef={input} onClose={onClose}>
      <DialogBody>
        <div className="cbui-stack">
          <Field label="URI / JDBC *" hint="仅支持单个主机。特殊字符请用百分号编码。" error={error}>
            <Input type="password" ref={input} autoComplete="off" mono
              placeholder={driver + ':// 或 jdbc:' + driver + '://'}
              onPaste={e => {
                // Password inputs silently remove line breaks. Reject multi-line pastes before that happens.
                if (/[\r\n]/.test(e.clipboardData.getData('text'))) {
                  e.preventDefault();
                  inspect('\n');
                }
              }}
              onChange={e => inspect(e.target.value)} />
          </Field>
          {preview && <>
            <Alert tone={preview.address.ssl?.rejectUnauthorized ? 'info' : 'warning'}>
              {addressPreview(preview.address)} · {preview.address.username ? '用户名已识别' : '请补填用户名'}
            </Alert>
            {preview.hasPassword && <label className="cbui-row">
              <input type="checkbox" className="cb-connection-check" checked={includePassword}
                onChange={e => setIncludePassword(e.target.checked)} />
              将识别到的密码单独填入密码框
            </label>}
            <p className="text-[var(--cb-secondary)]">
              将替换目标、登录信息、超时和 TLS 设置，清除原 SSH 隧道配置。原始连接串不会保存。
            </p>
          </>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>取消</Button>
        <Button variant="primary" disabled={!preview} onClick={apply}>填入表单</Button>
      </DialogFooter>
    </Dialog>
  );
}
