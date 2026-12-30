import { createHash } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import {validAssetContent,validAssetList} from '../../shared/plugins/panelAssets';
import { MAX_DRIVER, packageEntry, parseManifestBytes, requireValid } from './localToolPackage';
import { inspectToolPackage } from './localTools';

/** Only the SDK explicitly supplies code. Uploading a JSON file never reads adjacent files. */
export function buildToolPackage(manifest: Buffer, code?: Buffer, panel?: Buffer, signDriver?: (checksums: Buffer) => Buffer,
  assets:ReadonlyMap<string,Buffer>=new Map(),signPublisher?:(sums:Buffer)=>Buffer): Buffer {
  requireValid(Buffer.isBuffer(manifest) && manifest.length > 0 && manifest.length <= 64 * 1024,
    '请选择非空的 UTF-8 JSON 清单，大小上限为 64 KB');

  const entries: Array<[string,Buffer]> = [['manifest.json', manifest]];
  const spec = parseManifestBytes(manifest);
  requireValid(Object.hasOwn(spec,'publisher')===!!signPublisher && !(signDriver && signPublisher),'作者签名和清单必须匹配，禁止混用驱动签名');
  if (packageEntry(spec) === 'driver.cjs') requireValid(code && signDriver, '连接器需要 driver.cjs 及受信任的签名');
  if (code !== undefined) {
    const entry = packageEntry(spec);
    requireValid(entry, '该插件不允许包含代码入口');
    requireValid(Buffer.isBuffer(code) && code.length > 0 && code.length <= (entry === 'driver.cjs' ? MAX_DRIVER : 65536), entry + ' 为空或超过限制');
    entries.push([entry, code]);
  }
  if (panel !== undefined) {
    requireValid(Buffer.isBuffer(panel) && panel.length > 0 && panel.length <= 65536, 'panel.html 必须为 1 至 65536 字节');
    entries.push(['panel.html', panel]);
  }
  if(assets.size || Object.hasOwn(spec,'assets')){
    requireValid(panel && validAssetList(spec.assets) && spec.assets.length===assets.size,'面板资源清单或文件数量无效');
    for(const path of spec.assets){
      const data=assets.get(path);
      requireValid(data && validAssetContent(path,data),'面板资源缺失或无效');
      entries.push([path,data]);
    }
  }
  const checksums = Object.fromEntries(entries.map(([name, data]) => [
    name, createHash('sha256').update(data).digest('hex'),
  ]));
  const sums = Buffer.from(JSON.stringify(checksums));
  entries.push(['checksums.json', sums]);
  if (packageEntry(spec) === 'driver.cjs') entries.push(['signature.ed25519', signDriver!(sums)]);
  if(signPublisher)entries.push(['publisher.ed25519',signPublisher(sums)]);
  const records: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [filename, data] of entries) {
    const name = Buffer.from(filename);
    const packed = filename === 'driver.cjs' ? deflateRawSync(data) : data;
    // 仅压缩驱动。使用固定的 DOS 日期 1980-01-01，避免包摘要随时间或时区变化。
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(packed === data ? 0 : 8, 8);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4); // 两种记录共用从解压版本号到扩展字段长度的各字段。
    central.writeUInt32LE(offset, 42);
    records.push(local, name, packed);
    directory.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);

  const content = Buffer.concat([...records, index, end]);
  inspectToolPackage(content);
  return content;
}
