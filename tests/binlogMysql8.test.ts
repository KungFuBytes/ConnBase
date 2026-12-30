import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import mysql, { type ConnectionOptions, type RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { BinlogPlugin } from '../plugins/workbenches/data/src/main/plugins/binlogPlugin';
import { listBinlogs, readBinlog } from '../plugins/workbenches/data/src/main/tools/binlog';
import { readLocalBinlog } from '../plugins/workbenches/data/src/main/tools/localBinlog';
import { LocalBinlogFiles } from '../plugins/workbenches/data/src/main/tools/localBinlogFiles';
import { redactedBinlogReport } from '../plugins/workbenches/data/src/main/tools/binlogRange';
import type { BinlogEvent } from '../src/shared/types/binlog';
import type { ConnectionConfig } from '../src/shared/types/connection';
import { attachTestDriver } from './fixtures/connector';
import { installBinlogTool } from './fixtures/binlogTool';

const home = process.env.CONNBASE_TEST_MYSQL_HOME;
type Isolated = {
  options:ConnectionOptions;
  reader:ConnectionOptions;
  limited:ConnectionOptions;
  listing:ConnectionOptions;
  dataDir:string;
  caPath:string;
  close:()=>Promise<void>;
};

// This suite provisions its own temporary server. Never accept database addresses or credentials.
describe.skipIf(!home)('Binlog • isolated MySQL 8',()=>{
  it('verifies a rotated file over 32 MiB with one transaction crossing row and text windows', async () => {
    const fixturePath = './fixtures/isolatedMysql.mjs';
    const {startIsolatedMysql} = await import(fixturePath);
    const fixture: Isolated = await startIsolatedMysql({});
    let writer: mysql.Connection | undefined;
    try {
      writer = await mysql.createConnection(fixture.options);
      await writer.query('CREATE TABLE ledger (id INT PRIMARY KEY, note TEXT NOT NULL) ENGINE=InnoDB');
      await writer.query('FLUSH BINARY LOGS');
      const name = (await writer.query<RowDataPacket[]>('SHOW BINARY LOGS'))[0].at(-1)!.Log_name;
      await writer.beginTransaction();
      for (let offset = 0; offset < 12000; offset += 1000) {
        const tuples = Array.from({ length: 1000 }, (_, i) => '(' + (offset + i + 1) + ",REPEAT('z',3072))");
        await writer.query('INSERT INTO ledger VALUES ' + tuples.join(','));
      }
      await writer.commit();
      await writer.query('DELETE FROM ledger WHERE id=1');
      await writer.query('FLUSH BINARY LOGS');
      const files = new LocalBinlogFiles(() => fixture);
      const first = (await files.open('first', async () => join(fixture.dataDir, name)))!;
      expect(first.size).toBeGreaterThan(32 * 1024 * 1024);
      expect(first.totalRows).toBe(12001);
      expect(first.rows.length).toBeLessThan(10000);
      expect(first.transactions).toHaveLength(2);
      expect(first.transactions[0]).toMatchObject({firstRow:0, rows:12000, counts:{INSERT:12000}});
      expect(first.transactions[1]).toMatchObject({firstRow:12000, rows:1, counts:{DELETE:1}});
      expect(first.transactions[0].end).toBeLessThanOrEqual(first.transactions[1].start);
      const tail = (await files.page('tail', first.token, 11999))!;
      expect(tail.transactions).toEqual(first.transactions);
      expect(tail.rows.map(row => row.transaction)).toEqual([0,1]);
      expect(tail.rows[0].after?.[0]).toBe('12000');
      expect(tail.rows[1].before?.[0]).toBe('1');
      files.close(first.token);
      console.log('MySQL ROW large transaction:', first.size, 'bytes,', first.rowEvents, 'row events,',
        first.totalRows, 'changes,', first.rows.length, 'in first window');
    } finally {
      await writer?.end().catch(() => {});
      await fixture.close();
    }
  }, 180000);

  it('detects information that is absent even from a raw MINIMAL row image',async()=>{
    const fixturePath = './fixtures/isolatedMysql.mjs';
    const {startIsolatedMysql} = await import(fixturePath);
    const fixture:Isolated = await startIsolatedMysql({rowImage:'MINIMAL'});
    let writer:mysql.Connection|undefined;
    try {
      writer=await mysql.createConnection(fixture.options);
      const [[settings]]=await writer.query<RowDataPacket[]>('SELECT @@binlog_row_image AS img');
      expect(settings.img).toBe('MINIMAL');
      await writer.query('CREATE TABLE orders (id INT PRIMARY KEY, name VARCHAR(40), count INT) ENGINE=InnoDB');
      await writer.query("INSERT INTO orders VALUES (1,'before-image',37)");
      await writer.query('FLUSH BINARY LOGS');
      const file=(await writer.query<RowDataPacket[]>('SHOW BINARY LOGS'))[0].at(-1)!.Log_name;
      await writer.query("UPDATE orders SET name='after-image' WHERE id=1");
      await writer.query('FLUSH BINARY LOGS');
      const binary=join(home!,'bin',process.platform==='win32'?'mysqlbinlog.exe':'mysqlbinlog');
      const {stdout}=await promisify(execFile)(binary,[
        '--no-defaults','--base64-output=DECODE-ROWS','-vv',join(fixture.dataDir,file),
      ],{windowsHide:true});
      expect(/### WHERE[\s\S]*?@1=1[\s\S]*?### SET[\s\S]*?@2='after-image'/.test(stdout)).toBe(true);
      expect(stdout.includes('before-image')).toBe(false);
      expect(stdout.includes('@3=')).toBe(false);
      const preview=await readLocalBinlog(join(fixture.dataDir,file));
      expect(preview.file).toBe(file);
      expect(preview.rows).toHaveLength(1);
      expect(preview.rows[0]).toMatchObject({
        database:'shop',table:'orders',operation:'UPDATE',ordinal:1,
        before:['1',undefined,undefined],after:[undefined,'"after-image"',undefined],
      });
      expect(preview.missing).toBe(4);
      console.log('MySQL ROW MINIMAL identifies record by primary key; previous name and unchanged count absent');
    } finally {
      await writer?.end().catch(()=>{});
      await fixture.close();
    }
  },180000);

  it('reports disabled logging separately from a missing grant and keeps SQL available',async()=>{
    const fixturePath = './fixtures/isolatedMysql.mjs';
    const {startIsolatedMysql} = await import(fixturePath);
    const fixture:Isolated = await startIsolatedMysql({logging:false,binlogTls:true});
    const registry = new ConnectionRegistry();
    const id = 'no-logging';
    try {
      const plugin=attachTestDriver(registry,'mysql');
      const {analyzer,tools}=await installBinlogTool();
      const host=new BinlogPlugin(registry,tools);
      const {port,user,password}=fixture.reader;
      expect((await registry.connect({
        id,name:'Loopback',type:'mysql',env:'local',readOnly:true,host:'127.0.0.1',port:port!,username:user,password,
        database:'shop',...plugin,ssh:{enabled:false,host:'',username:'',port:22,authMethod:'password'},
        ssl:{enabled:true,rejectUnauthorized:true,caPath:fixture.caPath},createdAt:'',updatedAt:'',
      })).status).toBe('connected');
      await expect(host.check(id,analyzer)).resolves.toMatchObject({
        ok:false,stage:'logging',hint:expect.stringContaining('log_bin'),
      });
      expect((await registry.getSqlAdapter(id).ping()).version).toContain('MySQL');
    } finally {
      await registry.disconnect(id).catch(()=>{});
      await fixture.close();
    }
  },180000);

  it('verifies real ROW events, rotation, reconnect, limited account and FULL before/after values',async()=>{
    const fixturePath = './fixtures/isolatedMysql.mjs';
    const {startIsolatedMysql} = await import(fixturePath);
    const fixture:Isolated = await startIsolatedMysql({binlogTls:true});
    const registry = new ConnectionRegistry();
    let writer:mysql.Connection|undefined;
    try {
      writer=await mysql.createConnection(fixture.options);
      const [[settings]]=await writer.query<RowDataPacket[]>('SELECT VERSION() AS v, @@binlog_format AS fmt, @@binlog_row_image AS img');
      expect(settings).toMatchObject({fmt:'ROW',img:'FULL'});
      const plugin=attachTestDriver(registry,'mysql');
      const config=(user:ConnectionOptions):ConnectionConfig=>({
        id:'loopback',name:'Loopback',type:'mysql',env:'local',readOnly:true,
        host:'127.0.0.1',port:user.port!,username:user.user,password:user.password,database:'shop',...plugin,
        ssh:{enabled:false,host:'',username:'',port:22,authMethod:'password'},ssl:{enabled:true,rejectUnauthorized:true,caPath:fixture.caPath},
        createdAt:'',updatedAt:'',
      });
      const connectionId='loopback';
      const {analyzer,tools}=await installBinlogTool();
      const host=new BinlogPlugin(registry,tools);
      expect((await registry.connect(config(fixture.limited))).status).toBe('connected');
      await expect(host.check(connectionId,analyzer)).resolves.toMatchObject({
        ok:false,stage:'access',hint:expect.stringContaining('REPLICATION CLIENT'),
      });
      await expect(listBinlogs(registry,connectionId)).rejects.toThrow('REPLICATION CLIENT');
      expect((await registry.getSqlAdapter(connectionId).ping()).version).toContain('MySQL');
      await registry.disconnect(connectionId);
      await expect(host.check(connectionId,analyzer)).resolves.toMatchObject({ok:false,stage:'connection'});
      expect((await registry.connect(config(fixture.listing))).status).toBe('connected');
      expect((await listBinlogs(registry,connectionId)).length).toBeGreaterThan(0);
      await expect(host.check(connectionId,analyzer)).resolves.toMatchObject({
        ok:false,stage:'access',hint:expect.stringContaining('REPLICATION SLAVE'),
      });
      await registry.disconnect(connectionId);
      expect((await registry.connect(config(fixture.reader))).status).toBe('connected');
      await expect(host.check(connectionId,analyzer)).resolves.toMatchObject({ok:true});
      for (const name of ['orders','refunds'])
        await writer.query('CREATE TABLE '+name+' (id INT PRIMARY KEY, item VARCHAR(40) NOT NULL) ENGINE=InnoDB');
      await writer.query('FLUSH BINARY LOGS');
      const initial=(await host.files(connectionId,analyzer)).at(-1)!;
      await writer.beginTransaction();
      await writer.query("INSERT INTO orders VALUES(1,'apple'),(2,'litchi'),(3,'plum')");
      await writer.query("INSERT INTO refunds VALUES(1,'apple')");
      await writer.query("UPDATE orders SET item='apricot' WHERE id=1");
      await writer.query("UPDATE refunds SET item='apricot' WHERE id=1");
      await writer.query("UPDATE orders SET item='cherry' WHERE id=3");
      await writer.query("DELETE FROM refunds WHERE id=1");
      await writer.query("DELETE FROM orders WHERE id IN (2,3)");
      await writer.commit();
      await writer.beginTransaction();
      await writer.query("DELETE FROM orders WHERE id=1");
      await writer.rollback();
      const end=(await host.files(connectionId,analyzer)).at(-1)!;
      expect(end.name).toBe(initial.name);
      await writer.query('FLUSH BINARY LOGS');
      const rotated=await host.files(connectionId,analyzer);
      expect(rotated.at(-1)!.name).not.toBe(initial.name);
      const file=initial.name;
      const request={connectionId,file,position:initial.size,limit:500};
      const whole=(await readBinlog(registry,request)).events.filter(e=>e.position<end.size);
      const changes=whole.filter(e=>e.operation);
      expect(changes.map(e=>[e.database,e.table,e.operation])).toEqual([
        ['shop','orders','INSERT'],['shop','refunds','INSERT'],['shop','orders','UPDATE'],
        ['shop','refunds','UPDATE'],['shop','orders','UPDATE'],['shop','refunds','DELETE'],['shop','orders','DELETE'],
      ]);
      const individual:BinlogEvent[]=[];
      let position:number|null=initial.size;
      while(position!==null && position<end.size) {
        const page=await readBinlog(registry,{...request,position,limit:1});
        expect(page.events).toHaveLength(1);
        expect(page.nextPosition===null || page.nextPosition>position).toBe(true);
        individual.push(...page.events);
        position=page.nextPosition;
      }
      expect(individual).toEqual(whole);
      for (const limit of [1,2,5,500]) {
        const report=await host.scan({...request,requestId:randomUUID(),limit,maxEvents:500,endPosition:end.size},analyzer);
        expect(report).toMatchObject({
          status:'complete',coveredUntil:end.size,scanned:whole.length,matched:whole.length,
          counts:{INSERT:2,UPDATE:3,DELETE:2},
        });
        expect(report.groups.find(g=>g.table==='orders' && g.operation==='UPDATE')).toMatchObject({
          count:2,confirmedEvents:2,pendingEvents:0,firstPosition:changes[2].position,lastPosition:changes[4].position,
        });
        expect(redactedBinlogReport(report)).not.toMatch(/shop|orders|refunds|apple|apricot|cherry|COMMIT|table_id/);
      }
      await registry.disconnect(connectionId);
      expect((await registry.connect(config(fixture.reader))).status).toBe('connected');
      const jump=await readBinlog(registry,{...request,position:changes[0].position,limit:1});
      expect(jump.events[0].operation).toBe('INSERT');
      expect(jump.events[0].table).toBeUndefined();
      const replay=await readBinlog(registry,request);
      expect(replay.events.filter(e=>e.position<end.size)).toEqual(whole);
      expect(changes.some(e=>/apple|apricot/.test(e.info))).toBe(false);
      const preview=await readLocalBinlog(join(fixture.dataDir,file));
      expect(preview).toMatchObject({file,events:whole.length+3,rowEvents:7,missing:0});
      expect(preview.rows.map(row=>row.position)).toEqual(
        [0,0,0,1,2,3,4,5,6,6].map(index=>changes[index].position));
      expect(preview.rows[2]).toMatchObject({
        database:'shop',table:'orders',operation:'INSERT',ordinal:3,after:['3','"plum"'],
      });
      expect(preview.rows[4]).toMatchObject({
        endPosition:changes[2].endPosition,before:['1','"apple"'],after:['1','"apricot"'],
      });
      expect(preview.rows.at(-1)).toMatchObject({operation:'DELETE',before:['3','"cherry"']});
      expect(new Set(preview.rows.map(row=>row.xid)).size).toBe(1);
      expect(preview.rows[0].xid).toMatch(/^\d+$/);
      await writer.query('CREATE TABLE typed (id BIGINT UNSIGNED PRIMARY KEY, label VARCHAR(30), qty MEDIUMINT, amount DECIMAL(9,2), memo TEXT, bytes BLOB, dt DATETIME(3), recorded TIMESTAMP(6), dayValue DATE, y YEAR, tags SET("a","b"), statusValue ENUM("a","b"), flag BIT(5), ratio DOUBLE, payload JSON) ENGINE=InnoDB');
      await writer.query("SET time_zone='+00:00'");
      await writer.query('FLUSH BINARY LOGS');
      const types=(await host.files(connectionId,analyzer)).at(-1)!;
      await writer.query("INSERT INTO typed VALUES (18446744073709551615,'桃子',-17,-123.45,NULL,0x00ff,'2025-03-24 01:02:03.456','2025-03-24 01:02:03.456789','2025-03-24',2025,'b','a',b'10010',5.25,JSON_OBJECT('a',1))");
      await writer.query("UPDATE typed SET label='',memo='NULL',amount=12.30");
      await writer.query('FLUSH BINARY LOGS');
      const typed=await readLocalBinlog(join(fixture.dataDir,types.name));
      expect(typed.rows[0].after).toEqual([
        '18446744073709551615','"桃子"','-17','-123.45',null,'0x00ff',
        '2025-03-24 01:02:03.456','2025-03-24 01:02:03.456789 UTC','2025-03-24','2025','0x02','1','0x12','5.25',expect.stringMatching(/^0x/),
      ]);
      expect(typed.rows[1].after?.slice(1,5)).toEqual(['""','-17','12.30','"NULL"']);
      const binary=join(home!,'bin',process.platform==='win32'?'mysqlbinlog.exe':'mysqlbinlog');
      const {stdout}=await promisify(execFile)(binary,[
        '--no-defaults','--base64-output=DECODE-ROWS','-vv',join(fixture.dataDir,file),
      ],{windowsHide:true});
      expect((stdout.match(/### INSERT INTO .shop.\..orders./g)??[]).length).toBe(3);
      expect(/### UPDATE .shop.\..orders.\s+### WHERE[\s\S]*?@2='apple'[\s\S]*?### SET[\s\S]*?@2='apricot'/.test(stdout)).toBe(true);
      console.log('MySQL',settings.v,settings.fmt,settings.img,'events',whole.length,
        'DML events',changes.length,'orders insert events=1, decoded rows=3, before/after verified');
    } finally {
      await writer?.end().catch(()=>{});
      await registry.disconnectAll();
      await fixture.close();
    }
  },180000);
});
