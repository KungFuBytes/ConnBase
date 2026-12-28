import type { ScriptResult } from '../../shared/types/pluginScript';
import { isRecord, requireValid } from '../tools/localToolPackage';

export type Frame = { hex: string; length?: number; untilHex?: string };

/** 校验离线试跑和真实连接的同一条编码结果，不创建连接。 */
export function frame(out: ScriptResult): Frame {
  requireValid(out.type === 'json' && isRecord(out.value), 'encode 需要返回 JSON 帧');
  const { hex, length, untilHex } = out.value;
  requireValid(typeof hex === 'string' && hex.length <= 8192 && /^(?:[a-fA-F0-9]{2})+$/.test(hex),
    '请求必须为最多 4096 字节的十六进制报文');
  if (typeof length === 'number' && Number.isInteger(length) && length >= 1 && length <= 32768 && untilHex === undefined) {
    return { hex, length };
  }
  requireValid(length === undefined && typeof untilHex === 'string' && /^(?:[a-fA-F0-9]{2}){1,32}$/.test(untilHex),
    '请指定响应字节数或结束符');
  return { hex, untilHex };
}
