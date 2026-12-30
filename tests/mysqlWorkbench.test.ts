import mysql from 'mysql2/promise';
import { checkTransfers } from './fixtures/transferContract';
import { checkSchemaDeployment } from './fixtures/schemaDeploymentContract';
import { checkSchemaCreate } from './fixtures/schemaCreateContract';
import { checkSelectedSync } from './fixtures/selectedSyncContract';
import { checkMappedComparison } from './fixtures/mappedComparisonContract';
import { checkCatalog } from './fixtures/catalogContract';
import {checkWorkbench} from './fixtures/workbenchContract';
import {checkSqlActivity} from './fixtures/sqlActivityContract';
import { checkLargeComparison } from './fixtures/largeComparisonContract';
import {join} from 'node:path';
import {readFile, realpath, writeFile} from 'node:fs/promises';
import {describe,it,expect,vi} from 'vitest';
import {ConnectionRegistry} from '../src/main/drivers/registry';
import {attachTestDriver} from './fixtures/connector';
import {exportDatasetToFile,importDatasetFromFile} from '../plugins/workbenches/data/src/main/io/importExport';
import type {ConnectionConfig} from '../src/shared/types/connection';

describe.skipIf(!process.env.CONNBASE_TEST_MYSQL_HOME)('MySQL 8 隔离工作台',()=>{
  it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('非严格实例可能截短索引，签名驱动在建表前停止',async()=>{
    const path='./fixtures/isolatedMysql.mjs';
    const db=await (await import(path)).startIsolatedMysql({nonStrict:true});
    const registry=new ConnectionRegistry();
    try {
      const {host,port,user,password}=db.options;
      expect(host).toBe('127.0.0.1');
      const config:ConnectionConfig={...attachTestDriver(registry,'mysql'),id:'mode',name:'mode',
        type:'mysql',env:'local',host,port,username:user,password,database:'shop',createdAt:'',updatedAt:'',
        ssl:{enabled:false,rejectUnauthorized:true},ssh:{enabled:false,host:'',username:'',port:22,authMethod:'privateKey'}};
      expect((await registry.connect(config)).status).toBe('connected');
      const adapter=registry.getSqlAdapter(config.id);
      const query=async(sql:string)=>{
        const res=await adapter.executeQuery(sql,'shop');
        expect(res.hasError).toBe(false);
        return res.results[0].rows;
      };
      const [server]=await query('SELECT @@datadir AS dir,@@SESSION.sql_mode AS modes,@@SESSION.innodb_strict_mode AS strictness');
      if(typeof server.dir!=='string'||await realpath(server.dir)!==await realpath(db.dataDir))throw Error('Unexpected MySQL data directory');
      expect(server.modes).toContain('NO_ENGINE_SUBSTITUTION');
      expect(server.modes).not.toMatch(/STRICT_(ALL|TRANS)_TABLES/);
      expect(Number(server.strictness)).toBe(0);
      // Baseline on the disposable server only. A successful CREATE may have lost key coverage.
      await query('CREATE TABLE cb_control (sku VARCHAR(1000) NOT NULL, KEY ix_sku (sku)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
      const [index]=await query("SELECT SUB_PART AS prefix_size FROM information_schema.STATISTICS WHERE TABLE_SCHEMA='shop' AND TABLE_NAME='cb_control' AND INDEX_NAME='ix_sku'");
      expect(Number(index.prefix_size)).toBeGreaterThan(0);
      expect(Number(index.prefix_size)).toBeLessThan(1000);
      const create=adapter.capabilities?.['sql.schema-create'];
      if(typeof create!=='function')throw Error('Signed driver lacks sql.schema-create');
      const definition={columns:[{name:'sku',type:'varchar(1000)',nullable:false,defaultValue:null}],primaryKey:[],
        indexes:[{name:'ix_sku',columns:['sku'],unique:false}],uniqueConstraints:[],foreignKeys:[],mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}};
      const signal=new AbortController().signal;
      await expect(create({action:'source',database:'shop',table:'cb_control'},signal)).rejects.toThrow();
      await expect(create({action:'probe',database:'shop',table:'cb_protected',definition},signal)).rejects.toThrow();
      expect(await query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA='shop' AND TABLE_NAME='cb_protected'")).toEqual([]);
    } finally {
      try {await registry.disconnectAll();} finally {await db.close();}
    }
  },90000);

  it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('partial_revokes 开启时签名驱动拒绝合并预览和写入，所有原值保持不变',async()=>{
    const path='./fixtures/isolatedMysql.mjs';
    const db=await (await import(path)).startIsolatedMysql({partialRevokes:true});
    const registry=new ConnectionRegistry();
    try {
      const {host,port,user,password}=db.options;
      expect(host).toBe('127.0.0.1');
      const config:ConnectionConfig={...attachTestDriver(registry,'mysql'),id:'revokes',name:'revokes',
        type:'mysql',env:'local',host,port,username:user,password,database:'shop',createdAt:'',updatedAt:'',
        ssl:{enabled:false,rejectUnauthorized:true},ssh:{enabled:false,host:'',username:'',port:22,authMethod:'privateKey'}};
      expect((await registry.connect(config)).status).toBe('connected');
      const adapter=registry.getSqlAdapter(config.id);
      const query=async(sql:string)=>{
        const res=await adapter.executeQuery(sql,'shop');
        expect(res.hasError).toBe(false);
        return res.results[0].rows;
      };
      // Validate the signed driver's actual destination before creating any test data.
      const [server]=await query('SELECT @@datadir AS dir, @@GLOBAL.partial_revokes AS enabled');
      if(typeof server.dir!=='string' || await realpath(server.dir)!==await realpath(db.dataDir)) {
        throw Error('Unexpected MySQL data directory');
      }
      expect(Number(server.enabled)).toBe(1);
      const merge=adapter.capabilities?.['sql.verified-merge'];
      if(typeof merge!=='function') throw Error('Signed MySQL driver lacks sql.verified-merge');
      await query('CREATE TABLE cb_revokes (id INT PRIMARY KEY, price INT NOT NULL, note VARCHAR(32) NOT NULL) ENGINE=InnoDB');
      await query("INSERT INTO cb_revokes VALUES (1,11,'keep'),(2,22,'untouched')");
      const before=[{id:1,price:11,note:'keep'},{id:2,price:22,note:'untouched'}];
      const read=()=>query('SELECT id,price,note FROM cb_revokes ORDER BY id');
      expect(await read()).toEqual(before);
      for(const preview of [true,false]) {
        await expect(merge({database:'shop',table:'cb_revokes',mode:'upsert',keys:['id'],fields:['id','price','note'],preview},
          push=>push([{id:1,price:99,note:'changed'},{id:3,price:33,note:'new'}]),async()=>{},
          new AbortController().signal)).rejects.toThrow(/partial_revokes/);
        expect(await read()).toEqual(before);
      }
    } finally {
      try {await registry.disconnectAll();} finally {await db.close();}
    }
  },90000);

  it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('核对异名列映射与选择性写入，按来源创建空表并阻止名称冲突',async()=>{
    const path='./fixtures/isolatedMysql.mjs';
    const db=await (await import(path)).startIsolatedMysql({activity:true,foreignTarget:true});
    const registry=new ConnectionRegistry();
    try {
      const binding=attachTestDriver(registry,'mysql');
      const {host,port,user,password}=db.options;
      const config:ConnectionConfig={...binding,id:'mapped',name:'mapped',type:'mysql',env:'local',
        host,port,username:user,password,database:'shop',createdAt:'',updatedAt:'',
        ssl:{enabled:false,rejectUnauthorized:true},ssh:{enabled:false,host:'',username:'',port:22,authMethod:'privateKey'}};
      expect((await registry.connect(config)).status).toBe('connected');
      const limited={...config,id:'without-process',username:db.limited.user,password:db.limited.password};
      expect((await registry.connect(limited)).status).toBe('connected');
      await checkMappedComparison(registry,config.id,'shop',limited.id);
      const target={...config,id:'fk-target',database:'fk_target'};
      expect((await registry.connect(target)).status).toBe('connected');
      await checkSchemaCreate(registry,config.id,'shop',config.id,target.id);
    } finally {await registry.disconnectAll();await db.close();}
  },150000);

  it('测试、只读、分页、结构预览、提交回滚、导入导出、取消和重连',async()=>{
    const path='./fixtures/isolatedMysql.mjs';
    const db=await (await import(path)).startIsolatedMysql({activity:!!process.env.CONNBASE_TEST_DEV_CBP_DIR,secondDatabase:true});
    const registry=new ConnectionRegistry();
    const conf=(id:string,readOnly:boolean,options=db.options):ConnectionConfig=>({
      id,name:id,type:'mysql',env:'local',...binding,readOnly,host:options.host,port:options.port,username:options.user,
      password:options.password,database:'shop',createdAt:'',updatedAt:'',ssl:{enabled:false,rejectUnauthorized:true},
      ssh:{enabled:false,host:'',username:'',port:22,authMethod:'privateKey'},
    });
    const binding=attachTestDriver(registry,'mysql');
    try{
      const writer=conf('writer',false);
      expect((await registry.testConnection(writer)).success).toBe(true);
      expect((await registry.testConnection({...writer,database:'missing_db'})).diagnostic?.stage).toMatch(/database/);
      expect((await registry.testConnection({...writer,ssl:{enabled:true,rejectUnauthorized:true}})).diagnostic?.stage).toBe('tls');
      expect((await registry.connect(writer)).status).toBe('connected');
      const adapter=registry.getSqlAdapter('writer');
      if(process.env.CONNBASE_TEST_DEV_CBP_DIR) await checkWorkbench(registry,writer.id,'shop');
      if(process.env.CONNBASE_TEST_DEV_CBP_DIR) await checkSqlActivity(registry,writer,conf('limited',true,db.limited));
      if(process.env.CONNBASE_TEST_DEV_CBP_DIR) await checkLargeComparison(registry,writer);
      if(process.env.CONNBASE_TEST_DEV_CBP_DIR) await checkTransfers(writer,db.dataDir);
      if(process.env.CONNBASE_TEST_DEV_CBP_DIR) await checkSchemaDeployment(registry,writer.id,'shop');
      if(process.env.CONNBASE_TEST_DEV_CBP_DIR) await checkSelectedSync(registry,writer.id,'shop');
      if(process.env.CONNBASE_TEST_DEV_CBP_DIR) await checkCatalog(registry,writer.id,'shop',conf('catalog-limited',true,db.limited));
      const table={connectionId:writer.id,database:'shop',table:'items'};
      const ddl={...table,isNewTable:true,columns:[
        {name:'id',type:'INT',primaryKey:true,nullable:false,defaultValue:null},
        {name:'label',type:'VARCHAR(64)',primaryKey:false,nullable:false,defaultValue:null},
      ]};
      expect(adapter.previewDDL(ddl)[0]).toMatch(/CREATE TABLE/);
      expect((await adapter.getSchemaTree()).databases[0].tables).toHaveLength(0);
      expect((await adapter.applyDDL(ddl)).success).toBe(true);
      expect((await adapter.getTableStructure('shop','items')).columns).toHaveLength(2);
      expect((await adapter.getSchemaTree()).databases[0].tables?.[0]?.name).toBe('items');
      const insert=(id:number)=>({type:'insert' as const,values:{id,label:'商品'+id}});
      expect((await adapter.applyMutations({...table,mutations:[insert(1),insert(2)]})).affectedRows).toBe(2);
      const failed=await adapter.applyMutations({...table,mutations:[insert(3),insert(1)]});
      expect(failed.success).toBe(false);
      const page=await adapter.getTableData({...table,page:2,pageSize:1,sortColumn:'id'});
      expect(page.totalRows).toBe(2);
      expect(page.rows).toEqual([{id:2,label:'商品2'}]);
      const io={connectionId:'writer',database:'shop',dbType:'mysql' as const,tableOrCollection:'items'};
      for(const format of ['csv','json','sql'] as const){
        const file=join(db.dataDir,'items.'+format);
        expect((await exportDatasetToFile(file,{...io,format,scope:'table'},registry)).rowCount).toBe(2);
        expect((await adapter.executeQuery('DELETE FROM items','shop')).hasError).toBe(false);
        expect((await importDatasetFromFile(file,{...io,format},registry)).importedCount).toBe(2);
      }
      const jsonFile=join(db.dataDir,'filtered.json');
      const json={...io,format:'json' as const};
      await exportDatasetToFile(jsonFile,{...json,scope:'page',rows:[]},registry);
      expect(JSON.parse(await readFile(jsonFile,'utf8'))).toEqual([]);
      await exportDatasetToFile(jsonFile,{...json,scope:'matching',filter:{
        whereClause:'id IN (1, 2)',sortColumn:'id',sortDirection:'DESC',totalRows:2,
      }},registry);
      expect(JSON.parse(await readFile(jsonFile,'utf8'))).toEqual([{id:2,label:'商品2'},{id:1,label:'商品1'}]);
      const csvFile=join(db.dataDir,'codes.csv');
      const csv={...io,format:'csv' as const};
      await writeFile(csvFile,'id,label\n3,00123\n4\n');
      await expect(importDatasetFromFile(csvFile,csv,registry)).rejects.toThrow(/第 3 行/);
      await writeFile(jsonFile,'[{"id":3,"label":"00123"},null,4]');
      await expect(importDatasetFromFile(jsonFile,json,registry)).rejects.toThrow(/第 2 项.*第 3 项/);
      expect(await adapter.getAllRows('shop','items')).toHaveLength(2);
      await writeFile(csvFile,'id,label\n3,00123\n4,12345678901234567890.012300\n5,2026-12-28\n');
      expect((await importDatasetFromFile(csvFile,csv,registry)).importedCount).toBe(3);
      expect((await adapter.executeQuery('SELECT label FROM items WHERE id>=3 ORDER BY id')).results[0].rows)
        .toEqual([{label:'00123'},{label:'12345678901234567890.012300'},{label:'2026-12-28'}]);
      expect((await adapter.executeQuery('DELETE FROM items WHERE id>=3')).hasError).toBe(false);
      for(const c of [conf('ui-read',true),conf('db-read',false,db.limited)]){
        expect((await registry.connect(c)).status).toBe('connected');
        const read=registry.getSqlAdapter(c.id);
        expect((await read.executeQuery('SELECT COUNT(*) AS total FROM items')).results[0].rows[0].total).toBe(2);
        expect((await read.executeQuery('/* check */ DELETE FROM items')).hasError).toBe(true);
        expect((await read.applyMutations({...table,connectionId:c.id,mutations:[insert(7)]})).success).toBe(false);
        expect((await read.applyDDL({...ddl,connectionId:c.id,table:'other'})).success).toBe(false);
        const file=join(db.dataDir,'blocked.sql');
        await writeFile(file,'INSERT INTO items VALUES(100, "blocked")');
        await expect(importDatasetFromFile(file,{...io,connectionId:c.id,format:'sql'},registry)).rejects.toThrow();
      }
      expect((await adapter.getAllRows('shop','items'))).toHaveLength(2);
      // The next editor run must not inherit a different schema or an uncommitted transaction.
      const other=await adapter.executeQuery('SELECT DATABASE() AS db','information_schema');
      expect(other.results[0].rows[0].db).toBe('information_schema');
      const reset=await adapter.executeQuery('SELECT DATABASE() AS db');
      expect(reset.results[0].rows[0].db).toBe('shop');
      const batch=await adapter.executeQuery("BEGIN; INSERT INTO items VALUES(9,'pending'); INSERT INTO items VALUES(1,'duplicate'); COMMIT;");
      expect(batch.hasError).toBe(true);
      for(let n=0;n<7;n++){
        const fail=await adapter.applyMutations({...table,mutations:[{type:'delete',primaryKeys:{},originalValues:{}}]});
        expect(fail.success).toBe(false);
      }
      expect((await adapter.applyMutations({...table,mutations:[insert(4)]})).success).toBe(true);
      expect(await adapter.getAllRows('shop','items')).toHaveLength(3);
      const monitor=await mysql.createConnection(db.options);
      const running=async()=>Number((await monitor.query<mysql.RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE 'SELECT SLEEP(12)%'"))[0][0].n);
      try {
        const controller=new AbortController();
        const long=adapter.executeQuery('SELECT SLEEP(12)',undefined,controller.signal);
        await vi.waitFor(async()=>expect(await running()).toBe(1),{timeout:3500});
        controller.abort();
        expect((await long).results[0].error).toContain('取消');
        await vi.waitFor(async()=>expect(await running()).toBe(0),{timeout:2500});
        expect((await adapter.executeQuery('SELECT 1')).hasError).toBe(false);
      }finally{await monitor.end();}
      await registry.disconnect(writer.id);
      expect((await registry.connect(writer)).status).toBe('connected');
      expect(await registry.getSqlAdapter(writer.id).getAllRows('shop','items')).toHaveLength(3);
    }finally{await registry.disconnectAll();await db.close();}
  },90000);
});
