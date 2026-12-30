import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {WebContents} from 'electron';
import {expect} from 'vitest';
import {CsvImports} from '../../plugins/workbenches/data/src/main/io/csvImports';
import type {ConnectionRegistry} from '../../src/main/drivers/registry';
import type {ImportMapping} from '../../src/shared/types/workspace';
import {checkCsvUpdates} from './csvUpdateContract';

export async function checkCsvImport(registry:ConnectionRegistry,connectionId:string,database:string) {
  const db=registry.getSqlAdapter(connectionId);
  const dbType=registry.getSession(connectionId).config.type;
  // Match the visible object tree. A live session intentionally omits SQLite filePath.
  if(dbType==='sqlite') database=(await db.getSchemaTree()).databases[0].name;
  const table='csv_append_probe';
  const query=async(sql:string)=>{
    const res=await db.executeQuery(sql,database);
    expect(res.hasError,res.results[0]?.error).toBe(false);
    return res.results[0].rows;
  };
  const root=await mkdtemp(join(tmpdir(),'cb-csv-fixture-'));
  const file=join(root,'明细.csv');
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false}) as unknown as WebContents;
  const base={connectionId,database,dbType,tableOrCollection:table,format:'csv' as const,
    ...(dbType==='postgresql'?{schema:'public'}:{})};
  const mapping:ImportMapping[]=[{source:'批次',target:'part_id',conversion:'integer'},
    {source:'编号',target:'item_id',conversion:'integer'},{source:'名称',target:'label',conversion:'text'}];
  const lines=['\ufeff批次,编号,名称',...Array.from({length:259},(_,i)=>'7,'+i+',"商品 ""00'+i+'"",元"')];
  const changes:number[]=[];
  const service=new CsvImports(registry,async()=>[file],async(target,total)=>{
    expect(target.table).toBe(table);
    changes.push(total);
  });
  const run=async(cancel:boolean)=>{
    const controller=new AbortController();
    const job={signal:controller.signal,progress:(phase:string)=>{
      if(cancel && phase==='write') controller.abort();
    }};
    const preview=await service.run(owner,{...base,action:'preview',requestId:randomUUID()},job,1,()=>{});
    expect(preview.success,preview.error).toBe(true);
    const {token}=preview.preview!;
    const req={...base,action:'apply' as const,requestId:randomUUID(),token,mapping};
    const result=await service.run(owner,req,job,1,()=>{});
    const replay=await service.run(owner,{...req,requestId:randomUUID()},{...job,signal:new AbortController().signal},1,()=>{});
    expect(replay.success).toBe(false);
    return result;
  };
  const read=()=>query('SELECT * FROM '+table+' ORDER BY item_id');
  try {
    const include=dbType==='postgresql'?' INCLUDE (label)':'';
    await query('CREATE TABLE '+table+' (part_id INT,item_id INT,label VARCHAR(128),PRIMARY KEY(part_id,item_id)'+include+')');
    await writeFile(file,[...lines,lines[1]].join('\r\n'));
    expect((await run(false)).success).toBe(false);
    expect(await read()).toEqual([]);
    await writeFile(file,lines.join('\r\n'));
    expect(await run(true)).toMatchObject({success:false,canceled:true});
    expect(await read()).toEqual([]);
    const result=await run(false);
    expect(result.success,result.error).toBe(true);
    expect(result.importedCount).toBe(259);
    const rows=await read();
    expect(rows).toHaveLength(259);
    expect(rows[258]).toEqual({part_id:7,item_id:258,label:'商品 "00258",元'});
    expect(changes).toEqual([260,259,259]);
  } finally {
    owner.emit('destroyed');
    await rm(root,{recursive:true,force:true,maxRetries:4});
    await query('DROP TABLE IF EXISTS '+table);
  }
  await checkCsvUpdates(registry,connectionId,database);
}
