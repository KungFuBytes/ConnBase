import { createRequire } from 'node:module';
import type { RowDataPacket } from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import type { createAdapter } from '../plugins/connectors/mysql';
import { BinlogPlugin } from '../plugins/workbenches/data/src/main/plugins/binlogPlugin';
import { redactedBinlogReport } from '../plugins/workbenches/data/src/main/tools/binlogRange';
import { listBinlogs, readBinlog } from '../plugins/workbenches/data/src/main/tools/binlog';
import type { BinlogScanProgress, BinlogScanRequest } from '../src/shared/types/binlog';
import type { LocalTool } from '../src/shared/types/localTools';
import { attachTestDriver } from './fixtures/connector';
import { installBinlogTool } from './fixtures/binlogTool';
import type { LocalToolStore } from '../src/main/tools/localTools';

type MysqlAdapter = ReturnType<typeof createAdapter>;
const file = 'mysql-bin.000001';
const connectionId = 'safe-loopback';
const request: BinlogScanRequest = {
  file, connectionId, position:4, endPosition:606, limit:1, maxEvents:500, requestId:'scan-test',
};
const filter: LocalTool = {
  minAppVersion:'2.0.0-beta.4',
  id:'tools.updates', version:'1.0.0', enabled:true, name:'Updates', author:'Tests',
  description:'Test range filter', filter:{table:'orders',operation:'UPDATE'},
};
const { startBinlogServer } = createRequire(import.meta.url)('./fixtures/mysql-binlog.cjs');

describe('Binlog range via the actual mysql2 and plugin host', () => {
  let server: {port:number; close():Promise<void>};
  let registry:ConnectionRegistry;
  let plugin:BinlogPlugin;
  let analyzer:LocalTool;
  let tools:LocalToolStore;
  let installed:LocalTool[];
  beforeEach(async () => {
    registry = new ConnectionRegistry();
    server = await startBinlogServer();
    const state = await registry.connect({
      ...attachTestDriver(registry,'mysql'), id:connectionId, type:'mysql', name:'Fixture', env:'dev',
      host:'127.0.0.1', port:server.port, username:'demo', password:'demo', readOnly:true, createdAt:'',updatedAt:'',
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true},
    });
    expect(state.status).toBe('connected');
    ({analyzer,tools} = await installBinlogTool());
    installed = [analyzer, filter];
    plugin = new BinlogPlugin(registry, {list:()=>installed, scriptSource:tool=>tools.scriptSource(tool)});
  });
  afterEach(async()=>{
    vi.restoreAllMocks();
    await registry.disconnectAll();
    await server.close();
  });

  it('counts each event once across single-event pages and supports jumping back to its source', async()=>{
    const progress:BinlogScanProgress[]=[];
    const report=await plugin.scan(request,analyzer,p=>progress.push(p));
    expect(report).toMatchObject({status:'complete',scanned:9,matched:9,coveredUntil:606,counts:{INSERT:1,UPDATE:1,DELETE:1}});
    expect(report.groups.map(g => g.confirmedEvents)).toEqual([1,1,1]);
    expect(progress.map(p=>p.scanned)).toEqual([1,2,3,4,5,6,7,8,9]);
    expect(report.groups.map(g=>[g.database,g.table,g.operation,g.count,g.firstPosition,g.lastPosition])).toEqual([
      ['shop','orders','INSERT',1,249,249],['shop','orders','UPDATE',1,368,368],['shop','orders','DELETE',1,510,510],
    ]);
    expect(JSON.stringify(report)).not.toMatch(/BEGIN|COMMIT|table_id|secret/);
    const whole=await readBinlog(registry,{...request,limit:100});
    expect(report.groups.map(g=>g.firstPosition)).toEqual(whole.events.filter(e=>e.operation).map(e=>e.position));
    await listBinlogs(registry,connectionId);
    const jump = await plugin.scan({...request,position:249,endPosition:314},analyzer);
    expect(jump.groups[0]).toMatchObject({operation:'INSERT',count:1});
    expect(jump.groups[0]).toMatchObject({confirmedEvents:0,pendingEvents:0});
    expect(jump.groups[0].table).toBeUndefined();
    const known=await plugin.scan({...request,position:314,endPosition:456},analyzer);
    expect(known.groups).toMatchObject([{operation:'UPDATE',table:'orders',firstPosition:368}]);
  });

  it('honours an exclusive end position even when the server returns a longer final page',async()=>{
    const report=await plugin.scan({...request,limit:500,endPosition:368},analyzer);
    expect(report).toMatchObject({status:'complete',scanned:5,matched:5,coveredUntil:368,counts:{INSERT:1,UPDATE:0,DELETE:0}});
    expect(report.groups[0]).toMatchObject({confirmedEvents:0,pendingEvents:1,pendingFrom:124});
    const cutCommit = await plugin.scan({...request,limit:1,endPosition:600},analyzer);
    expect(cutCommit.groups.map(g => [g.confirmedEvents, g.pendingEvents, g.pendingFrom]))
      .toEqual([[0,1,124],[0,1,124],[0,1,124]]);
    expect(JSON.parse(redactedBinlogReport(cutCommit)).groups[0])
      .toMatchObject({confirmedEvents:0,pendingEvents:1,pendingFrom:124,unknownEvents:0});
    const filtered=await plugin.scan({...request,limit:2},filter);
    expect(filtered).toMatchObject({status:'complete',scanned:9,matched:1,groups:[{operation:'UPDATE',firstPosition:368}]});
    expect(filtered.groups[0]).toMatchObject({confirmedEvents:1,pendingEvents:0});
    expect(filtered.groups).toHaveLength(1);
  });

  it('returns only confirmed coverage on cancellation, limits or rotation and supports retry',async()=>{
    const cancelled=await plugin.scan(request,analyzer,p=>{ if(p.scanned===4)plugin.cancel(p.requestId); });
    expect(cancelled).toMatchObject({status:'cancelled',scanned:4,coveredUntil:314,counts:{INSERT:1,UPDATE:0,DELETE:0}});
    expect(cancelled.groups[0]).toMatchObject({confirmedEvents:0,pendingEvents:1,pendingFrom:124});
    const limited=await plugin.scan({...request,limit:500,maxEvents:3},analyzer);
    expect(limited).toMatchObject({status:'limit',scanned:3,coveredUntil:249});
    const adapter=registry.getSession(connectionId).adapter as MysqlAdapter;
    const expired=await plugin.scan(request,analyzer,p=>{
      if(p.scanned===4)
        vi.spyOn(adapter,'showBinlogEvents')
          .mockRejectedValueOnce({errno:1373,message:'secret'});
    });
    expect(expired).toMatchObject({status:'expired',scanned:4,coveredUntil:314});
    expect(JSON.stringify(expired)).not.toContain('secret');
    expect((await plugin.scan(request,analyzer)).status).toBe('complete');
  });

  it('discards a scan on revocation and refuses uninstalled tools',async()=>{
    await expect(plugin.scan(request,analyzer,()=>{installed=[filter];})).rejects.toThrow(/卸载|停用|更换/);
    await expect(plugin.scan(request,analyzer)).rejects.toThrow(/卸载|停用|更换/);
  });

  it('rejects invalid bounds and duplicate jobs before issuing unsafe reads',async()=>{
    for (const bad of [{position:3},{endPosition:4},{endPosition:607},{maxEvents:-1},{limit:501},{maxEvents:50001},{requestId:''}])
      await expect(plugin.scan({...request,...bad},analyzer)).rejects.toThrow();
    const job=plugin.scan(request,analyzer);
    await expect(plugin.scan(request,analyzer)).rejects.toThrow(/扫描/);
    await job;
  });

  it('bounds a 50,001-event log to 100 pages and retains only the aggregate',async()=>{
    const adapter=registry.getSession(connectionId).adapter as MysqlAdapter;
    const endPosition=4+50001*64;
    vi.spyOn(adapter,'showBinaryLogs').mockResolvedValue([{Log_name:file,File_size:endPosition}] as RowDataPacket[]);
    const read=vi.spyOn(adapter,'showBinlogEvents').mockImplementation(async(_file,from,size)=>
      Array.from({length:size},(_,index)=>({
        Pos:from+index*64,End_log_pos:from+(index+1)*64,Server_id:7,Log_name:file,
        Event_type:'Write_rows',Info:'table_id: 5 flags: STMT_END_F',
      })) as RowDataPacket[]);
    const report=await plugin.scan({...request,limit:500,maxEvents:50000,endPosition},analyzer);
    expect(read).toHaveBeenCalledTimes(100);
    expect(report).toMatchObject({status:'limit',scanned:50000,matched:50000,coveredUntil:endPosition-64,counts:{INSERT:50000}});
    expect(report.groups).toHaveLength(1);
    expect(JSON.stringify(report).length).toBeLessThan(1024);
  });

  it('stops before issuing another query if cancelled while waiting on an availability check',async()=>{
    const adapter=registry.getSession(connectionId).adapter as MysqlAdapter;
    const read=vi.spyOn(adapter,'showBinlogEvents');
    let checkingNextPage=false;
    const gated=new BinlogPlugin(registry,{
      scriptSource:tool=>tools.scriptSource(tool),
      list:()=>{
        if(checkingNextPage)gated.cancel(request.requestId);
        return [analyzer];
      },
    });
    const report=await gated.scan(request,analyzer,()=>{checkingNextPage=true;});
    expect(report).toMatchObject({status:'cancelled',scanned:1,coveredUntil:124});
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not claim unobserved coverage on gaps or absent data',async()=>{
    const adapter=registry.getSession(connectionId).adapter as MysqlAdapter;
    const read=vi.spyOn(adapter,'showBinlogEvents');
    read.mockResolvedValueOnce([] as RowDataPacket[]);
    expect(await plugin.scan(request,analyzer)).toMatchObject({status:'expired',coveredUntil:4,scanned:0});
    read.mockResolvedValueOnce([4,104].map(Pos=>({
      Pos,End_log_pos:Pos+50,Server_id:7,Log_name:file,Event_type:'Format_desc',Info:'',
    })) as RowDataPacket[]);
    await expect(plugin.scan(request,analyzer)).rejects.toThrow(/不连续|顺序异常/);
  });

  it('applies the time budget between verified pages and bounds concurrent scans',async()=>{
    const adapter=registry.getSession(connectionId).adapter as MysqlAdapter;
    const read=vi.spyOn(adapter,'showBinlogEvents');
    const now=vi.spyOn(performance,'now').mockReturnValue(0);
    const timed=await plugin.scan(request,analyzer,()=>{now.mockReturnValue(300_001);});
    expect(timed).toMatchObject({status:'limit',coveredUntil:124,scanned:1});
    expect(timed.error).toContain('5 分钟');
    expect(read).toHaveBeenCalledTimes(1);
    now.mockRestore();
    const one=plugin.scan(request,analyzer);
    const two=plugin.scan({...request,requestId:'two'},analyzer);
    await expect(plugin.scan({...request,requestId:'three'},analyzer)).rejects.toThrow(/已有扫描/);
    plugin.cancelAll();
    expect((await Promise.all([one,two])).map(r=>r.status)).toEqual(['cancelled','cancelled']);
  });

  it('exports only bounded numeric fields, generated aliases and known enums',async()=>{
    const report=await plugin.scan(request,analyzer);
    const json=redactedBinlogReport({...report,error:'secret sql'});
    expect(json).not.toMatch(/shop|orders|mysql-bin|safe-loopback|secret|sql|table_id|demo/i);
    const safe=JSON.parse(json);
    expect(safe.groups.map((g:{object:string})=>g.object)).toEqual(['对象 1','对象 1','对象 1']);
    expect(safe.groups[1]).toMatchObject({count:1,operation:'UPDATE',firstPosition:368});
    const forged=structuredClone(report);
    Object.assign(forged.groups[0],{operation:'secret'});
    expect(()=>redactedBinlogReport(forged)).toThrow();
  });
});
