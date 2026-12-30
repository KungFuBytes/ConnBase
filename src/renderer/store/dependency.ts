import type { DbType } from '../../shared/types/connection';
import type { BinlogLocation } from '../../shared/types/workspace';
import type { BinlogTable } from '@workbench/renderer/components/tools/binlogScope';
import { isBinlogTool, pluginCatalog, supportsRequirements, type Plugin, type ToolRequirements } from '../../shared/plugins/catalog';
import {connectionBindings,type LocalTool} from '../../shared/types/localTools';
import type { DesktopPage } from './useAppStore';

export interface DependencyRequest {
  id: string;
  taskName: string;
  version?: string;
  driver?: DbType;
  requirements?: ToolRequirements;
  binlogTool?: boolean;
  reason?: string;
  parentId?: string;
  binlog?: { connectionId: string; toolId: string; at?: BinlogLocation; target?: BinlogTable };
}
export interface DependencyTask extends DependencyRequest {
  back: DesktopPage;
}

export function dependencyMatch(request: DependencyRequest, candidate: LocalTool) {
  if (!(request.requirements && request.parentId) && candidate.id !== request.id) return '请核对插件标识，当前需要 ' + request.id;
  if (request.driver && candidate.connector?.driver !== request.driver) return '插件驱动不匹配，请核对连接器。';
  if (request.requirements && (!candidate.connector || !supportsRequirements(candidate.connector, request.requirements))) {
    return '此连接器不满足所需能力 ' + request.requirements.capabilities.join('、') + '。';
  }
  if ((request.binlogTool || request.binlog && !request.driver) && !isBinlogTool(pluginCatalog([candidate])[0])) {
    return '原任务需要支持 MySQL Binlog 的分析工具。';
  }
  if (request.version && request.version !== candidate.version) return '需要精确版本 v' + request.version;
  if (request.version && (connectionBindings(candidate.extension).length || !['quickjs', 'wasm'].includes(candidate.extension?.runtime.type ?? ''))) {
    return '组合工具只能使用独立的 QuickJS 或 WebAssembly 计算工具。';
  }
}

export function dependencyStatus(request: DependencyRequest, installed: LocalTool[], plugins: Plugin[]) {
  // A new task may use any compatible provider. Saved connections pin their original connector.
  if (request.requirements && request.parentId && installed.some(item =>
    !dependencyMatch(request,item) && plugins.some(p => p.id === item.id && p.available))) return;
  const tool = installed.find(t => t.id === request.id);
  if (!tool) return '请导入所需的本地插件包。';
  const mismatch = dependencyMatch(request, tool);
  if (mismatch) return mismatch;
  if (!tool.enabled) return '请在扩展中心启用此插件。';
  const plugin = plugins.find(p => p.id === request.id);
  if (!plugin?.available) return plugin?.reason ?? '插件当前不可用。';
}
