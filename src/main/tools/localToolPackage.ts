import { DRIVER_PUBLIC_KEY } from './driverTrust';
import {verifyAuthor} from './publishers';
import {isAssetPath,maxAssetBytes,maxPanelAssets,maxPanelPackage,validAssetList,validAssetContent} from '../../shared/plugins/panelAssets';
import { createHash, verify } from 'node:crypto';
import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';

const MAX_MANIFEST = 64 * 1024;
export const MAX_PACKAGE = 16 * 1024 * 1024;
export const MAX_DRIVER = 15 * 1024 * 1024;
const MAX_SCRIPT_PACKAGE = 256 * 1024;

const FILES = new Set(['manifest.json', 'checksums.json', 'README.md', 'index.mjs', 'index.wasm', 'panel.html', 'driver.cjs', 'signature.ed25519','publisher.ed25519']);
const decoder = new TextDecoder('utf-8', { fatal: true });

export function requireValid(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(bytes: Buffer, name: string): Record<string, unknown> {
  const invalid = name + ' 需要是有效的 UTF-8 JSON 对象';
  let source: string;
  let value: unknown;
  let fields = 0;
  let integerPort = true;
  try {
    source = decoder.decode(bytes);
    value = JSON.parse(source, (key: string, item: unknown, context?: { source?: string }) => {
      if (isRecord(item)) fields += Object.keys(item).length;
      // Java 校验 JSON 整数类型，不能让 JS 把 3306.0、指数形式或精度丢失的小数当作整数。
      if (key === 'defaultPort' && typeof item === 'number' && context?.source && !/^-?\d+$/.test(context.source)) {
        integerPort = false;
      }
      return item;
    });
  } catch {
    // Do not include potentially sensitive source text from JSON.parse in IPC errors.
    throw new Error(invalid);
  }
  requireValid(isRecord(value), invalid);
  // 已确认 JSON 语法正确。去掉字符串后，每个冒号恰好对应一个字段。
  // JSON.parse 会保留同名字段的最后一个值，原始文件里被覆盖的内容仍会保留在归档中。
  const declared = source.replace(/"(?:[^"\\]|\\.)*"/g, '').match(/:/g)?.length ?? 0;
  requireValid(fields === declared, name + ' 中存在重复字段');
  requireValid(integerPort, 'defaultPort 必须使用整数格式');
  return value;
}

// CBP v1 plugins accept a narrow ZIP subset. Never resolve entry names to disk paths.
// Bound both the input and real inflated bytes, even if a directory size is forged.
function unpack(zip: Buffer): Map<string, Buffer> {
  const invalid = '无效的 .cbp 压缩包，请检查 ZIP 格式';
  const u16 = (at: number) => zip.readUInt16LE(at);
  const u32 = (at: number) => zip.readUInt32LE(at);
  let end = zip.length - 22;
  const min = Math.max(0, end - 65535);
  while (end >= min && !(u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === zip.length)) end--;
  requireValid(end >= min, invalid);
  const entries = u16(end + 10);
  const directory = u32(end + 16);
  requireValid(u32(end + 4) === 0 && u16(end + 8) === entries && entries <= FILES.size+maxPanelAssets, invalid);
  requireValid(directory + u32(end + 12) === end, invalid);

  const files = new Map<string, Buffer>();
  const ranges = new Map<number, number>();
  let cursor = directory;
  let total = 0;
  for (let i = 0; i < entries; i++) {
    requireValid(cursor + 46 <= end && u32(cursor) === 0x02014b50, invalid);
    const local = u32(cursor + 42);
    const flags = u16(cursor + 8);
    const method = u16(cursor + 10);
    const crc = u32(cursor + 16);
    const packed = u32(cursor + 20);
    const size = u32(cursor + 24);
    const nameLength = u16(cursor + 28);
    const next = cursor + 46 + nameLength + u16(cursor + 30) + u16(cursor + 32);
    requireValid(next <= end && local + 30 <= directory && u32(local) === 0x04034b50, invalid);
    requireValid((flags & ~0x080e) === 0 && (method === 0 || method === 8), '仅支持未加密的 STORE 或 DEFLATE 压缩包');
    requireValid(u16(cursor + 34) === 0 && (u32(cursor + 38) >>> 28) !== 10, invalid);
    requireValid(u16(local + 6) === flags && u16(local + 8) === method && u16(local + 26) === nameLength, invalid);
    const start = local + 30 + nameLength + u16(local + 28);
    requireValid(start + packed <= directory, invalid);
    let endOfEntry = start + packed;
    let metadata = local + 14;
    if (flags & 8) {
      requireValid(endOfEntry + 12 <= directory, invalid);
      metadata = endOfEntry + (u32(endOfEntry) === 0x08074b50 ? 4 : 0);
      endOfEntry = metadata + 12;
      requireValid(endOfEntry <= directory, invalid);
    }
    requireValid(u32(metadata) === crc && u32(metadata + 4) === packed && u32(metadata + 8) === size, invalid);
    requireValid(!ranges.has(local), invalid);
    ranges.set(local, endOfEntry);
    const name = zip.toString('latin1', cursor + 46, cursor + 46 + nameLength);
    requireValid((FILES.has(name) || isAssetPath(name)) && !files.has(name), '包中有重复或不支持的文件路径');
    requireValid(zip.toString('latin1', local + 30, local + 30 + nameLength) === name, invalid);
    total += size;
    requireValid(total <= MAX_PACKAGE && size <= (name === 'driver.cjs' ? MAX_DRIVER : name==='publisher.ed25519' ? 108 : name === 'signature.ed25519' ? 64 : isAssetPath(name)?maxAssetBytes:MAX_MANIFEST), '解压后的工具包超出大小限制');
    const data = zip.subarray(start, start + packed);
    let bytes = data;
    if (method === 8) {
      try {
        bytes = inflateRawSync(data, { maxOutputLength: Math.max(1, size) });
      } catch {
        throw new Error('工具包解压失败或解压长度超过声明大小');
      }
    }
    requireValid(bytes.length === size && crc32(bytes) === crc, '工具包内容损坏');
    files.set(name, bytes);
    cursor = next;
  }
  requireValid(cursor === end, invalid);
  // 拒绝未列在校验表中的隐藏条目。
  let position = 0;
  for (const offset of [...ranges.keys()].sort((a, b) => a - b)) {
    requireValid(offset === position, invalid);
    position = ranges.get(offset)!;
  }
  requireValid(position === directory, invalid);
  return files;
}

export async function readBounded(filePath: string, max: number): Promise<Buffer> {
  const file = await open(filePath, 'r');
  try {
    const stat = await file.stat();
    requireValid(stat.isFile() && stat.size > 0 && stat.size <= max, '请选择非空文件，大小上限为 ' + max / 1024 + ' KB');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset);
      requireValid(read.bytesRead > 0, '读取中断，请重新选择工具包');
      offset += read.bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

export async function readManifestBytes(filePath: string): Promise<Buffer> {
  requireValid(extname(filePath).toLowerCase() === '.json', '请选择 .json 清单');
  return readBounded(filePath, MAX_MANIFEST);
}

export async function readCbpBytes(filePath: string): Promise<Buffer> {
  requireValid(extname(filePath).toLowerCase() === '.cbp', '请选择 .cbp 工具包');
  return readBounded(filePath, MAX_PACKAGE);
}

export function parseManifestBytes(bytes: Buffer) {
  requireValid(bytes.length > 0 && bytes.length <= MAX_MANIFEST, '清单大小应为 1 至 65536 字节');
  return parseJson(bytes, 'manifest.json');
}

/** 清单只能选择固定入口，不能提供本地路径。 */
export function packageEntry(manifest: Record<string, unknown>) {
  requireValid(manifest.schemaVersion === '1.3', '请使用 1.3 版插件清单');
  const runtime = isRecord(manifest.extension) ? manifest.extension.runtime : undefined;
  if (!isRecord(runtime)) return;
  if (runtime.type === 'connector') return 'driver.cjs';
  if (runtime.type === 'wasm') return 'index.wasm';
  if (runtime.type === 'quickjs' || runtime.type === 'protocol' || runtime.type === 'binlog') return 'index.mjs';
}

/** 导入和运行时共用大小限制和归档校验。 */
export function parseCbpBytes(content: Uint8Array, expectedSha256?: string) {
  requireValid(content instanceof Uint8Array && content.byteLength > 0 && content.byteLength <= MAX_PACKAGE,
    '请选择非空插件包，大小上限为 16 MiB');
  const snapshot = Buffer.from(content);
  const archiveHash = createHash('sha256').update(snapshot).digest('hex');
  if (expectedSha256 !== undefined) {
    requireValid(archiveHash === expectedSha256, '工具包 SHA-256 摘要不匹配');
  }
  const files = unpack(snapshot);
  const manifest = files.get('manifest.json');
  const sums = files.get('checksums.json');
  requireValid(manifest && sums, '工具包根目录需要 manifest.json 和 checksums.json');
  const spec = parseManifestBytes(manifest);
  const entry = packageEntry(spec);
  const assets=new Map([...files].filter(([path])=>isAssetPath(path)));
  if(assets.size || Object.hasOwn(spec,'assets')){
    requireValid(isRecord(spec.extension) && spec.extension.ui===true && validAssetList(spec.assets) &&
      spec.assets.length===assets.size && spec.assets.every(path=>assets.has(path)), '面板资源必须逐项声明，不能缺失或多出文件');
    for(const [path,bytes] of assets)requireValid(validAssetContent(path,bytes),'面板资源内容无效或超过大小限制');
  }
  verifyAuthor(spec,sums,files.get('publisher.ed25519'));
  files.delete('publisher.ed25519');
  const signature = files.get('signature.ed25519');
  if (entry === 'driver.cjs') {
    requireValid(!spec.publisher,'作者签名禁止用于连接器');
    requireValid(files.has(entry), '连接器缺少 driver.cjs，旧版声明式连接器无法使用，请安装新版插件。');
    requireValid(signature?.length === 64 && verify(null, sums, DRIVER_PUBLIC_KEY, signature), '连接器签名无效，请使用受信任的驱动包');
    files.delete('signature.ed25519');
  } else {
    requireValid(!signature && !files.has('driver.cjs'), '普通插件禁止包含驱动或签名');
    const expanded = [...files.values()].reduce((sum, bytes) => sum + bytes.length, 0);
    const limit=assets.size?maxPanelPackage:MAX_SCRIPT_PACKAGE;
    requireValid(snapshot.length<=limit && expanded<=limit,
      assets.size?'面板资源包上限为 4 MiB':'普通插件上限为 256 KB');
  }
  const checksums = parseJson(sums, 'checksums.json');
  files.delete('checksums.json');
  requireValid(Object.keys(checksums).length === files.size, '校验清单与文件数量不一致');
  for (const [name, bytes] of files) {
    const sum = checksums[name];
    const expected = createHash('sha256').update(bytes).digest('hex');
    requireValid(typeof sum === 'string' && sum.toLowerCase() === expected, name + ' 的 SHA-256 校验失败');
  }
  const panel = files.get('panel.html');
  const usesPanel = isRecord(spec.extension) && spec.extension.ui === true;
  requireValid(usesPanel === !!panel, 'panel.html 必须与插件的面板声明一致');
  for (const name of ['index.mjs', 'index.wasm', 'driver.cjs']) {
    requireValid(!files.has(name) || entry === name, '工具包包含未声明的代码入口');
  }
  if (entry) requireValid(files.has(entry), '工具包缺少 ' + entry);
  return { manifest: spec, code: entry ? files.get(entry) : undefined, panel, assets, archiveHash };
}

export async function readLocalPackage(filePath: string, expectedSha256?: string) {
  const ext = extname(filePath).toLowerCase();
  requireValid(ext === '.json' || ext === '.cbp', '请选择 .cbp 工具包或 .json 清单');
  if (ext === '.json') {
    requireValid(expectedSha256 === undefined, '预装插件必须为 .cbp 工具包');
    return { manifest: parseJson(await readManifestBytes(filePath), '工具清单'), code: undefined,
      panel: undefined, archiveHash: undefined, content: undefined };
  }
  const content = await readCbpBytes(filePath);
  return { ...parseCbpBytes(content, expectedSha256), content };
}
