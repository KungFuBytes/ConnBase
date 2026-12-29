import { useState } from 'react';
import { Eye, EyeOff, FolderOpen, Trash2, Undo2 } from 'lucide-react';
import type { ConnectionConfig, ConnectionSecret } from '../../../shared/types/connection';
import { blockedSecrets, retainedKeyFiles } from '../../../shared/utils/connectionSecrets';
import { isDriverSecret } from '../../../shared/utils/driverFields';
import { Button, Input } from '../../design-system';

export const secretNames: Record<ConnectionSecret, string> = {
  password: '密码',
  uri: 'MongoDB URI',
  apiKey: 'API Key',
  sshPrivateKey: 'SSH 私钥',
  sshPassphrase: 'SSH 私钥口令',
  'ssh.password': '跳板机密码',
  'ssh.privateKey': '跳板机私钥',
  'ssh.passphrase': '跳板机私钥口令',
};

export function credentialValue(form: ConnectionConfig, field: ConnectionSecret) {
  if(isDriverSecret(field))return form.driverSecrets?.[field.slice(7)];
  switch (field) {
    case 'sshPrivateKey': return form.sshPrivateKeyPath;
    case 'ssh.privateKey': return form.ssh.privateKeyPath;
    case 'ssh.password': return form.ssh.password;
    case 'ssh.passphrase': return form.ssh.passphrase;
    default: return form[field];
  }
}

/** Private key material never enters a form. The editor can only select a replacement file. */
export function replaceCredential(form: ConnectionConfig, field: ConnectionSecret, value: string): ConnectionConfig {
  const next = { ...form, savedSecrets: form.savedSecrets?.filter(name => name !== field) };
  if(isDriverSecret(field)) {
    const secrets={...form.driverSecrets};
    if(value)secrets[field.slice(7)]=value;
    else delete secrets[field.slice(7)];
    return {...next,driverSecrets:Object.keys(secrets).length?secrets:undefined};
  }
  switch (field) {
    case 'sshPrivateKey': return { ...next, sshPrivateKey: '', sshPrivateKeyPath: value };
    case 'ssh.privateKey': return { ...next, ssh: { ...next.ssh, privateKey: '', privateKeyPath: value } };
    case 'ssh.password': return { ...next, ssh: { ...next.ssh, password: value } };
    case 'ssh.passphrase': return { ...next, ssh: { ...next.ssh, passphrase: value } };
    default: return { ...next, [field]: value };
  }
}

/** Keep changes reversible in the dialog, but omit inactive authentication methods on the wire. */
export function credentialPlan(form: ConnectionConfig, original: ConnectionConfig | null, uriMode: boolean, kind?: string) {
  const omit: ConnectionSecret[] = [];
  if (kind === 'mongodb') omit.push(uriMode ? 'password' : 'uri');
  if (kind === 'ssh') {
    if (form.sshAuthMethod === 'privateKey') omit.push('password');
    else omit.push('sshPrivateKey', 'sshPassphrase');
  }
  if (!form.ssh.enabled || form.ssh.authMethod !== 'password') omit.push('ssh.password');
  if (!form.ssh.enabled || form.ssh.authMethod !== 'privateKey') omit.push('ssh.privateKey', 'ssh.passphrase');
  const draft = omit.reduce((next, field) => replaceCredential(next, field, ''), form);
  const retained = (field: ConnectionSecret) => !!draft.savedSecrets?.includes(field);
  const blocked = original ? blockedSecrets(original, draft).filter(retained) : [];
  const files = original ? retainedKeyFiles(original, draft) : [];
  const removed = original?.savedSecrets?.filter(field => !retained(field) && !credentialValue(draft, field)) ?? [];
  const discard = () => {
    const next = { ...form, ssh: { ...form.ssh }, ssl: { ...form.ssl } };
    next.savedSecrets = next.savedSecrets?.filter(field => !blocked.includes(field));
    if (files.includes('sshPrivateKeyPath')) next.sshPrivateKeyPath = '';
    if (files.includes('ssh.privateKeyPath')) next.ssh.privateKeyPath = '';
    if (files.includes('ssl.certPath')) next.ssl.certPath = '';
    if (files.includes('ssl.keyPath')) next.ssl.keyPath = '';
    return next;
  };
  return { draft, retained, blocked, removed, discard, files };
}

interface CredentialProps {
  field: ConnectionSecret;
  label?: string;
  value?: string;
  original: boolean;
  kept: boolean;
  blocked: boolean;
  onChange: (value: string) => void;
  onRestore: () => void;
  placeholder?: string;
  chooseFile?: () => Promise<void>;
}

function FileCredential({value,original,kept,blocked,onChange,onRestore,label,chooseFile}:CredentialProps) {
  const [busy,setBusy]=useState(false);
  const choose=async()=>{
    setBusy(true);
    try {await chooseFile!();}
    finally {setBusy(false);}
  };
  const clear=!!value || kept;
  return <div className="flex flex-wrap items-center gap-2">
    <Input readOnly value={value?.split(/[\\/]/).pop()??''} className="min-w-0 flex-1"
      placeholder={blocked?'请重新选择':kept?'已保存，选择可替换':original?'保存后清除':'尚未选择'}/>
    <Button busy={busy} aria-label={'选择'+label+'文件'} onClick={choose}>
      <FolderOpen size={14} aria-hidden="true"/>选择文件
    </Button>
    {(clear || original) && <Button disabled={busy} variant="ghost"
      aria-label={(clear?'清除':'恢复')+label+'文件'} onClick={()=>clear?onChange(''):onRestore()}>
      {clear?'清除':'恢复'}
    </Button>}
  </div>;
}

export function CredentialInput({
  field, value, original, kept, blocked, onChange, onRestore, placeholder, label=secretNames[field], chooseFile,
}: CredentialProps) {
  const [visible, setVisible] = useState(false);
  if(chooseFile)return <FileCredential {...{field,value,original,kept,blocked,onChange,onRestore,label,chooseFile}}/>;
  const file = field === 'sshPrivateKey' || field === 'ssh.privateKey';
  const action = (kept ? '清除已保存的' : '恢复已保存的') + label;
  const hint = blocked ? '请重新填写或清除' : kept ? '已保存，输入可替换' : original ? '保存后清除' : placeholder;
  const reveal = !!value && !file;
  const button = reveal || (original && !value);
  return (
    <div className="relative min-w-0 flex-1" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setVisible(false);
    }}>
      <Input type={file || (visible && reveal) ? 'text' : 'password'}
        value={value ?? ''} autoComplete={file ? 'off' : 'new-password'}
        mono={file || field === 'uri' || field === 'apiKey'}
        aria-invalid={blocked || undefined}
        onChange={event => {
          if (!event.target.value) setVisible(false);
          onChange(event.target.value);
        }}
        placeholder={hint} className={button ? 'cb-connection-password' : undefined} />
      {reveal ? (
        <button type="button" className="cb-connection-eye" onClick={() => setVisible(v => !v)}
          aria-label={(visible ? '隐藏' : '显示') + label}>
          {visible ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
      ) : button && (
        <button type="button" className="cb-connection-eye"
          aria-label={action} title={action} onClick={() => kept ? onChange('') : onRestore()}>
          {kept ? <Trash2 size={14} /> : <Undo2 size={14} />}
        </button>
      )}
    </div>
  );
}
