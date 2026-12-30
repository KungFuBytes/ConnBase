import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';

// ZIP STORE fixture with data descriptors, matching the server acceptance tests.
export function fixturePackage(spec: Record<string, unknown>, script?: Buffer, readme?: Buffer, extra: Record<string, Buffer> = {}) {
  const files = new Map<string, Buffer>([['manifest.json', Buffer.from(JSON.stringify(spec))]]);
  if (script) files.set('index.mjs', script);
  if (readme) files.set('README.md', readme);
  for (const [name, data] of Object.entries(extra)) files.set(name, data);
  const sums = Object.fromEntries([...files].map(([name, data]) => [name, createHash('sha256').update(data).digest('hex')]));
  files.set('checksums.json', Buffer.from(JSON.stringify(sums)));
  const records: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [path, body] of files) {
    const name = Buffer.from(path);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(8, 6);
    header.writeUInt16LE(name.length, 26);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50);
    descriptor.writeUInt32LE(crc32(body), 4);
    descriptor.writeUInt32LE(body.length, 8);
    descriptor.writeUInt32LE(body.length, 12);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    header.copy(central, 6, 4);
    descriptor.copy(central, 16, 4);
    central.writeUInt32LE(offset, 42);
    records.push(header, name, body, descriptor);
    directory.push(central, name);
    offset += header.length + name.length + body.length + descriptor.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, ...directory, end]);
}

export const scriptManifest = {
  schemaVersion: '1.3', minAppVersion: '2.0.0-beta.4', kind: 'tool', id: 'demo.script', name: '本机脚本',
  version: '1.0.0', description: '示例脚本',
  extension: { runtime: { type: 'binlog', entry: 'index.mjs' }, ui: false, ai: false },
  targets: ['mysql'], permissions: ['binlog:read:mysql'],
};
export const textProfile = { targets: [], permissions: [], extension: {
  runtime: { type: 'quickjs', entry: 'index.mjs' }, ui: false, ai: false,
} };
export const code = Buffer.from("export function run() { return { type: 'text', text: '仅保留在主进程' }; }\n");

export const steps = [{ id: 'demo.first', version: '1.0.0' }, { id: 'demo.last', version: '1.2.0-pre.1' }];
export const runtimes = {
  quickjs: { type: 'quickjs', entry: 'index.mjs' },
  wasm: { type: 'wasm', entry: 'index.wasm' },
  protocol: { type: 'protocol', entry: 'index.mjs', defaultPort: 4321, tls: true },
  pipeline: { type: 'pipeline', steps },
  stdio: { type: 'stdio', service: 'demo.service', protocolVersion:1 },
} as const;
export const extensionBase = {
  schemaVersion: '1.3', minAppVersion: '2.0.0-beta.4', id: 'demo.extension', version: '1.0.0', name: '插件', description: '校验 CBP 1.3', targets: [],
};
export const extensionExamples = [
  { ...extensionBase, kind: 'tool', permissions: ['ui:panel', 'ai:tool'], extension: { runtime: runtimes.quickjs, ui: true, ai: true } },
  { ...extensionBase, kind: 'tool', permissions: [], extension: { runtime: runtimes.wasm, ui: false, ai: false } },
  { ...extensionBase, kind: 'connector', permissions: ['network:connection'], extension: { runtime: runtimes.protocol, ui: false, ai: false } },
  { ...extensionBase, kind: 'tool', permissions: ['ai:tool'], extension: { runtime: runtimes.pipeline, ui: false, ai: true } },
  { ...extensionBase, kind: 'tool', permissions: ['process:local', 'ui:panel'], extension: { runtime: runtimes.stdio, ui: true, ai: false } },
];
