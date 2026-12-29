import {SshForwardFields} from './SshForwardFields';
import {forwardIssue} from '../../../shared/utils/sshForward';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input, Select, Textarea } from '../../design-system';
import { validProductionList } from '../../../shared/utils/production';
import './connection.css';
import { ConnectionFeedback } from './ConnectionFeedback';
import { NetworkRouteFields,useNetworkProfiles } from './NetworkRouteFields';
import {sameRoute} from '../../../shared/types/network';
import { SqlAddressDialog } from './SqlAddressDialog';
import { ConnectionImportDialog } from './ConnectionImportDialog';
import { ConnectionLabels, labelError, selectedTags, type LabelDraft } from './ConnectionLabels';
import { CredentialInput, credentialPlan, credentialValue, replaceCredential, secretNames } from './ConnectionCredentials';
import {applySuggestions,ConnectionAppearance,connectionAppearanceIssue,EditSummary} from './ConnectionSuggestions';
import { DriverFields } from './DriverFields';
import { useDriverActions } from './DriverActions';
import { credentialField, driverDefaults, driverForm, driverSecret, isDriverSecret } from '../../../shared/utils/driverFields';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  FolderOpen,
  KeyRound,
  Shield,
} from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import {
  ENV_META,
  type ConnectionConfig,
  type ConnectionSecret,
  type DriverField,
  type ConnectionTestResult,
  type ConnectionStep,
  type DbType,
  type EnvTag,
} from '../../../shared/types/connection';
import { getApi, isElectronAvailable } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { DbIcon } from '../common/DbIcon';

import { connectorFields, connectorFor, enabledConnectors, matchingConnectors, type ConnectorPlugin } from '../../../shared/plugins/catalog';

const ENV_TAGS: EnvTag[] = ['local', 'dev', 'staging', 'prod'];

export function buildDefaultConfig(type: DbType = '', plugin?: ConnectorPlugin): ConnectionConfig {
  const now = new Date().toISOString();
  return {
    id: '',
    name: '',
    type,
    env: 'local',
    host: '127.0.0.1',
    port: plugin?.defaultPort ?? 0,
    username: plugin?.profile.defaults?.username ?? '',
    driverOptions:driverDefaults(plugin?.profile.fields),
    password: '',
    database: plugin?.profile.defaults?.database ?? '',
    filePath: '',
    uri: '',
    apiKey: '',
    authSource: plugin?.profile.kind === 'mongodb' ? 'admin' : undefined,
    redisDb: 0,
    keySeparator: ':',
    sshAuthMethod: 'password',
    sshPrivateKeyPath: '',
    sshPrivateKey: '',
    sshPassphrase: '',
    sftpHomePath: '~',
    ssh: {
      enabled: false,
      host: '',
      port: 22,
      username: 'root',
      authMethod: 'password',
      password: '',
      privateKeyPath: '',
      privateKey: '',
      passphrase: '',
    },
    ssl: {
      enabled: false,
      rejectUnauthorized: true,
      caPath: '',
      certPath: '',
      keyPath: '',
    },
    readOnly: false,
    connectionTimeoutMs: 15000,
    createdAt: now,
    updatedAt: now,
  };
}

export const ConnectionModal: React.FC = () => {
  const open = useAppStore((s) => s.connectionModalOpen);
  const importing = useAppStore(s => s.connectionImportOpen);
  if (importing) return <ConnectionImportDialog />;
  return open ? <ConnectionForm /> : null;
};

// Reset every draft and focus target when the dialog closes, including SSH secrets.
function ConnectionForm() {
  const plugins = useAppStore(s => s.plugins);
  const requested = useAppStore(s => s.requestedConnector);
  const task = useAppStore(s => s.connectionTool);
  const tool = task && plugins.find(p => p.id === task.id && p.version === task.version && p.kind === 'tool');
  const editing = useAppStore((s) => s.editingConnection);
  const suggestion=useAppStore(s=>s.panelDraft);
  const close = useAppStore((s) => s.closeConnectionModal);
  const groups = useAppStore((s) => s.groups);
  const connections = useAppStore(s => s.connections);
  const tagNames = useAppStore(s => s.tagNames);
  const [labels, setLabels] = useState<LabelDraft>({ group: '', tags: [], pending: '' });
  const saveConnection = useAppStore((s) => s.saveConnection);
  const connect = useAppStore((s) => s.connect);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<'general' | 'route' | 'ssh' | 'ssl'>('general');
  const [form, setForm] = useState<ConnectionConfig>(() => buildDefaultConfig());
  const [useMongoUri, setUseMongoUri] = useState(false);
  const [pasteAddress, setPasteAddress] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);

  const initialFocus = useRef<HTMLInputElement>(null);
  const [notice, setNotice] = useState<{ tone: 'danger' | 'success'; text: string } | null>(null);
  const pending=useRef<string | undefined>(undefined);
  const [step,setStep]=useState<ConnectionStep>('plugin');
  const cancelTest=()=>{
    const request=pending.current;
    pending.current=undefined;
    if(request) void getApi().connections.cancelTest(request).catch(()=>{});
    setTesting(false);
  };
  useLayoutEffect(()=>{
    cancelTest();
    setNotice(null);
    setTestResult(null);
  },[form,useMongoUri]);

  useEffect(() => { setNotice(null); }, [labels]);
  useEffect(()=>{
    if(!isElectronAvailable())return;
    const unbind=getApi().connections.onTestProgress((id,stage)=>{
      if(pending.current===id)setStep(stage);
    });
    return ()=>{unbind();cancelTest();};
  },[]);

  useLayoutEffect(() => {
    setTab('general');
    setTestResult(null);
    setLabels({
      group: useAppStore.getState().groups.find(g => g.id === editing?.groupId)?.name ?? '',
      tags: editing?.tags ?? [],
      pending: '',
    });
    if (editing) {
      setForm({
        ...buildDefaultConfig(editing.type),
        ...(suggestion?applySuggestions(editing,suggestion):editing),
        ssh: { ...buildDefaultConfig(editing.type).ssh, ...editing.ssh },
        ssl: { ...buildDefaultConfig(editing.type).ssl, ...editing.ssl },
      });
      setUseMongoUri(!!editing.savedSecrets?.includes('uri'));
    } else {
      const plugin = enabledConnectors(useAppStore.getState().plugins).find(p => p.id === requested);
      if (!plugin) { close(); return; }
      setForm({ ...buildDefaultConfig(plugin.driver, plugin), ...connectorFields(plugin) });
      setUseMongoUri(false);
    }
  }, [editing, requested, close, suggestion]);

  const active = connectorFor(plugins,form);
  const label = active?.name ?? form.type;
  const kind = active?.profile.kind;
  const file = active?.profile.transport === 'file';
  const choices = task ? tool?.kind === 'tool' ? matchingConnectors(plugins,tool,task.binding?.role) : []
    : enabledConnectors(plugins).filter(p => !editing || p.driver === editing.type);
  const supported = !!active && choices.includes(active);
  const canSwitch = choices.length > 1 || (!supported && choices.length > 0);
  const action = editing?.id ? '编辑' : '新建';
  const sqlDriver = !editing && supported && (form.type === 'mysql' || form.type === 'postgresql') ? form.type : undefined;
  const handleSelectType = (plugin: ConnectorPlugin) => {
    if (active?.id === plugin.id) return;
    setForm(prev => editing && prev.type === plugin.driver ? {
      ...prev, ...connectorFields(plugin),
      driverOptions:driverDefaults(plugin.profile.fields),driverSecrets:undefined,
      savedSecrets:prev.savedSecrets?.filter(name=>!isDriverSecret(name)),
      password: '', uri: '', apiKey: '', sshPassphrase: '', sshPrivateKey: '',
      ssh: { ...prev.ssh, password: '', privateKey: '', passphrase: '' },
    } : ({
      ...buildDefaultConfig(plugin.driver, plugin), ...connectorFields(plugin),
      name:prev.name, env:prev.env, id:prev.id, createdAt:prev.createdAt, readOnly:prev.readOnly,
    }));
    setTab('general');
    if (!editing || form.type !== plugin.driver) setUseMongoUri(false);
    setTestResult(null);
  };

  const pickLocalFile = async (
    title: string,
    filters: Array<{ name: string; extensions: string[] }>,
    onPicked: (path: string) => void
  ) => {
    if (!isElectronAvailable()) return;
    const picked = await getApi().window.pickFile({ title, filters, mode: 'open' });
    if (picked) onPicked(picked);
  };

  const fields=active?.profile.fields??[];
  const plan=driverForm(fields,form);
  const fieldName=(key:ConnectionSecret)=>isDriverSecret(key)?
    fields.find(f=>f.key===key.slice(7))?.label??key.slice(7):secretNames[key];
  const unrecognized=Object.keys(form.driverOptions??{}).some(k=>!fields.some(f=>f.key===k && !credentialField(f))) ||
    [...Object.keys(form.driverSecrets??{}),...(form.savedSecrets??[]).filter(isDriverSecret).map(k=>k.slice(7))]
      .some(k=>!fields.some(f=>f.key===k && credentialField(f)));
  const issue=connectionAppearanceIssue(form)??(unrecognized?'已有参数与当前连接器不匹配。请恢复匹配的连接器，或另建连接。':plan.problem);
  const { draft, retained, blocked, removed, files, discard } = credentialPlan({
    ...form,driverOptions:plan.values.driverOptions,driverSecrets:plan.values.driverSecrets,
    savedSecrets:plan.values.savedSecrets,
  }, editing, useMongoUri, kind);
  const unsafe = blocked.length > 0 || files.length > 0;
  const invalidProtection = form.productionDatabases!==undefined && !validProductionList(form.productionDatabases);
  const updateCredential = (field: ConnectionSecret, value: string) =>
    setForm(prev => replaceCredential(prev, field, value));
  const chooseDriverFile=async(f:Extract<DriverField,{type:'file'}>)=>{
    const extensions=f.accept?.map(suffix=>suffix.slice(1))??['*'];
    try {
      if(!isElectronAvailable())throw Error();
      await pickLocalFile('选择连接器文件 · '+label+' · '+f.label,[{name:f.label,extensions}],path=>{
        // A late response must never change a different connector or a newly opened draft.
        setForm(prev=>prev===form?replaceCredential(prev,driverSecret(f.key),path):prev);
      });
    } catch {
      setNotice({tone:'danger',text:'无法打开文件选择器，请在桌面客户端重试。'});
    }
  };
  const credential = (field: ConnectionSecret, placeholder?: string,chooseFile?:()=>Promise<void>) => (
    <CredentialInput key={field} field={field} label={fieldName(field)} value={credentialValue(form, field)}
      original={!!editing?.savedSecrets?.includes(field)} kept={retained(field)}
      blocked={blocked.includes(field)} placeholder={placeholder} chooseFile={chooseFile}
      onChange={value => updateCredential(field, value)}
      onRestore={() => setForm(prev => ({ ...prev, savedSecrets: [...(prev.savedSecrets ?? []), field] }))} />
  );
  const preparePayload = (): ConnectionConfig => ({
    ...draft,
    id: form.id || uuidv4(),
    name:
      form.name.trim() ||
      (file
        ? form.filePath?.split(/[\\/]/).pop() || label + ' Local'
        : `${label} @ ${form.host}:${form.port}`),
  });

  const tunnels = enabledConnectors(plugins).filter(p => p.profile.kind === 'ssh' && p.profile.capabilities.includes('ssh.tunnel'));
  const shareSupported = tunnels.length === 1 && tunnels[0].profile.capabilities.includes('ssh.shared-tunnel');
  const network=useNetworkProfiles(form,shareSupported);
  const uriConflict=!!form.route && kind==='mongodb' && useMongoUri;
  const routeIssue=uriConflict?'网络路由不能使用 MongoDB URI，请关闭连接字符串并填写主机、端口和登录信息。':network.issue;
  const sources = connections.filter(c => c.id !== form.id && c.env === form.env &&
    c.ssh.enabled && c.ssh.share && c.ssh.hostFingerprint && !c.ssh.sharedFrom);
  const source = sources.find(c => c.id === form.ssh.sharedFrom);
  const expired = !!form.ssh.sharedFrom && (!source || source.ssh.host !== form.ssh.host ||
    source.ssh.shareId!==form.ssh.shareId ||
    !sameRoute(form.route,source.route) ||
    source.ssh.port !== form.ssh.port || source.ssh.hostFingerprint !== form.ssh.hostFingerprint ||
    source.ssh.username !== form.ssh.username || source.ssh.authMethod !== form.ssh.authMethod);
  const chooseJump = (id:string) => {
    const selected = sources.find(c=>c.id === id);
    const ssh = selected?.ssh;
    setForm({...form, sshForward:undefined, route:selected?selected.route:form.route, savedSecrets:form.savedSecrets?.filter(key=>!key.startsWith('ssh.')),
      ssh:ssh ? {enabled:true, sharedFrom:id, shareId:ssh.shareId, host:ssh.host, port:ssh.port, username:ssh.username,
        authMethod:ssh.authMethod, hostFingerprint:ssh.hostFingerprint}
        : {...buildDefaultConfig(form.type).ssh,enabled:true}});
  };
  const sshIssue = forwardIssue(draft,file) || (!form.ssh.enabled ? '' :
    !tunnels.length ? '请先到扩展中心安装并启用支持 SSH 隧道的连接器。' :
    tunnels.length > 1 ? '请只启用一个提供 SSH 隧道的连接器。' :
    (form.ssh.share || form.ssh.sharedFrom) && !shareSupported ? '请更新 SSH 连接器以使用共享跳板机，或改为独立配置。' :
    expired ? '共享跳板机已变化或不在同一环境，请重新选择。' :
    !form.ssh.host.trim() ? '请填写跳板机的 SSH 主机地址。' :
    !Number.isInteger(form.ssh.port) || form.ssh.port < 1 || form.ssh.port > 65535 ? 'SSH 端口应为 1 至 65535 之间的整数。' :
    !form.ssh.username.trim() ? '请填写跳板机的 SSH 用户名。' : '');
  const needsTunnelKey = form.ssh.enabled && !form.ssh.sharedFrom && form.ssh.authMethod === 'privateKey' &&
    !form.ssh.privateKeyPath?.trim() && !retained('ssh.privateKey');
  const needsKey = kind === 'ssh' && form.sshAuthMethod === 'privateKey' &&
    !form.sshPrivateKeyPath?.trim() && !retained('sshPrivateKey');
  const missingUri = kind === 'mongodb' && useMongoUri && !form.uri?.trim() && !retained('uri');
  const missingCredential = needsTunnelKey || needsKey || missingUri;

  const actions=useDriverActions({
    connector:supported?active:undefined,form,mode:editing?.id?'edit':'create',
    enabled:tab==='general' && !testing && !saving && !pasteAddress,
    blocked:unsafe || unrecognized || invalidProtection || plan.invalid || !!routeIssue || !!sshIssue,
    incomplete:!!issue || missingCredential,payload:preparePayload,close,
    start:()=>{setNotice(null);setTestResult(null);},
    apply:changes=>setForm(prev=>prev===form?{...prev,driverOptions:{...prev.driverOptions,...changes}}:prev),
  });

  const handleTest = async () => {
    if(pending.current){cancelTest();return;}
    if(actions.busy || unsafe || issue || missingCredential || invalidProtection)return;
    if(routeIssue){setTab(uriConflict?'general':'route');return;}
    if (sshIssue) {setTab('ssh');return;}
    const id=uuidv4();
    pending.current=id;
    setNotice(null);
    setTesting(true);
    setStep('plugin');
    setTestResult(null);
    try {
      const res=await getApi().connections.test(preparePayload(),id,suggestion?.request);
      if (pending.current===id) setTestResult(res);
    } catch {
      if (pending.current===id) setTestResult({success:false,latencyMs:0,message:'未能完成连接测试，请重试。'});
    } finally {
      if (pending.current===id){pending.current=undefined;setTesting(false);}
    }
  };

  const copyDetails=async()=>{
    const diag=testResult?.diagnostic;
    if(!diag)return;
    try {
      await navigator.clipboard.writeText([form.type,diag.stage,diag.code,testResult?.message,diag.hint].join(' · '));
      setNotice({tone:'success', text:'已复制诊断信息，不含连接地址和凭据'});
    } catch {setNotice({tone:'danger', text:'无法访问剪贴板，请手动复制诊断信息'});}
  };

  const handleSave = async (connectAfter: boolean) => {
    if(actions.busy || !supported || unsafe || issue || invalidProtection || missingUri || (connectAfter && missingCredential))return;
    if (labelError(labels.group) || labelError(labels.pending)) { setTab('general'); return; }
    if(routeIssue){setTab(uriConflict?'general':'route');return;}
    if(sshIssue){setTab('ssh');return;}
    if(connectAfter && form.ssh.enabled && !form.ssh.hostFingerprint){
      setTab('ssh');
      await handleTest();
      return;
    }
    setSaving(true);
    try {
      const payload = { ...preparePayload(), tags: selectedTags(labels, tagNames) };
      const saved = await saveConnection(payload, labels.group.trim());
      const state = useAppStore.getState();
      if (!state.connectionModalOpen || state.connectionTool !== task || state.panelDraft!==suggestion) return;
      close();
      if (task?.binding) task.binding.created(saved.id);
      else if (task) state.openBinlog(saved.id, task.id);
      if (connectAfter) {
        await connect(saved.id);
      } else {
        pushToast({ level: 'success', title: `已保存「${saved.name}」` });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (useAppStore.getState().connectionModalOpen) setNotice({ tone:'danger', text: '保存连接失败，' + detail });
      else pushToast({ level:'error', title:'连接失败', detail });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      title={canSwitch ? action + '连接' : `${action} ${label} 连接`}
      icon={<DbIcon type={form.type} size={22} />}
      description={!supported ? '连接器或工具不可用，请切换连接器或在扩展中心恢复插件。'
        : task?.binding ? `用于「${tool?.name}」。已按连接角色筛选，保存后回到工具确认授权。`
        : task ? `用于「${tool?.name}」。仅显示匹配的连接器，连接成功后自动检测日志读取权限。` : undefined}
      onClose={() => { if (!saving) close(); }}
      initialFocusRef={initialFocus}
      width={680}
    >
      {(!file || canSwitch) && <div className="cb-connection-options">
        {!file && <div className="cbui-tabs" role="group" aria-label="连接设置">
          {(
            [
              ['general', '常规配置'],
              ['route','代理与多跳'],
              ['ssh', kind === 'ssh' ? '跳板机' : 'SSH 隧道'],
              ['ssl', 'SSL / TLS'],
            ] as const
          ).map(([k, label]) => {
            if (kind === 'ssh' && k === 'ssl') return null;
            return (
              <button
                key={k}
                onClick={() => setTab(k)}
                type="button" aria-pressed={tab === k} className="cbui-tab"
              >
                {k === 'ssh' && <KeyRound className="size-[14px]" />}
                {k === 'ssl' && <Shield className="size-[14px]" />}
                {label}
                {k==='route' && form.route && <span className="w-1.5 h-1.5 rounded-full bg-[var(--cb-accent)]" />}
                {k === 'ssh' && form.ssh.enabled && (
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--cb-accent)]" />
                )}
                {k === 'ssl' && form.ssl.enabled && (
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--cb-success)]" />
                )}
              </button>
            );
          })}
        </div>}
        {sqlDriver && <Button size="sm" disabled={testing || saving} onClick={() => setPasteAddress(true)}>
          粘贴 URI / JDBC
        </Button>}
        {canSwitch && (
          <Select aria-label="选择连接器" className="cb-connection-driver" size="sm"
            value={supported ? active.id : ''}
            title={active && `${active.name} · ${active.id} · v${active.version}`}
            disabled={testing || saving}
            onChange={event => {
              const plugin = choices.find(p => p.id === event.target.value);
              if (plugin) handleSelectType(plugin);
            }}>
            {!supported && <option value="" disabled>选择连接器</option>}
            {choices.map(plugin => (
              <option key={plugin.id} value={plugin.id}>
                {choices.some(p => p.name === plugin.name && p.id !== plugin.id)
                  ? plugin.name + ' · ' + plugin.id : plugin.name}
              </option>
            ))}
          </Select>
        )}
      </div>}

      <DialogBody key={tab}>
        <div className="cbui-stack cb-connection-fields">
          {suggestion && editing && <EditSummary original={editing} draft={suggestion}/>}
          {tab === 'general' && (
            <>
              <div className="grid grid-cols-12 gap-3">
                <Field className="col-span-9" label="连接名称">
                  <Input
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    ref={initialFocus}
                  />
                </Field>
                <Field className="col-span-3" label="运行环境">
                  <Select
                    value={form.env}
                    onChange={(e) => setForm({ ...form, env: e.target.value as EnvTag })}
                  >
                    {ENV_TAGS.map((tag) => (
                      <option key={tag} value={tag}>
                        {ENV_META[tag].label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <ConnectionLabels draft={labels} change={setLabels}
                  groups={groups.map(g => g.name)} tagNames={tagNames} />
              </div>

              <ConnectionAppearance form={form} suggested={!!suggestion &&
                (suggestion.fields.color!==undefined || suggestion.fields.note!==undefined)}
                onChange={patch=>setForm(prev=>({...prev,...patch}))}/>

              {file ? (
                <Field label="数据库文件">
                  <div className="flex items-center gap-2">
                    <Input
                      value={form.filePath || ''}
                      onChange={(e) => setForm({ ...form, filePath: e.target.value })}
                      placeholder="D:\data\app.sqlite 或 :memory:"
                      mono className="flex-1"
                    />
                    <Button
                      type="button"
                      onClick={() =>
                        pickLocalFile(
                          '选择 SQLite 数据库文件',
                          [
                            { name: 'SQLite Database', extensions: ['sqlite', 'sqlite3', 'db'] },
                            { name: 'All Files', extensions: ['*'] },
                          ],
                          (p) => setForm((prev) => ({ ...prev, filePath: p }))
                        )
                      }
                    >
                      <FolderOpen className="size-[14px]" />
                      浏览
                    </Button>
                  </div>
                </Field>
              ) : (
                <>
                  {kind === 'mongodb' && (
                    <label className="flex items-center justify-between py-1">
                      <span className="text-[var(--cb-secondary)]">
                        使用连接字符串
                      </span>
                      <input
                        type="checkbox"
                        checked={useMongoUri}
                        onChange={(e) => setUseMongoUri(e.target.checked)}
                        className="cb-connection-check"
                      />
                    </label>
                  )}

                  {kind === 'mongodb' && useMongoUri ? (
                    <Field label="MongoDB URI *">
                      {credential('uri', 'mongodb:// 或 mongodb+srv://')}
                    </Field>
                  ) : (
                    <>
                      <div className="grid grid-cols-12 gap-3">
                        <Field className="col-span-9" label="主机地址">
                          <Input
                            value={form.host}
                            onChange={(e) => setForm({ ...form, host: e.target.value })}
                            placeholder="127.0.0.1"
                            mono
                          />
                        </Field>
                        <Field className="col-span-3" label="端口">
                          <Input
                            type="number"
                            value={form.port}
                            onChange={(e) =>
                              setForm({ ...form, port: parseInt(e.target.value, 10) || 0 })
                            }
                            mono
                          />
                        </Field>
                      </div>

                      <div className="grid grid-cols-12 gap-3">
                        <Field className="col-span-6" label="用户名">
                          <Input
                            value={form.username || ''}
                            onChange={(e) => setForm({ ...form, username: e.target.value })}
                            placeholder={kind === 'redis' ? '默认用户' : undefined}
                          />
                        </Field>
                        {!(kind === 'ssh' && form.sshAuthMethod === 'privateKey') && (
                          <Field className="col-span-6" label="密码">{credential('password')}</Field>
                        )}
                      </div>

                      <div className="grid grid-cols-12 gap-3">
                        {kind === 'redis' ? (
                          <>
                            <Field className="col-span-6" label="数据库索引（0–15）">
                              <Input
                                type="number"
                                min={0}
                                max={63}
                                value={form.redisDb ?? 0}
                                onChange={(e) =>
                                  setForm({ ...form, redisDb: parseInt(e.target.value, 10) || 0 })
                                }
                                mono
                              />
                            </Field>
                            <Field className="col-span-6" label="Key 树分隔符">
                              <Input
                                value={form.keySeparator ?? ':'}
                                onChange={(e) => setForm({ ...form, keySeparator: e.target.value })}
                                placeholder=":"
                                mono
                              />
                            </Field>
                          </>
                        ) : kind === 'ssh' ? (
                          <>
                            <Field className="col-span-6" label="SSH 认证方式">
                              <Select
                                value={form.sshAuthMethod || 'password'}
                                onChange={(e) =>
                                  setForm({
                                    ...form,
                                    sshAuthMethod: e.target.value as 'password' | 'privateKey',
                                  })
                                }
                              >
                                <option value="password">密码认证</option>
                                <option value="privateKey">私钥文件 (PEM / OpenSSH)</option>
                              </Select>
                            </Field>
                            <Field className="col-span-6" label="SFTP 起始目录">
                              <Input
                                value={form.sftpHomePath || '~'}
                                onChange={(e) => setForm({ ...form, sftpHomePath: e.target.value })}
                                placeholder="~ 或 /opt/apps"
                                mono
                              />
                            </Field>
                            {form.sshAuthMethod === 'privateKey' && (
                              <>
                                <Field className="col-span-8" label="私钥文件路径">
                                  <div className="flex gap-2">
                                    {credential('sshPrivateKey', 'PEM / OpenSSH')}
                                    <Button
                                      type="button"
                                      onClick={() =>
                                        pickLocalFile(
                                          '选择 SSH 私钥文件',
                                          [{ name: 'All Files', extensions: ['*'] }],
                                          (p) => updateCredential('sshPrivateKey', p)
                                        )
                                      }
                                    >
                                      浏览
                                    </Button>
                                  </div>
                                </Field>
                                <Field className="col-span-4" label="私钥口令（可选）">
                                  {credential('sshPassphrase')}
                                </Field>
                              </>
                            )}
                          </>
                        ) : kind === 'elasticsearch' ? (
                          <Field className="col-span-12" label="API Key" hint="优先于账号密码。使用 HTTPS 需开启 SSL / TLS。">
                            {credential('apiKey', 'Base64 编码')}
                          </Field>
                        ) : kind === 'filesystem' ? null : (
                          <>
                            <Field className={kind === 'mongodb' ? 'col-span-6' : 'col-span-12'} label={form.type === 'dameng' ? '默认模式' : '默认数据库'}>
                              <Input
                                value={form.database || ''}
                                onChange={(e) => setForm({ ...form, database: e.target.value })}
                                placeholder={form.type === 'dameng' ? '全部模式' : '全部数据库'}
                                mono
                              />
                            </Field>
                            {kind === 'mongodb' && (
                              <Field className="col-span-6" label="认证库">
                                <Input
                                  value={form.authSource || 'admin'}
                                  onChange={(e) => setForm({ ...form, authSource: e.target.value })}
                                  placeholder="admin"
                                  mono
                                />
                              </Field>
                            )}
                          </>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}

              <DriverFields plan={plan} options={form.driverOptions} credential={f=>f.type==='file'
                ?credential(driverSecret(f.key),undefined,()=>chooseDriverFile(f))
                :credential(driverSecret(f.key),f.placeholder)}
                onChange={driverOptions=>setForm({...form,driverOptions})}/>
              {actions.controls}
              <label className="flex items-center gap-2 pt-1 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={Boolean(form.readOnly)}
                  onChange={(e) => setForm({ ...form, readOnly: e.target.checked })}
                  className="cb-connection-check"
                />
                <span>只读模式</span>
                {form.env === 'prod' && <span className="text-[var(--cb-warning)]">生产库请同时使用只读账号</span>}
              </label>
              {['mysql','postgresql','sqlite'].includes(form.type) && <label
                className="flex items-start gap-2 text-xs text-[var(--cb-secondary)]">
                <input type="checkbox" className="cb-connection-check"
                  disabled={!form.deferCatalog && !active?.profile.capabilities.includes('sql.catalog-search')}
                  checked={!!form.deferCatalog}
                  onChange={e=>setForm({...form,deferCatalog:e.target.checked || undefined})}/>
                <span>按需加载目录
                  <small className="block text-[var(--cb-muted)]">{active?.profile.capabilities.includes('sql.catalog-search')
                    ? '连接后使用在线查找。需要完整对象树时手动加载。'
                    : '请更新连接器以使用在线查找。'}</small>
                </span>
              </label>}
              {kind==='sql' && !file && <details className="text-[var(--cb-secondary)]">
                <summary className="cursor-pointer text-[var(--cb-text)]">
                  生产保护 · {form.env==='prod'?'整个连接':form.productionDatabases?.length?'已指定 '+form.productionDatabases.length+' 个库':'指定数据库'}
                </summary>
                <Field className="mt-2" label="受保护的数据库"
                  hint="每行一个完整库名，最多 64 个。PROD 保护整个连接。跨库或无法确定范围的写入也会确认。">
                  <Textarea rows={3} value={form.productionDatabases?.join('\n') ?? ''}
                    aria-invalid={invalidProtection} placeholder="一个库名占一行"
                    onChange={event=>setForm({...form,productionDatabases:event.target.value ? event.target.value.split('\n') : undefined})}/>
                </Field>
                <p className="mt-1 text-xs">AI、MCP 和 CLI 按整个连接应用生产保护。数据库账号权限仍由服务端控制。</p>
              </details>}
            </>
          )}

          {tab==='route' && <NetworkRouteFields form={form} state={network} sshReady={shareSupported}
            change={route=>setForm(prev=>({...prev,route}))}/>}

          {tab === 'ssh' && (
            <div className="space-y-3.5">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.ssh.enabled}
                  onChange={(e) =>
                    setForm({ ...form, sshForward:undefined, ssh: { ...form.ssh, enabled: e.target.checked, share:undefined, sharedFrom:undefined,shareId:undefined } })
                  }
                  className="cb-connection-check"
                />
                <span className="font-medium text-[var(--cb-text)]">
                  通过 SSH 跳板机连接
                </span>
              </label>
              {form.ssh.enabled && !form.ssh.hostFingerprint && <div className="text-[var(--cb-secondary)]">
                首次连接请核对跳板机指纹。
              </div>}

              {form.ssh.enabled && (!!form.ssh.sharedFrom || (shareSupported && sources.length > 0)) &&
                <Field label="跳板机配置">
                  <Select aria-label="跳板机配置" value={expired ? 'expired' : form.ssh.sharedFrom || ''}
                    onChange={event=>chooseJump(event.target.value)}>
                    <option value="">独立配置</option>
                    {expired && <option value="expired" disabled>原共享配置不可用</option>}
                    {shareSupported && sources.map(c=><option value={c.id} key={c.id}>{c.name} · {c.ssh.host}:{c.ssh.port}</option>)}
                  </Select>
                </Field>}
              {form.ssh.sharedFrom ? <div className="space-y-2 break-all text-[var(--cb-secondary)]">
                <div>共享跳板机 · {form.ssh.username}@{form.ssh.host}:{form.ssh.port}</div>
                <code className="select-text">{form.ssh.hostFingerprint}</code>
                <p>只复用 SSH 登录。数据库的账号和权限由当前连接决定。</p>
              </div> :
              <fieldset disabled={!form.ssh.enabled} className="space-y-3 min-w-0">
                <div className="grid grid-cols-12 gap-3">
                  <Field className="col-span-9" label="跳板机地址 *">
                    <Input
                      value={form.ssh.host}
                      onChange={(e) =>
                        setForm({ ...form, ssh: { ...form.ssh, host: e.target.value, hostFingerprint:undefined, share:undefined } })
                      }
                      placeholder="bastion.company.com"
                      mono
                    />
                  </Field>
                  <Field className="col-span-3" label="SSH 端口（1–65535）">
                    <Input
                      type="number"
                      min={1} max={65535}
                      value={form.ssh.port || ''}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          ssh: { ...form.ssh, port: Number(e.target.value), hostFingerprint:undefined, share:undefined },
                        })
                      }
                      mono
                    />
                  </Field>
                </div>

                <div className="grid grid-cols-12 gap-3">
                  <Field className="col-span-6" label="SSH 用户名 *">
                    <Input
                      value={form.ssh.username}
                      onChange={(e) =>
                        setForm({ ...form, ssh: { ...form.ssh, username: e.target.value } })
                      }
                      placeholder="ubuntu / root"
                    />
                  </Field>
                  <Field className="col-span-6" label="认证方式">
                    <Select
                      value={form.ssh.authMethod}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          ssh: {
                            ...form.ssh,
                            authMethod: e.target.value as 'password' | 'privateKey',
                          },
                        })
                      }
                    >
                      <option value="password">密码认证</option>
                      <option value="privateKey">私钥文件 (PEM / OpenSSH)</option>
                    </Select>
                  </Field>
                </div>

                {form.ssh.hostFingerprint && (
                  <div className="flex flex-wrap items-center gap-2 text-[var(--cb-secondary)]">
                    <span>已核对主机指纹</span>
                    <code className="break-all select-text">{form.ssh.hostFingerprint}</code>
                    <Button type="button" variant="ghost" size="sm" onClick={()=>{
                      if(window.confirm('仅在已确认跳板机更换密钥时清除指纹。下次连接前需要重新核对，是否继续？'))
                        setForm({...form,ssh:{...form.ssh,hostFingerprint:undefined,share:undefined}});
                    }}>清除指纹</Button>
                  </div>
                )}
                {form.ssh.authMethod === 'password' ? (
                  <Field label="SSH 密码">{credential('ssh.password')}</Field>
                ) : (
                  <>
                    <Field label="私钥文件路径">
                      <div className="flex gap-2">
                        {credential('ssh.privateKey', 'PEM / OpenSSH')}
                        <Button
                          type="button"
                          onClick={() =>
                            pickLocalFile(
                              '选择 SSH 私钥文件',
                              [{ name: 'All Files', extensions: ['*'] }],
                              (p) => updateCredential('ssh.privateKey', p)
                            )
                          }
                        >
                          选择
                        </Button>
                      </div>
                    </Field>
                    <Field label="私钥口令（可选）">
                      {credential('ssh.passphrase')}
                    </Field>
                  </>
                )}
                {form.ssh.enabled && form.ssh.hostFingerprint && (shareSupported || form.ssh.share) &&
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" className="cb-connection-check" checked={!!form.ssh.share}
                      onChange={event=>setForm({...form,ssh:{...form.ssh,share:event.target.checked}})}/>
                    允许同一环境的其他连接共享此跳板机
                  </label>}
                {form.ssh.enabled&&<SshForwardFields value={form.sshForward}
                  change={sshForward=>setForm(prev=>({...prev,sshForward}))}/>}
              </fieldset>}
            </div>
          )}

          {tab === 'ssl' && (
            <div className="space-y-3.5">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.ssl.enabled}
                  onChange={(e) =>
                    setForm({ ...form, ssl: { ...form.ssl, enabled: e.target.checked } })
                  }
                  className="cb-connection-check"
                />
                <span className="font-medium text-[var(--cb-text)]">
                  启用 SSL / TLS
                </span>
              </label>

              <fieldset disabled={!form.ssl.enabled} className="space-y-3 min-w-0">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.ssl.rejectUnauthorized}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        ssl: { ...form.ssl, rejectUnauthorized: e.target.checked },
                      })
                    }
                    className="cb-connection-check"
                  />
                  <span className="text-[var(--cb-secondary)]">
                    校验服务端证书
                  </span>
                </label>

                {(
                  [
                    ['caPath', 'CA 根证书'],
                    ['certPath', '客户端证书（可选）'],
                    ['keyPath', '客户端私钥（可选）'],
                  ] as const
                ).map(([field, label]) => (
                  <Field key={field} label={label}>
                    <div className="flex gap-2">
                      <Input
                        value={form.ssl[field] || ''}
                        onChange={(e) =>
                          setForm({ ...form, ssl: { ...form.ssl, [field]: e.target.value } })
                        }
                        placeholder={field === 'caPath' ? '留空则使用系统默认 CA' : '选择本机文件'}
                        mono className="flex-1"
                      />
                      <Button
                        type="button"
                        onClick={() =>
                          pickLocalFile(
                            label,
                            [
                              { name: 'Certificates', extensions: ['pem', 'crt', 'cer', 'key'] },
                              { name: 'All Files', extensions: ['*'] },
                            ],
                            (p) =>
                              setForm((prev) => ({
                                ...prev,
                                ssl: { ...prev.ssl, [field]: p },
                              }))
                          )
                        }
                      >
                        浏览
                      </Button>
                    </div>
                  </Field>
                ))}
              </fieldset>
            </div>
          )}

        </div>
      </DialogBody>
      {invalidProtection && <Alert tone="warning" className="cb-connection-notice">
        请检查常规配置中的生产保护。请勿填写重复库名、空行、首尾空格或通配符。
      </Alert>}
      {issue && supported && <Alert tone="warning" className="cb-connection-notice">
        {issue}
        {tab!=='general' && <Button variant="ghost" size="sm" onClick={()=>setTab('general')}>前往常规配置</Button>}
      </Alert>}
      {unsafe ? (
        <Alert tone="warning" className="cb-connection-notice">
          连接目标或认证设置已变更。请重新填写或清除{[...blocked.map(fieldName),
            ...(files.length ? ['密钥或证书路径'] : [])].join('、')}。
          <Button variant="ghost" size="sm" onClick={() => setForm({...discard(),
            driverOptions:form.driverOptions,driverSecrets:form.driverSecrets})}>清除受影响的凭据</Button>
        </Alert>
      ) : removed.length > 0 && (
        <Alert tone="warning" className="cb-connection-notice">
          保存后将清除{removed.map(fieldName).join('、')}。
        </Alert>
      )}
      {!unsafe && missingCredential && (
        <Alert tone="warning" className="cb-connection-notice">
          {missingUri ? '请输入 MongoDB URI，或关闭连接字符串。' :
            `连接前请选择${needsTunnelKey ? '跳板机' : 'SSH'}私钥文件。`}
          <Button variant="ghost" size="sm" onClick={() => setTab(!missingUri && needsTunnelKey ? 'ssh' : 'general')}>
            {needsTunnelKey && !missingUri ? '前往跳板机' : '前往常规配置'}
          </Button>
        </Alert>
      )}
      {routeIssue && <Alert tone="warning" className="cb-connection-notice">
        {routeIssue} {uriConflict
          ? tab!=='general' && <Button variant="ghost" size="sm" onClick={()=>setTab('general')}>前往常规配置</Button>
          : tab!=='route' && <Button variant="ghost" size="sm" onClick={()=>setTab('route')}>前往代理与多跳</Button>}
      </Alert>}
      {sshIssue && <Alert tone="warning" className="cb-connection-notice">
        {sshIssue} {tab!=='ssh' && <Button variant="ghost" size="sm" onClick={()=>setTab('ssh')}>前往 SSH 隧道</Button>}
      </Alert>}
      <ConnectionFeedback testing={testing} step={step} result={testResult} copy={copyDetails}
        configureSsh={form.ssh.enabled || file ? undefined : ()=>{
          setTab('ssh');
          setForm({...form,ssh:{...form.ssh,enabled:true}});
        }}
        trust={hostFingerprint=>{
          setForm({...form,ssh:{...form.ssh,hostFingerprint}});
          setTab('ssh');
        }}/>
      {notice && <Alert tone={notice.tone} className="cb-connection-notice">{notice.text}</Alert>}
      <DialogFooter>
        <Button onClick={handleTest} disabled={actions.busy || saving || (!testing && (!supported || unsafe || !!issue || invalidProtection || missingCredential))} className="mr-auto">
          {testing ? '取消测试' : '测试连接'}
        </Button>
        <Button variant="ghost" disabled={saving} onClick={close}>取消</Button>
        <Button disabled={actions.busy || testing || saving || !supported || unsafe || !!issue || invalidProtection || missingUri} onClick={() => handleSave(false)}>
          仅保存
        </Button>
        <Button variant="primary" disabled={actions.busy || testing || saving || !supported || unsafe || !!issue || invalidProtection || missingCredential} onClick={() => handleSave(true)}>
          保存并连接
        </Button>
      </DialogFooter>
      {pasteAddress && sqlDriver && <SqlAddressDialog driver={sqlDriver} onClose={() => setPasteAddress(false)}
        onApply={(address, password) => {
          const defaults = buildDefaultConfig(sqlDriver, active);
          setForm({
            ...form, ...address, password,
            sshForward:undefined, ssh: defaults.ssh, ssl: address.ssl ?? defaults.ssl,
            connectionTimeoutMs: address.connectionTimeoutMs ?? defaults.connectionTimeoutMs,
          });
          setTab('general');
          setPasteAddress(false);
        }} />}
    </Dialog>
  );
}
