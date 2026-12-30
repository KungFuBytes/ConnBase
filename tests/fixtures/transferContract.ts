import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import { ConnectionRegistry } from '../../src/main/drivers/registry';
import { IoJobs } from '../../src/main/io/jobs';
import { TableTransfers } from '../../plugins/workbenches/data/src/main/io/transfer';
import { checkTransferBatch } from './transferBatchContract';
import { checkTransferMerge } from './transferMergeContract';
import { exportDatasetToFile } from '../../plugins/workbenches/data/src/main/io/importExport';
import type { ConnectionConfig } from '../../src/shared/types/connection';
import type { TransferRequest, IoProgress } from '../../src/shared/types/transfer';
import { signedDriver } from './connector';
import { driverPath } from './workbenchContract';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { openProfile } from '../../src/cli/profile';

// Exercise actual signed drivers in both directions. No user profile or saved connections.
export async function checkTransfers(remote: ConnectionConfig, directory: string) {
  const registry = new ConnectionRegistry();
  const drivers = [...new Set([remote.type,'sqlite'])].map(signedDriver);
  registry.plugins.attach({
    list:()=>drivers.map(d=>d.item),
    driverSource:tool=>drivers.find(d=>d.item.id===tool.id)!.source(),
  });
  const other: ConnectionConfig = {
    id:'destination',name:'temp',env:'prod',type:'sqlite',filePath:join(directory,'destination.sqlite'),
    host:'',port:0,connectorSource:'local',connectorId:drivers.at(-1)!.item.id,createdAt:'',updatedAt:'',
    ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true},
  };
  const source = {connectionId:remote.id,database:remote.type==='sqlite'?'main':remote.database!,table:'cb_transfer_a'};
  const target = {connectionId:other.id,database:'main',table:'cb_transfer_b'};
  const mapping = [{source:'id',target:'k'},{source:'code',target:'label'}];
  const query = async (on: typeof source,sql:string) => {
    const result = await registry.getSqlAdapter(on.connectionId).executeQuery(sql,on.database);
    expect(result.hasError,result.results.find(r=>r.error)?.error).toBe(false);
    return result.results.at(-1)!.rows;
  };
  const jobs = new IoJobs();
  const transfers = new TableTransfers(registry);
  const events:IoProgress[]=[];
  let cancel = false;
  const owner = Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:(_topic:string,event:IoProgress)=>{
    events.push(event);
    if(cancel && event.rows>=128) jobs.cancel(owner,event.requestId);
  }}) as unknown as WebContents;
  const run = (req:TransferRequest) => jobs.run(owner,req.requestId,job=>transfers.run(owner,req,job));
  const preview = () => run({requestId:randomUUID(),action:'preview',mode:'append',source,target,mapping});
  const apply = (token:string,confirmTable=target.table) => run({requestId:randomUUID(),action:'apply',token,confirmTable});
  const readTarget = () => query(target,'SELECT * FROM cb_transfer_b ORDER BY k');
  try {
    for (const c of [remote,other]) {
      const status=await registry.connect(c);
      expect(status.status,status.error).toBe('connected');
      expect(registry.getSqlAdapter(c.id).capabilities?.['sql.verified-merge'],c.type).toBeTypeOf('function');
    }
    await query(source,'CREATE TABLE cb_transfer_a (id INT PRIMARY KEY, code VARCHAR(50))');
    const count=310;
    const values = Array.from({length:count},(_,i)=>'('+(i+1)+','+(i===2?'NULL':"'00"+i+"''文'")+')');
    await query(source,'INSERT INTO cb_transfer_a VALUES '+values.join(','));
    if(remote.type!=='sqlite'){
      const packagePath=resolve(driverPath(remote.type));
      const passwordEnv='CONNBASE_DB_'+randomUUID().replace(/-/g,'').toUpperCase();
      const file=join(directory,'read-only.json');
      await writeFile(file,JSON.stringify({schemaVersion:3,webGrants:[],connections:[{
        id:'fixture',driver:remote.type,package:packagePath,sha256:createHash('sha256').update(await readFile(packagePath)).digest('hex'),
        host:remote.host,port:remote.port,database:remote.database,username:remote.username,passwordEnv,tls:false,
        tables:[{id:'demo',name:'cb_transfer_a',columns:['code'],operations:['schema','rows']}],
      }]}));
      process.env[passwordEnv]=remote.password!;
      try {
        const reader=await openProfile(file);
        try {
          expect((await reader.doctor()).ok).toBe(true);
          expect(await reader.call('read_rows',{connection:'fixture',table:'demo',limit:1})).toMatchObject({
            columns:['code'],rows:[{code:"000'文"}]});
        } finally {await reader.close();}
      } finally {delete process.env[passwordEnv];}
    }
    if (remote.type==='postgresql') {
      const stream=registry.getSqlAdapter(remote.id).capabilities!['sql.stream-rows']!;
      const scalar='0.123456789123456789123456789';
      const items:Record<string,unknown>[]=[];
      await query(source,'CREATE TABLE cb_transfer_json (a JSONB,b JSON,c JSONB)');
      await query(source,"INSERT INTO cb_transfer_json VALUES ('null','"+scalar+"',NULL)");
      await stream({database:source.database,fields:['a','b','c'],
        sql:'SELECT * FROM cb_transfer_json'},
        async batch=>{items.push(...batch);},new AbortController().signal);
      expect(items).toEqual([{a:'null',b:scalar,c:null}]);
      await query(source,'DROP TABLE cb_transfer_json');
    }
    await query(target,'CREATE TABLE cb_transfer_b (k INTEGER PRIMARY KEY, label TEXT)');
    if (remote.type==='sqlite') {
      expect(registry.getSqlAdapter(remote.id).capabilities?.['sql.committed-stream']).toBe(true);
      await query(source,'BEGIN');
      await query(source,"UPDATE cb_transfer_a SET code='pending' WHERE id=1");
      await expect(preview()).rejects.toThrow();
      expect(await query(source,'SELECT code FROM cb_transfer_a WHERE id=1')).toEqual([{code:'pending'}]);
      await query(source,'ROLLBACK');
      expect(await readTarget()).toEqual([]);
    }
    const plan = (await preview()).preview!;
    expect(plan.total).toBe(count);
    expect(plan.mode).toBe('append');
    expect(plan.counts).toEqual({insert:count,update:0,skip:0,unchanged:0});
    expect(plan.decisions).toEqual(plan.sample.map(()=>({action:'insert',before:null})));
    expect(plan.sample[0]).toEqual({k:1,label:"000'文"});
    expect(plan.sample[2].label).toBeNull();
    await expect(apply(plan.token,'wrong')).rejects.toThrow(/确认/);
    await query(source,"UPDATE cb_transfer_a SET code='changed' WHERE id=308");
    await expect(apply(plan.token)).rejects.toThrow(/变化|失效/);
    expect(await readTarget()).toEqual([]);
    const conflict = (await preview()).preview!;
    await query(target,"INSERT INTO cb_transfer_b VALUES (300,'kept')");
    await expect(apply(conflict.token)).rejects.toThrow();
    expect(await readTarget()).toEqual([{k:300,label:'kept'}]);
    await query(target,'DELETE FROM cb_transfer_b');
    const cancelled = (await preview()).preview!;
    cancel = true;
    await expect(apply(cancelled.token)).rejects.toThrow();
    expect(await readTarget()).toEqual([]);
    const file=join(directory,'transfer.json');
    await writeFile(file,'keep');
    const exp={connectionId:source.connectionId,database:source.database,dbType:remote.type,
      tableOrCollection:source.table,format:'json',scope:'table'} as const;
    await expect(jobs.run(owner,randomUUID(),job=>exportDatasetToFile(file,exp,registry,job))).rejects.toThrow();
    expect(await readFile(file,'utf8')).toBe('keep');
    cancel=false;
    await jobs.run(owner,randomUUID(),job=>exportDatasetToFile(file,exp,registry,job));
    expect(JSON.parse(await readFile(file,'utf8'))).toHaveLength(count);
    expect(events.filter(e=>e.phase==='export').length).toBeGreaterThan(2);
    let changed:Promise<void>|undefined;
    await expect(exportDatasetToFile(file,exp,registry,{
      signal:new AbortController().signal,
      progress:()=>{ changed??=writeFile(file,'other editor'); },
    })).rejects.toThrow(/文件已变化/);
    await changed;
    expect(await readFile(file,'utf8')).toBe('other editor');
    const valid=(await preview()).preview!;
    expect((await apply(valid.token)).rowCount).toBe(count);
    await expect(apply(valid.token)).rejects.toThrow(/失效/);
    const rows=await readTarget();
    expect(rows).toHaveLength(count);
    expect(rows[307]).toEqual({k:308,label:'changed'});
    await registry.disconnect(other.id);
    expect((await registry.connect(other)).status).toBe('connected');
    expect(await readTarget()).toEqual(rows);
    await query(source,'DELETE FROM cb_transfer_a');
    const reverse=(await run({requestId:randomUUID(),action:'preview',mode:'append',source:target,target:source,
      mapping:[{source:'k',target:'id'},{source:'label',target:'code'}],
      filter:{whereClause:'k <= 300',sortDirection:'ASC',totalRows:300}})).preview!;
    expect((await apply(reverse.token,source.table)).rowCount).toBe(300);
    expect(await query(source,'SELECT * FROM cb_transfer_a ORDER BY id')).toEqual(
      rows.slice(0,300).map(row=>({id:row.k,code:row.label})));
    await query(source,'DROP TABLE cb_transfer_a');
    await checkTransferMerge(registry,target,source);
    await checkTransferBatch(registry,source,target,directory,[remote,other]);
    expect(owner.listenerCount('destroyed')).toBe(0);
  } finally { await registry.disconnectAll(); }
}
