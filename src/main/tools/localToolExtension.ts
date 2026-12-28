import type { ExtensionRuntime, PluginExtension } from '../../shared/types/localTools';
import { isToolVersion } from '../../shared/utils/toolVersion';
import { isRecord, requireValid } from './localToolPackage';

const ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const WASM_HEADER = Buffer.from('0061736d01000000', 'hex');

export function isPluginId(id: string, connector: boolean): boolean {
  return id.length <= 100 && ID.test(id) && !/^(?:connbase|builtin|binlog)(?:[.-]|$)/.test(id);
}

function exact(value: Record<string, unknown>, ...keys: string[]) {
  requireValid(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)),
    '扩展配置包含未知字段或缺少必要字段');
}

function runtimeConfig(runtime: Record<string, unknown>, id: string): ExtensionRuntime {
  const { type, entry, defaultPort, tls, service, steps } = runtime;
  switch (type) {
    case 'quickjs':
      exact(runtime, 'type', 'entry');
      requireValid(entry === 'index.mjs', 'QuickJS 入口必须为 index.mjs');
      return { type, entry };
    case 'wasm':
      exact(runtime, 'type', 'entry');
      requireValid(entry === 'index.wasm', 'Wasm 入口必须为 index.wasm');
      return { type, entry };
    case 'protocol': {
      const {deviceModels} = runtime;
      const hasModels = Object.hasOwn(runtime, 'deviceModels');
      exact(runtime, 'type', 'entry', 'defaultPort', 'tls', ...(hasModels ? ['deviceModels'] : []));
      requireValid(isPluginId(id, true), '协议连接器不能占用内置标识');
      requireValid(entry === 'index.mjs' && typeof tls === 'boolean' && typeof defaultPort === 'number'
        && Number.isInteger(defaultPort) && defaultPort >= 1 && defaultPort <= 65535,
      '协议连接器需声明 index.mjs、TLS 开关和有效默认端口');
      if (!hasModels) return { type, entry, defaultPort, tls };
      requireValid(Array.isArray(deviceModels) && deviceModels.length >= 1 && deviceModels.length <= 8
        && new Set(deviceModels).size === deviceModels.length
        && deviceModels.every(model => typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(model)),
      'deviceModels 需要 1 至 8 个不重复的设备型号，每项 1 至 40 个字符，以英文字母或数字开头，可含 . _ -');
      return { type, entry, defaultPort, tls, deviceModels:[...deviceModels] };
    }
    case 'stdio':
      exact(runtime, 'type', 'service');
      requireValid(typeof service === 'string' && service.length <= 100 && ID.test(service), '本地服务标识无效');
      return { type, service };
    case 'pipeline': {
      exact(runtime, 'type', 'steps');
      requireValid(Array.isArray(steps) && steps.length >= 2 && steps.length <= 8, '组合工具需要 2 至 8 个步骤');
      const ids = new Set([id]);
      return { type, steps: steps.map(step => {
        requireValid(isRecord(step), '组合步骤无效');
        exact(step, 'id', 'version');
        requireValid(typeof step.id === 'string' && isPluginId(step.id, false) && !ids.has(step.id)
          && isToolVersion(step.version), '组合步骤需要唯一的外部工具标识和精确版本');
        ids.add(step.id);
        return { id: step.id, version: step.version };
      }) };
    }
    default: throw new Error('不支持的扩展运行方式');
  }
}

/** 对清单和本地记录执行相同校验，固定字段顺序，保留步骤顺序。 */
export function validateExtension(input: unknown, id: string): PluginExtension {
  requireValid(isRecord(input), '缺少 extension 声明');
  exact(input, 'runtime', 'ui', 'ai');
  const { ui, ai } = input;
  requireValid(typeof ui === 'boolean' && typeof ai === 'boolean' && isRecord(input.runtime), '扩展配置无效');
  const runtime = runtimeConfig(input.runtime, id);
  requireValid(runtime.type !== 'protocol' || (!ui && !ai), '协议连接器不允许申请面板和 AI 权限');
  requireValid(runtime.type !== 'stdio' || !ai, '本地服务不允许申请 AI 权限');
  return { runtime, ui, ai };
}

export function requireUtf8File(bytes: Buffer | undefined, name: string): asserts bytes is Buffer {
  requireValid(Buffer.isBuffer(bytes), '请使用包含 ' + name + ' 的 .cbp 工具包');
  requireValid(bytes.length > 0 && bytes.length <= 65536 && !bytes.includes(0),
    name + ' 必须非空、不含 NUL 且不超过 64 KiB');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error(name + ' 必须使用有效的 UTF-8 编码'); }
  requireValid(text.trim(), name + ' 不能只包含空白字符');
}

export function checkExtensionFiles(ext: PluginExtension, code?: Buffer, panel?: Buffer) {
  if (ext.ui) requireUtf8File(panel, 'panel.html');
  else requireValid(panel === undefined, '该插件不允许包含 panel.html');
  switch (ext.runtime.type) {
    case 'quickjs':
    case 'protocol':
      requireUtf8File(code, 'index.mjs');
      break;
    case 'wasm':
      requireValid(Buffer.isBuffer(code) && code.length <= 65536 && code.subarray(0, 8).equals(WASM_HEADER),
        'index.wasm 文件头无效或超过 64 KiB');
      break;
    default:
      requireValid(code === undefined, '组合工具或本地服务不允许包含代码入口');
  }
}
