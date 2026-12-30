import {actionGrant,parseGrant,actionName} from '../../../shared/utils/pluginActions';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ShieldCheck } from 'lucide-react';
import type { LocalTool } from '../../../shared/types/localTools';
import {type ExtensionAccess,type PluginGrant} from '../../../shared/types/pluginScript';
import {isEventService,isPanelService,serviceInfo} from '../../../shared/types/localTools';
import { Alert, Button, Dialog, DialogBody, DialogFooter } from '../../design-system';
import { useAppStore } from '../../store/useAppStore';

export const grantLabel=(channel:PluginGrant)=>isPanelService(channel)?serviceInfo(channel).label:channel.toUpperCase();

interface Props {
  tool: LocalTool;
  channels: PluginGrant[];
  access?: ExtensionAccess;
  busy: boolean;
  disabled: boolean;
  error: string;
  onChange: (channel: PluginGrant, enabled: boolean) => Promise<void>;
  onRetry: () => void;
  onClose: () => void;
}

export function PluginAccessDialog({tool, channels, access, busy, disabled, error, onChange, onRetry, onClose}: Props) {
  const refresh = useAppStore(s => s.refreshMcpStatus);
  const bridge = useAppStore(s => s.mcpStatus);
  const settings = useAppStore(s => s.setAgentModalOpen);
  const [pending, setPending] = useState<PluginGrant>();
  const binlog = tool.script === 'mysql-binlog';
  const command = 'connbase plugin run ' + tool.id + (binlog
    ? ' --connection "连接名称" --file "mysql-bin.000001" --position 4 --limit 100'
    : ' --stdin');

  useEffect(() => { void refresh(); }, [refresh]);
  async function change(channel: PluginGrant, enabled: boolean) {
    setPending(channel);
    try {
      await onChange(channel, enabled);
      if (channel === 'mcp' || channel.startsWith('mcp:action:')) void refresh();
    } finally {
      setPending(undefined);
    }
  }

  return createPortal(<Dialog open title="调用权限" width={550} icon={<ShieldCheck size={19}/>}
    description={tool.name + ' · ' + tool.id + ' · v' + tool.version} onClose={onClose}>
    <DialogBody>
      <div className="px-channels">
        {channels.some(isEventService) && <p className="text-xs text-[var(--cb-secondary)]">
          事件覆盖当前工作区。面板打开期间可在后台接收已授权事件，关闭后停止。各项可单独撤销。
        </p>}
        {access && channels.map(channel => {
          const enabled = !!access[channel];
          const route = actionGrant(channel)?parseGrant(tool,channel):undefined;
          const label = route?route.channel.toUpperCase()+' · '+route.action.label+' · '+route.action.id:grantLabel(channel);
          return <div className="px-channel" key={channel}>
            <div>
              <b>{channel === 'ai' ? 'ConnBase AI' : label}</b>
              <span role="status" data-granted={enabled}>{enabled ? '已授权' : '未授权'}</span>
              {route && <>
                <p className="break-words">{route.action.description}</p>
                <details className="text-xs mt-1">
                  <summary className="cursor-pointer text-[var(--cb-accent)]">查看参数</summary>
                  <pre className="whitespace-pre-wrap break-all">{JSON.stringify(route.action.inputSchema,null,2)}</pre>
                </details>
                {enabled && route.channel==='mcp' && access.name &&
                  <code className="break-all">{actionName(tool.id,route.action.id,access.name)}</code>}
                {enabled && route.channel==='cli' && <code className="break-all">
                  {'connbase plugin run '+tool.id+' --action '+route.action.id+' --stdin'}
                </code>}
              </>}
              {channel === 'ai' && <p>当前模型可以向插件发送文本并读取结果。</p>}
              {isPanelService(channel) && <p>{serviceInfo(channel).detail}</p>}
              {channel === 'mcp' && (enabled ? <code>{access.name}</code> : <p>允许外部 MCP 客户端发现并调用此工具。</p>)}
              {channel === 'cli' && (enabled ? <code>{command}</code> : <p>允许通过 connbase 命令行调用此工具。</p>)}
            </div>
            <Button size="sm" disabled={busy || (disabled && !enabled)} busy={pending === channel}
              aria-label={(enabled ? '撤销 ' : '授权 ') + label}
              onClick={() => void change(channel, !enabled)}>{enabled ? '撤销' : '授权'}</Button>
          </div>;
        })}
        {error && <Alert tone="danger">{error}</Alert>}
        {!access && (error
          ? <Button size="sm" disabled={busy} onClick={onRetry}>重试</Button>
          : <span role="status">读取授权状态…</span>)}
        <div className="px-channel-note">
          {binlog && <p>仅分析工作台已连接的 MySQL 单页事件元数据。连接白名单和 PROD 屏蔽仍然生效，开启 Schema-Only 结构保护会阻止分析。</p>}
          <p>授权 MCP 后，请到桥接设置为指定客户端勾选工具和所需连接。CLI 使用独立令牌。关闭桥接服务后，两者都无法调用插件。</p>
        </div>
      </div>
    </DialogBody>
    <DialogFooter>
      <span className="px-bridge-state">本机桥接{bridge ? bridge.running ? '运行中' : '已停止' : '状态未知'}</span>
      <Button variant="ghost" disabled={busy} onClick={() => { onClose(); settings(true, 'mcp'); }}>桥接设置</Button>
      <Button disabled={busy} onClick={onClose}>完成</Button>
    </DialogFooter>
  </Dialog>, document.body);
}
