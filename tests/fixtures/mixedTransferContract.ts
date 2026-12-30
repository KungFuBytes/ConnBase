import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import type {WebContents} from 'electron';
import {expect} from 'vitest';
import type {ConnectionConfig} from '../../src/shared/types/connection';
import type {TransferTable,TransferRequest} from '../../src/shared/types/transfer';
import {ConnectionRegistry} from '../../src/main/drivers/registry';
import {IoJobs} from '../../src/main/io/jobs';
import {TableTransfers} from '../../plugins/workbenches/data/src/main/io/transfer';
import {signedDriver} from './connector';

// The caller owns the disposable PostgreSQL server. No saved profiles, shared
// databases, or connector mocks. Both directions use the signed driver streams.
export async function checkMixedTransfers(port:number,password:string) {
  const path='./isolatedMysql.mjs';
  const mysql=await (await import(path)).startIsolatedMysql({nonStrict:true});
  const registry=new ConnectionRegistry();
  const written:number[]=[];
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:(_topic:string,event:{phase:string;rows:number})=>{
    if(event.phase==='write') written.push(event.rows);
  }}) as unknown as WebContents;
  try {
    const drivers=['mysql','postgresql'].map(signedDriver);
    registry.plugins.attach({list:()=>drivers.map(d=>d.item),
      driverSource:tool=>drivers.find(d=>d.item.id===tool.id)!.source()});
    expect(mysql.options.host).toBe('127.0.0.1');
    for(const [i,type] of (['mysql','postgresql'] as const).entries()) {
      const config:ConnectionConfig={
        type,id:type,name:'isolated',env:'local',connectorSource:'local',connectorId:drivers[i].item.id,
        host:'127.0.0.1',port:i?port:mysql.options.port,username:i?'postgres':mysql.options.user,
        password:i?password:mysql.options.password,database:i?'postgres':'shop',createdAt:'',updatedAt:'',
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true},
      };
      const state=await registry.connect(config);
      expect(state.status,state.error).toBe('connected');
    }
    const a={connectionId:'mysql',database:'shop',table:'cb_from_mysql'};
    const b={connectionId:'postgresql',database:'postgres',schema:'public',table:'cb_from_pg'};
    const c={...a,table:'cb_returned'};
    const query=async(t:TransferTable,sql:string)=>{
      const result=await registry.getSqlAdapter(t.connectionId).executeQuery(sql,t.database);
      expect(result.hasError,result.results.find(r=>r.error)?.error).toBe(false);
      return result.results.at(-1)!.rows;
    };
    const jobs=new IoJobs(),transfers=new TableTransfers(registry);
    const run=(req:TransferRequest)=>jobs.run(owner,req.requestId,job=>transfers.run(owner,req,job));
    const preview=async(source:TransferTable,target:TransferTable,mode:'append'|'upsert'='append')=>{
      const result=await run({action:'preview',requestId:randomUUID(),source,target,mode,
        mapping:['id','amount','recorded','qty','title'].map(name=>({source:name,target:name}))});
      return result.preview!;
    };
    const apply=(token:string,target:TransferTable)=>run({action:'apply',requestId:randomUUID(),token,confirmTable:target.table});
    const mysqlTypes='(id BIGINT UNSIGNED PRIMARY KEY, amount DECIMAL(22,4), recorded DATETIME(6), qty VARCHAR(20), title VARCHAR(40)) DEFAULT CHARSET=utf8mb4';
    await query(a,'CREATE TABLE '+a.table+mysqlTypes);
    await query(c,'CREATE TABLE '+c.table+mysqlTypes);
    await query(b,'CREATE TABLE '+b.table+'(id BIGINT PRIMARY KEY, amount NUMERIC(20,2), recorded TIMESTAMP(3) WITHOUT TIME ZONE, qty SMALLINT, title VARCHAR(20))');
    const rows=Array.from({length:259},(_,i)=>'('+(9007199254740993n+BigInt(i))+','+
      (i===1?'NULL,NULL,NULL,NULL':"9007199254740993.0100,'2025-05-18 12:14:15.007000','"+(i+1)+"','茶具😀'") +')');
    await query(a,'INSERT INTO '+a.table+' VALUES '+rows.join(','));
    const last=' WHERE id=9007199254741251';
    const first=await preview(a,b);
    expect(first.total).toBe(259);
    expect(first.sample[0]).toEqual({id:'9007199254740993',amount:'9007199254740993.01',
      recorded:'2025-05-18 12:14:15.007',qty:1,title:'茶具😀'});
    expect(first.sample[1]).toMatchObject({amount:null,recorded:null,qty:null,title:null});
    expect(first.conversions?.find(v=>v.source==='recorded')).toMatchObject({from:'datetime(6)',to:'timestamp(3) without time zone'});
    await query(a,"UPDATE "+a.table+" SET qty='00259'"+last);
    await expect(apply(first.token,b)).rejects.toThrow();
    expect(written).toEqual([128,256]);
    expect(await query(b,'SELECT id FROM '+b.table)).toEqual([]);
    await expect(preview(a,b)).rejects.toThrow(/259 行.*qty.*前导零/);
    await query(a,"UPDATE "+a.table+" SET qty='259', recorded='2025-05-18 12:14:15.007001'"+last);
    await expect(preview(a,b)).rejects.toThrow(/259 行.*recorded.*舍入/);
    await query(a,"UPDATE "+a.table+" SET recorded='2025-05-18 12:14:15.007000', amount=1.0001"+last);
    await expect(preview(a,b)).rejects.toThrow(/259 行.*amount.*舍入/);
    await query(a,'UPDATE '+a.table+' SET amount=9007199254740993.0100'+last);
    const good=await preview(a,b);
    expect((await apply(good.token,b)).rowCount).toBe(259);
    const copy=await preview(b,c,'upsert');
    expect(copy.sample[0]).toEqual({...first.sample[0],amount:'9007199254740993.0100',recorded:'2025-05-18 12:14:15.007000',qty:'1'});
    expect((await apply(copy.token,c)).rowCount).toBe(259);
    const read=(t:TransferTable)=>query(t,'SELECT * FROM '+t.table+' ORDER BY id');
    expect(await read(c)).toEqual(await read(a));
    expect((await preview(b,c,'upsert')).counts).toEqual({insert:0,update:0,unchanged:259,skip:0});
    await query(c,'DELETE FROM '+c.table);
    await query(c,'ALTER TABLE '+c.table+' MODIFY title VARCHAR(40) CHARACTER SET latin1');
    await expect(preview(b,c)).rejects.toThrow(/title.*字符集/);
  } finally {
    owner.emit('destroyed');
    try {await registry.disconnectAll();} finally {await mysql.close();}
  }
}
