import {checkRoutineDirectory} from './fixtures/routineContract';
import { checkSelectedDelete } from './fixtures/selectedDeleteContract';
import { once } from 'node:events';
import { checkTransfers } from './fixtures/transferContract';
import { checkMixedTransfers } from './fixtures/mixedTransferContract';
import { checkReplacement } from './fixtures/replaceContract';
import { checkAtomicBatch } from './fixtures/atomicContract';
import { checkSchemaDeployment } from './fixtures/schemaDeploymentContract';
import { checkSchemaCreate } from './fixtures/schemaCreateContract';
import { checkCycle } from './fixtures/cycleContract';
import { checkSelectedSync } from './fixtures/selectedSyncContract';
import { checkMappedComparison } from './fixtures/mappedComparisonContract';
import { checkCatalog } from './fixtures/catalogContract';
import { checkDesignerScope } from './fixtures/designerScope';
import { checkTemporaryPostgres } from './fixtures/temporaryPostgres';
import {checkWorkbench, driverPath} from './fixtures/workbenchContract';
import {checkSqlActivity} from './fixtures/sqlActivityContract';
import { checkLargeComparison } from './fixtures/largeComparisonContract';
import { readSlowLog } from '../plugins/workbenches/data/src/main/tools/slowLog';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createServer as tcpServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server as SshServer, utils } from 'ssh2';
import { expect, it } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { LocalToolStore } from '../src/main/tools/localTools';
import type { ConnectionConfig, DbType } from '../src/shared/types/connection';

// Each case runs through the actual optional CBP, driver selection, session registry and cleanup.
// Protocol fixtures give deterministic coverage of adapter code, not compatibility with live vendors.
async function exercise(
  type: DbType, server: Server | undefined,
  check: (registry: ConnectionRegistry, config: ConnectionConfig) => Promise<void>,
  options: Partial<Pick<ConnectionConfig, 'port' | 'database' | 'username' | 'password' | 'readOnly'>> = {},
) {
  const directory = mkdtempSync(join(tmpdir(),'connbase-driver-'));
  const tools = new LocalToolStore(directory);
  const registry = new ConnectionRegistry();
  registry.plugins.attach({
    list: () => tools.list(), driverSource: tool => tools.driverSource(tool),
  });
  try {
    const {token} = await tools.preview(driverPath(type));
    const [tool] = tools.install(token);
    expect(tool.connector?.driver).toBe(type);
    let port = 0;
    if (server) {
      server.listen(0,'127.0.0.1');
      await once(server,'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('No local port');
      port = address.port;
    }
    const config:ConnectionConfig = {
      type, id:'isolated', name:'local', env:'local', host:'127.0.0.1', port,
      connectorId:tool.id, connectorSource:'local', createdAt:'',updatedAt:'',
      username:type==='ssh'?'reader':'', password:type==='ssh'?'synthetic':'',
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true}, connectionTimeoutMs:2500,
      filePath: join(directory,'isolated.sqlite'),
      ...options,
    };
    const state = await registry.connect(config);
    expect(state.status,state.error).toBe('connected');
    await check(registry,config);
  } finally {
    await registry.disconnectAll();
    server?.close();
    rmSync(directory,{recursive:true,force:true});
  }
}

const pgHome = process.env.CONNBASE_TEST_POSTGRES_HOME;
async function withPostgres(run:(directory:string,port:number,password:string)=>Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(),'connbase-pg-'));
  const pwfile = join(directory,'pwfile');
  const password = randomUUID();
  const data = join(directory,'data');
  const cli = (command:string,...args:string[]) => execFileSync(
    join(pgHome!,'bin',command+(process.platform==='win32'?'.exe':'')),
    // On Windows the server inherits pipe handles from pg_ctl unless stdio is explicitly closed.
    ['-D',data,...args],{ cwd:directory, windowsHide:true, encoding:'utf8', timeout:60000, stdio:'ignore' }
  );
  let launching = false;
  try {
    writeFileSync(pwfile,password+'\n',{mode:0o600});
    cli('initdb','-U','postgres','--pwfile='+pwfile,'-A','scram-sha-256','--encoding=UTF8','--no-locale','--no-sync');
    unlinkSync(pwfile);
    const socket = tcpServer().listen(0,'127.0.0.1');
    await once(socket,'listening');
    const address = socket.address();
    socket.close();
    if (!address || typeof address==='string') throw Error('No local port');
    const {port} = address;
    launching = true;
    cli('pg_ctl','-w','-t','35','-l',join(directory,'server.log'),'-o','-h 127.0.0.1 -p '+port+' -F -c log_min_duration_statement=10 -c log_timezone=UTC','start');
    await run(directory, port, password);
  } finally {
    // initdb can create a temporary postmaster.pid before a user server is launched.
    if (launching && existsSync(join(data,'postmaster.pid'))) cli('pg_ctl','-w','-t','35','-m','fast','stop');
    // pg_ctl can report shutdown just before Windows releases the final server file handle.
    await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  }
}

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 签名包核对函数重载和存储过程',async()=>{
  await withPostgres(async(_directory,port,password)=>{
    await exercise('postgresql',undefined,checkRoutineDirectory,{port,username:'postgres',password,database:'postgres'});
  });
},150000);

it.skipIf(!process.env.CONNBASE_TEST_MYSQL_HOME || !process.env.CONNBASE_TEST_DEV_CBP_DIR)(
  'MySQL 签名包核对跨库例程与类型',async()=>{
    const path='./fixtures/isolatedMysql.mjs';
    const db=await (await import(path)).startIsolatedMysql({secondDatabase:true,routines:true});
    try {
      await exercise('mysql',undefined,checkRoutineDirectory,{
        port:db.options.port,username:db.options.user,password:db.options.password,database:'',
      });
    } finally {await db.close();}
  },150000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 工作台和插件预计执行计划使用独立临时库',async()=>{
  await withPostgres(async(_directory,port,password)=>{
    await exercise('postgresql',undefined,(registry,config)=>checkWorkbench(registry,config.id,'postgres'),
      {port,username:'postgres',password,database:'postgres'});
  });
},150000);

it.skipIf(!pgHome)('PostgreSQL 包经私有临时实例查询，金仓和 openGauss 只验证共享的 PG 协议路径',async()=>{
  await withPostgres(async(directory,port,password)=>{
    for(const driver of ['postgresql','kingbase','opengauss'] as const) {
      await exercise(driver,undefined,async(registry,config)=>{
        const {id}=config;
        const db = registry.getSqlAdapter(id);
        expect((await db.ping()).version).toMatch(/^PostgreSQL \d+/);
        const query = await db.executeQuery('SELECT current_database() AS db, 6 * 7 AS n');
        expect(query.results[0].rows).toEqual([{db:'postgres',n:42}]);
        if(driver==='postgresql') {
          const from=Date.now()-1000;
          for (const value of ['private-one','private-two']) {
            expect((await db.executeQuery("SELECT pg_sleep(0.03), '" + value + "' AS private_alias")).hasError).toBe(false);
          }
          const path=join(directory,'server.log'), to=Date.now()+1000;
          const log = await readSlowLog(path, 'postgresql', null);
          expect(log.groups.some(group => group.operation === 'SELECT' && group.count >= 2 && group.totalMs >= 50)).toBe(true);
          expect(JSON.stringify(log)).not.toMatch(/private|pg_sleep|127\.0\.0\.1/);
          const timed = await readSlowLog(path, 'postgresql', {from,to});
          const pair = timed.groups.find(group => group.operation === 'SELECT' && group.count >= 2 && group.totalMs >= 50);
          expect(pair?.firstAt).toBeGreaterThanOrEqual(from);
          expect(pair?.slowestAt).toBeLessThan(to);
          expect(JSON.stringify(timed)).not.toMatch(/private|pg_sleep|127\.0\.0\.1/);
          const earlier = await readSlowLog(path,'postgresql',{from:from-120000,to:from-60000});
          expect(earlier.count).toBe(0);
          expect(earlier.outsideWindow).toBeGreaterThanOrEqual(2);
          if(process.env.CONNBASE_TEST_DEV_CBP_DIR) await checkTemporaryPostgres(registry,config);
          if(process.env.CONNBASE_TEST_DEV_CBP_DIR) await checkSqlActivity(registry,config);
          const schema=await db.getSchemaTree();
          expect(schema.databases[0].name).toBe('postgres');
        }
      },{port,username:'postgres',password,database:'postgres'});
    }
  });
},150000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 包在独立临时库中按主键与业务键对比',async()=>{
  await withPostgres(async(_directory,port,password)=>{
    await exercise('postgresql',undefined,async(registry,config)=>{
      await checkLargeComparison(registry,config);
    },{port,username:'postgres',password,database:'postgres'});
  });
},150000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 包在独立临时库中验证勾选同步和忽略列冲突回滚',async()=>{
  await withPostgres(async(_directory,port,password)=>{
    await exercise('postgresql',undefined,async(registry,config)=>{
      await checkSelectedSync(registry,config.id,'postgres');
    },{port,username:'postgres',password,database:'postgres'});
  });
},150000);

const signedConversions = !!process.env.CONNBASE_TEST_DEV_CBP_DIR;
const networkConversions = [
  { title: '异型匹配键', section: 'keys' },
  { title: '异构字段转换', section: 'conversion' },
  { title: '时间精度转换', section: 'temporal' },
] as const;
it.skipIf(!signedConversions || !process.env.CONNBASE_TEST_MYSQL_HOME).each(networkConversions)(
  'MySQL 签名包核对 $title 与选中行同步',async({section})=>{
  const fixture='./fixtures/isolatedMysql.mjs';
  const db=await (await import(fixture)).startIsolatedMysql(section==='keys'?{replacement:true}:{activity:true});
  try {
    const {port,user,password}=db.options;
    await exercise('mysql',undefined,(registry,config)=>
      checkMappedComparison(registry,config.id,'shop',undefined,section),
    {port,username:user,password,database:'shop'});
  } finally { await db.close(); }
},180000);

it.skipIf(!signedConversions || !pgHome).each(networkConversions)(
  'PostgreSQL 签名包核对 $title 与选中行同步',async({section})=>{
  await withPostgres(async(_directory,port,password)=>{
    await exercise('postgresql',undefined,(registry,config)=>
      checkMappedComparison(registry,config.id,'postgres',undefined,section),
    {port,username:'postgres',password,database:'postgres'});
  });
},240000);

it.skipIf(!signedConversions)('SQLite 签名包核对异构字段转换与选中行同步',async()=>{
  await exercise('sqlite',undefined,(registry,config)=>
    checkMappedComparison(registry,config.id,'main',undefined,'conversion'));
},60000);

it.skipIf(!signedConversions)('SQLite 签名包核对异型匹配键与选中行同步',async()=>{
  await exercise('sqlite',undefined,(registry,config)=>
    checkMappedComparison(registry,config.id,'main',undefined,'keys'));
},60000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 包在独立临时库中核对异名列映射与选择性写入',async()=>{
  await withPostgres(async(_directory,port,password)=>{
    await exercise('postgresql',undefined,async(registry,config)=>{
      await checkMappedComparison(registry,config.id,'postgres',undefined,'complete');
    },{port,username:'postgres',password,database:'postgres'});
  });
},240000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 包在独立临时库中核对局部业务键映射与并发改价',async()=>{
  await withPostgres(async(_directory,port,password)=>{
    await exercise('postgresql',undefined,async(registry,config)=>{
      await checkMappedComparison(registry,config.id,'postgres',undefined,'partial');
    },{port,username:'postgres',password,database:'postgres'});
  });
},240000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_MYSQL_HOME || !process.env.CONNBASE_TEST_DEV_CBP_DIR)(
  'MySQL 与 PostgreSQL 签名包双向传输精确数值和时间，末批转换失败时全部回滚',async()=>{
    await withPostgres(async(_directory,port,password)=>checkMixedTransfers(port,password));
  },150000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 包在独立临时库中验证传输、结构部署与对象目录',async()=>{
  await withPostgres(async(directory,port,password)=>{
    await exercise('postgresql',undefined,async(registry,config)=>{
      const {id}=config;
      await checkTransfers(config,directory);
      await checkSchemaDeployment(registry,id,'postgres');
      await checkCatalog(registry,id,'postgres',config);
      await checkDesignerScope(registry,id,'postgres');
    },{port,username:'postgres',password,database:'postgres'});
  });
},150000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 签名包按来源创建空表并阻止名称冲突',async()=>{
  await withPostgres(async(_directory,port,password)=>{
    await exercise('postgresql',undefined,async(registry,config)=>{
      const target={...config,id:'create-target'};
      const state=await registry.connect(target);
      expect(state.status,state.error).toBe('connected');
      await checkSchemaCreate(registry,config.id,'postgres',config.id,target.id);
    },{port,username:'postgres',password,database:'postgres'});
  });
},150000);

const staffCases=[{emptyStaff:false},{emptyStaff:true}];
it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR).each(staffCases)('SQLite 签名包循环建表与整批传输，员工表为空 $emptyStaff',async({emptyStaff})=>{
  await exercise('sqlite',undefined,(registry,config)=>checkCycle(registry,config,emptyStaff));
},60000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR).each(staffCases)('PostgreSQL 签名包循环建表与整批传输，员工表为空 $emptyStaff',async({emptyStaff})=>{
  await withPostgres(async(_dir,port,password)=>{
    await exercise('postgresql',undefined,(registry,config)=>checkCycle(registry,config,emptyStaff),{port,username:'postgres',password,database:'postgres'});
  });
},150000);

it.skipIf(!process.env.CONNBASE_TEST_MYSQL_HOME || !process.env.CONNBASE_TEST_DEV_CBP_DIR).each(staffCases)(
  'MySQL 签名包循环建表与整批传输，员工表为空 $emptyStaff',async({emptyStaff})=>{
    const fixture='./fixtures/isolatedMysql.mjs';
    const db=await (await import(fixture)).startIsolatedMysql({foreignTarget:true,replacement:true});
    try {
      const {port,user:username,password,database}=db.options;
      await exercise('mysql',undefined,(registry,config)=>checkCycle(registry,config,emptyStaff),{port,username,password,database});
    } finally {await db.close();}
  },150000);

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('SQLite 签名包整批事务，交错传输和失败回滚',async()=>{
  await exercise('sqlite',undefined,checkAtomicBatch);
},60000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 签名包整批事务，交错传输和失败回滚',async()=>{
  await withPostgres(async(_dir,port,password)=>{
    await exercise('postgresql',undefined,checkAtomicBatch,{port,username:'postgres',password,database:'postgres'});
  });
},150000);

it.skipIf(!process.env.CONNBASE_TEST_MYSQL_HOME || !process.env.CONNBASE_TEST_DEV_CBP_DIR)(
  'MySQL 签名包整批事务，交错传输和失败回滚',async()=>{
    const fixture='./fixtures/isolatedMysql.mjs';
    const db=await (await import(fixture)).startIsolatedMysql({replacement:true});
    try {
      const {port,user:username,password,database}=db.options;
      await exercise('mysql',undefined,checkAtomicBatch,{port,username,password,database});
    } finally {await db.close();}
  },150000);

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('SQLite 签名包整表覆盖、并发复核与失败回滚',async()=>{
  await exercise('sqlite',undefined,checkReplacement);
},60000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 签名包整表覆盖、并发复核与失败回滚',async()=>{
  await withPostgres(async(_dir,port,password)=>{
    await exercise('postgresql',undefined,checkReplacement,{port,username:'postgres',password,database:'postgres'});
  });
},150000);

it.skipIf(!process.env.CONNBASE_TEST_MYSQL_HOME || !process.env.CONNBASE_TEST_DEV_CBP_DIR)(
  'MySQL 签名包整表覆盖、并发复核与失败回滚',async()=>{
    const fixture='./fixtures/isolatedMysql.mjs';
    const db=await (await import(fixture)).startIsolatedMysql({replacement:true});
    try {
      const {port,user:username,password,database}=db.options;
      await exercise('mysql',undefined,checkReplacement,{port,username,password,database});
    } finally {await db.close();}
  },150000);

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('SQLite 签名包勾选删除、并发复核与失败回滚',async()=>{
  await exercise('sqlite',undefined,checkSelectedDelete);
},60000);

it.skipIf(!pgHome || !process.env.CONNBASE_TEST_DEV_CBP_DIR)('PostgreSQL 签名包勾选删除、并发复核与失败回滚',async()=>{
  await withPostgres(async(_dir,port,password)=>{
    await exercise('postgresql',undefined,checkSelectedDelete,{port,username:'postgres',password,database:'postgres'});
  });
},150000);

it.skipIf(!process.env.CONNBASE_TEST_MYSQL_HOME || !process.env.CONNBASE_TEST_DEV_CBP_DIR)(
  'MySQL 签名包勾选删除、并发复核与失败回滚',async()=>{
    const fixture='./fixtures/isolatedMysql.mjs';
    const db=await (await import(fixture)).startIsolatedMysql({replacement:true});
    try {
      const {port,user:username,password,database}=db.options;
      await exercise('mysql',undefined,checkSelectedDelete,{port,username,password,database});
    } finally {await db.close();}
  },150000);

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('SQLite 签名包按来源创建空表并阻止名称冲突',async()=>{
  await exercise('sqlite',undefined,async(registry,config)=>{
    if (!config.filePath) throw Error('Expected an isolated SQLite file');
    // Keep both files under exercise's disposable directory. SQLite index names are database-wide.
    const target = { ...config, id:'create-target', filePath:config.filePath+'.target.sqlite' };
    const state = await registry.connect(target);
    expect(state.status,state.error).toBe('connected');
    await checkSchemaCreate(registry,config.id,'main',target.id);
  });
},60000);

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('SQLite 包支持在线搜索、取消和重新核对对象',async()=>{
  await exercise('sqlite',undefined,(registry,config)=>checkCatalog(registry,config.id,'isolated.sqlite',config));
},60000);

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('SQLite 包在隔离副本上应用结构变更和选定行同步',async()=>{
  await exercise('sqlite',undefined,async(registry,config)=>{
    await checkSchemaDeployment(registry,config.id,'main');
    await checkSelectedSync(registry,config.id,'main');
    await checkDesignerScope(registry,config.id,'main');
  });
},60000);

it('SQLite 包可创建临时文件，在重连后通过只读会话查询持久记录',async()=>{
  await exercise('sqlite',undefined,async(registry,config)=>{
    if(process.env.CONNBASE_TEST_DEV_CBP_DIR) await checkWorkbench(registry,config.id,'main');
    const response = await registry.getSqlAdapter(config.id).executeQuery(
      "CREATE TABLE demo(id INTEGER); INSERT INTO demo VALUES (7);"
    );
    expect(response.hasError).toBe(false);
    await registry.disconnect(config.id);
    expect((await registry.connect({...config,readOnly:true})).status).toBe('connected');
    const db = registry.getSqlAdapter(config.id);
    expect((await db.getSchemaTree()).databases[0].tables?.map(t=>t.name)).toContain('demo');
    expect((await db.executeQuery('SELECT id FROM demo')).results[0].rows).toEqual([{id:7}]);
  });
},60000);

it('SSH 包通过本机临时 SSH2 服务完成认证、命令回显和 SFTP 目录读取',async()=>{
  const server = new SshServer({hostKeys:[utils.generateKeyPairSync('ed25519').private]}, client=>{
    client.on('authentication',ctx=>{
      if(ctx.method==='password' && ctx.username==='reader' && ctx.password==='synthetic') ctx.accept();
      else ctx.reject();
    });
    client.on('session',accept=>{
      const channel = accept();
      channel.on('exec',(allow,reject,info)=>{
        if (info.command !== 'uname -sr') return reject();
        const stream=allow();
        stream.write('TestOS 1.0\n');
        stream.exit(0);
        stream.end();
      });
      channel.on('sftp',allow=>{
        const sftp=allow();
        let done=false;
        sftp.on('OPENDIR',(reqId,path)=>{
          if(path==='/demo') sftp.handle(reqId,Buffer.from('1'));
          else sftp.status(reqId,utils.sftp.STATUS_CODE.NO_SUCH_FILE);
        });
        sftp.on('READDIR',reqId=>{
          if (done) return sftp.status(reqId,utils.sftp.STATUS_CODE.EOF);
          done=true;
          sftp.name(reqId,[{filename:'readme',longname:'readme',
            attrs:{mode:0o100644,size:42,atime:1,mtime:1,uid:1,gid:1}}]);
        });
        sftp.on('CLOSE',reqId=>sftp.status(reqId,utils.sftp.STATUS_CODE.OK));
      });
    });
  });
  await exercise('ssh',server,async(registry,{id})=>{
    const ssh=registry.getSshAdapter(id);
    expect((await ssh.ping()).version).toBe('TestOS 1.0');
    expect((await ssh.listDir('/demo')).entries).toMatchObject([{fullPath:'/demo/readme',permissions:'-rw-r--r--',size:42}]);
  });
});

it('ClickHouse 包经回环 HTTP 夹具发送 SQL 并解析 JSON 结果',async()=>{
  const server=httpServer((req,res)=>{
    let query='';
    req.on('data',b=>{query+=b.toString();});
    req.on('end',()=>{
      if(req.method!=='POST' || !query.endsWith('FORMAT JSON')) return res.writeHead(400).end();
      if(query.startsWith('SELECT version()')) return res.end(JSON.stringify({data:[{version:'fixture'}]}));
      if(query.startsWith('SELECT 7 AS id')) return res.end(JSON.stringify({meta:[{name:'id',type:'UInt8'}],data:[{id:7}]}));
      res.writeHead(400).end();
    });
  });
  await exercise('clickhouse',server,async(registry,{id})=>{
    const query = await registry.getSqlAdapter(id).executeQuery('SELECT 7 AS id');
    expect(query.results[0]).toMatchObject({rows:[{id:7}],columns:[{name:'id',type:'UInt8'}]});
  });
});

it('Elasticsearch 包经回环 HTTP 夹具读取索引列表',async()=>{
  const server=httpServer((req,res)=>{
    if(req.url==='/') return res.end(JSON.stringify({version:{number:'fixture'}}));
    if(req.url==='/_cat/indices?format=json&bytes=b') return res.end(JSON.stringify([
      {index:'demo',health:'yellow','docs.count':'24','store.size':'4096'},
    ]));
    res.writeHead(400).end();
  });
  await exercise('elasticsearch',server,async(registry,{id})=>{
    expect(await registry.getEsAdapter(id).getIndices()).toMatchObject([{name:'demo',health:'yellow',docsCount:24}]);
  });
});

it('Redis 包经回环 RESP 夹具获取数据库和键值元信息',async()=>{
  const bulk = (s:string) => '$'+Buffer.byteLength(s)+'\r\n'+s+'\r\n';
  const server = tcpServer(socket=>{
    let text='';
    socket.on('data',chunk=>{
      text+=chunk.toString();
      while (text) {
        const parts=text.split('\r\n');
        const words=Number(parts[0].slice(1));
        if(!words || parts.length<words*2+2) break;
        const [op,key]=Array.from({length:words},(_,i)=>parts[2+2*i].toLowerCase());
        text=parts.slice(words*2+1).join('\r\n');
        const reply:Record<string,string>={
          ping:'+PONG\r\n', info:bulk(key==='keyspace'?'db0:keys=1':'redis_version:7.0.0\r\nloading:0\r\n'),
          config:'*2\r\n'+bulk('databases')+bulk('2'),scan:'*2\r\n'+bulk('0')+'*1\r\n'+bulk('demo:a'),
          dbsize:':1\r\n',type:'+string\r\n',ttl:':120\r\n',select:'+OK\r\n',quit:'+OK\r\n',client:'+OK\r\n',
        };
        socket.write(reply[op] ?? '-ERR unexpected test command\r\n');
        if(op==='quit') socket.end();
      }
    });
  });
  await exercise('redis',server,async(registry,{id})=>{
    const redis=registry.getRedisAdapter(id);
    expect(await redis.getDatabases()).toEqual([{index:0,keyCount:1},{index:1,keyCount:0}]);
    expect(await redis.scanKeys({db:0,connectionId:id})).toMatchObject({
      cursor:'0',keys:[{key:'demo:a',type:'string',ttl:120}],totalDbSize:1,
    });
  });
});
