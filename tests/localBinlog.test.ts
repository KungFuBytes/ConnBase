import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { testCrypto } from './fixtures/testCrypto';
import { decodeBinlog, readLocalBinlog } from '../src/main/tools/localBinlog';

const frame = (type: number, data: Buffer = Buffer.alloc(0)) => ({type,data});
const magic = Buffer.from([0xfe,0x62,0x69,0x6e]);
const format = Buffer.alloc(57 + 41 + 1);
format.writeUInt16LE(4); format.write('8.4.0', 2);
format[56] = 19; format[57 + 18] = 8; format.fill(10, 57 + 29, 57 + 32);
format[format.length - 1] = 1;
const begin = frame(2,Buffer.concat([Buffer.alloc(14),Buffer.from('BEGIN')]));
const commit = frame(16, Buffer.from('ffffffffffffffff','hex'));
const stop = frame(3);
const table = frame(19, Buffer.from([
  1,0,0,0,0,0, 0,0, 1,100,0, 1,116,0, // table id 1: d.t
  2, 3,15, 2, 12,0, 2, // INT NOT NULL, VARCHAR(12)
  1,1,128, 3,1,45, 4,5,2,105,100,1,118, 8,1,0, // unsigned, UTF-8, names and PK
]));
const prefix = [1,0,0,0,0,0,1,0,2,0,2];
const rows = frame(30,Buffer.from([...prefix, 3, 2,255,255,255,255, 0,5,0,0,0, 0]));
const update = frame(31,Buffer.from([...prefix, 1,2, 0,5,0,0,0, 0,1,97]));
function log(...frames: ReturnType<typeof frame>[]) {
  const parts = [magic];
  let position = 4;
  for (const {type,data} of frames) {
    const bytes = Buffer.alloc(23 + data.length);
    bytes[4] = type;
    bytes.writeUInt32LE(bytes.length,9);
    bytes.writeUInt32LE(position += bytes.length,13);
    data.copy(bytes,19);
    bytes.writeUInt32LE(crc32(bytes.subarray(0,-4)),bytes.length - 4);
    parts.push(bytes);
  }
  return Buffer.concat(parts);
}
const read = (...events: ReturnType<typeof frame>[]) => decodeBinlog(log(frame(15,format), ...events), 'sample');

describe('host-only MySQL ROW file preview', () => {
  it('uses the event schema, marks signedness and distinguishes missing, NULL and empty text', async () => {
    const result = await read(begin,table,rows,table,update,commit,stop);
    expect(result).toMatchObject({events:8,rowEvents:2,missing:2});
    expect(result.rows).toHaveLength(3);
    expect(result.rows[0]).toMatchObject({
      database:'d',table:'t',ordinal:1,xid:'18446744073709551615',
      columns:[{type:'INT UNSIGNED',name:'id',primary:true},{type:'VARCHAR',name:'v'}],
      after:['4294967295',null],
    });
    expect(result.rows[1].after).toEqual(['5','""']);
    expect(result.rows[2].before).toStrictEqual(['5',undefined]);
    expect(result.rows[2].after).toStrictEqual([undefined,'"a"']);
  });

  it('requires fresh mappings, a verified format, complete statements and a closed transaction', async () => {
    await expect(read(begin,table,rows,rows,commit,stop)).rejects.toThrow(/表映射/);
    await expect(read(begin,table,update,stop)).rejects.toThrow(/事务未结束/);
    await expect(read(begin,table,rows,commit)).rejects.toThrow(/轮换/);
    await expect(read(begin,table,frame(30,rows.data.subarray(0,-1)),commit,stop)).rejects.toThrow(/截断/);
    await expect(read(begin,table,frame(31,Buffer.from([...prefix,0,0,0])),commit,stop)).rejects.toThrow(/没有可读取/);
    await expect(read(frame(40),stop)).rejects.toThrow(/压缩事务/);
    await expect(read(frame(39),stop)).rejects.toThrow(/部分 JSON/);
    await expect(read(frame(25),stop)).rejects.toThrow(/暂不支持事件/);
    await expect(decodeBinlog(log(stop),'sample')).rejects.toThrow(/格式事件/);
    const other = Buffer.from(format);
    other.write('5',2);
    await expect(decodeBinlog(log(frame(15,other),stop),'sample')).rejects.toThrow(/MySQL 8/);
    const unchecked = Buffer.from(format);
    unchecked[unchecked.length-1]=0;
    await expect(decodeBinlog(log(frame(15,unchecked),stop),'sample')).rejects.toThrow(/CRC32/);
    await expect(decodeBinlog(Buffer.from('not a binary log'),'sample')).rejects.toThrow(/未加密/);
  });

  it('counts non-row statements without exposing their SQL, and rejects invalid column layouts', async () => {
    const result = await read(frame(2,Buffer.concat([Buffer.alloc(14),Buffer.from('CREATE TABLE example (n INT)')])),stop);
    expect(result.otherQueries).toBe(1);
    expect(JSON.stringify(result)).not.toContain('example');
    const data=Buffer.from(table.data);
    data[15]=0;
    await expect(read(begin,frame(19,data),rows,commit,stop)).rejects.toThrow(/列类型/);
    await expect(read(begin,table,frame(30,Buffer.from([...prefix,3,1,0])),commit,stop)).rejects.toThrow(/非空列/);
    await expect(read(begin,table,frame(30,Buffer.from([...prefix,3,0,1,0,0,0,13])),commit,stop)).rejects.toThrow(/字段/);
  });

  it('verifies every CRC and rejects a truncated file without modifying bytes or disclosing its path',async () => {
    const dir = await mkdtemp(join(tmpdir(),'cb-rows-'));
    try {
      const path = join(dir,'test.000001');
      const bytes = log(frame(15,format),begin,table,rows,commit,stop);
      await writeFile(path,bytes);
      const preview = await readLocalBinlog(path);
      expect(preview.file).toBe('test.000001');
      expect(JSON.stringify(preview)).not.toContain(dir);
      await expect(decodeBinlog(bytes.subarray(0,-1),'sample')).rejects.toThrow(/截断/);
      bytes[bytes.length - 1] ^= 1;
      await writeFile(path,bytes);
      await expect(readLocalBinlog(path)).rejects.toThrow(/^位置 \d+ · CRC32 校验失败$/);
      expect(await readFile(path)).toEqual(bytes);
      await expect(readLocalBinlog(dir)).rejects.toThrow(/普通文件/);
      await expect(readLocalBinlog(join(dir,'missing'))).rejects.toThrow(/^未能读取或处理本地日志/);
    } finally { await rm(dir,{recursive:true,force:true}); }
  });

  it('limits work even for a single event and supports cancellation while parsing',async () => {
    const many = frame(30,Buffer.concat([Buffer.from([...prefix,2]),Buffer.alloc(10001,1)]));
    const bytes = log(frame(15,format),begin,table,many,commit,stop);
    let polls = 0;
    await expect(decodeBinlog(bytes,'sample',() => { if (++polls === 2) throw new Error('stop'); })).rejects.toThrow('stop');
    await expect(decodeBinlog(bytes,'sample')).rejects.toThrow(/1 万行/);
  });

  it('only accepts a user-selected native file from the main frame and discards stale results', async () => {
    const dir = await mkdtemp(join(tmpdir(),'cb-rows-ipc-'));
    const path = join(dir,'selected.000001');
    const callbacks = new Map<string,(...args: unknown[]) => unknown>();
    const showOpenDialog = vi.fn(async () => ({ canceled: false, filePaths: [path] }));
    vi.doMock('electron', () => ({
      app:{on:vi.fn()}, dialog:{showOpenDialog},
      ipcMain:{handle:(name:string, listener:(...args:unknown[]) => unknown) => callbacks.set(name,listener)},
    }));
    vi.useFakeTimers({toFake:['setInterval']});
    try {
      await writeFile(path,log(frame(15,format),begin,table,rows,commit,stop));
      const {registerToolHandlers} = await import('../src/main/ipc/toolHandlers');
      const owner = {isDestroyed:()=>false,webContents:{mainFrame:{}}} as unknown as BrowserWindow;
      const event = {sender:owner.webContents,senderFrame:owner.webContents.mainFrame};
      const registry = {plugins:{attach:vi.fn()},requireIdle:vi.fn()} as unknown as ConnectionRegistry;
      const {shutdown} = registerToolHandlers(()=>owner,dir,registry,'light',testCrypto(dir));
      const open = callbacks.get('binlog:local')!;
      expect(() => open({...event,senderFrame:{}},'id')).toThrow(/权限/);
      await expect(open(event,'id',path)).rejects.toThrow(/无效/);
      await expect(open(event,path)).rejects.toThrow(/无效/);
      expect(showOpenDialog).not.toHaveBeenCalled();
      await expect(open(event,'id')).resolves.toMatchObject({file:'selected.000001',rowEvents:1});
      const job = open(event,'id');
      callbacks.get('binlog:localCancel')!(event,'id');
      await expect(job).resolves.toBeNull();
      const stale = open(event,'id');
      shutdown();
      await expect(stale).rejects.toThrow(/工作空间/);
    } finally {
      vi.useRealTimers(); vi.doUnmock('electron');
      await rm(dir,{recursive:true,force:true});
    }
  });
});
