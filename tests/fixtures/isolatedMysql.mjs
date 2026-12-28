// Only starts a new process with a private data directory. Never accepts a server URL.
import mysql from 'mysql2/promise';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp, writeFile, rm, readFile, realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';

const host='127.0.0.1';
const token=()=>randomBytes(24).toString('hex');

async function ephemeralPort() {
  const listener=createServer().listen(0,host);
  await once(listener,'listening');
  const port=listener.address().port;
  await new Promise(done=>listener.close(done));
  return port;
}

export async function startIsolatedMysql({rowImage='FULL'}={}){
  if (!['FULL','MINIMAL'].includes(rowImage)) throw Error('Unsupported test row image.');
  const home=process.env.CONNBASE_TEST_MYSQL_HOME;
  if (!home) throw Error('Set CONNBASE_TEST_MYSQL_HOME to the local MySQL 8 distribution.');
  const bin=await realpath(join(home,'bin',process.platform==='win32'?'mysqld.exe':'mysqld'));
  const port=await ephemeralPort();
  const root=await mkdtemp(join(tmpdir(),'connbase-only-mysql-'));
  const dataDir=join(root,'data'), init=join(root,'init.sql'), log=join(root,'test.log');
  const credentials=user=>({host,port,user,password:token(),database:'shop'});
  const options=credentials('cb_test'),reader=credentials('cb_logs'),limited=credentials('cb_read');
  const provision=(c,rights)=>[
    "CREATE USER '"+c.user+"'@'127.0.0.1' IDENTIFIED BY '"+c.password+"';",
    "GRANT "+rights+" ON shop.* TO '"+c.user+"'@'127.0.0.1';"
  ];
  let server,exited;
  const start=(...args)=>{
    server=spawn(bin,['--no-defaults',...(process.platform==='win32'?['--no-monitor']:[]),'--basedir='+resolve(home),'--datadir='+dataDir,
      '--log-error='+log,'--secure-file-priv=NULL',...args],{cwd:root,windowsHide:true,stdio:'ignore'});
    exited=once(server,'exit').then(([code])=>code,()=>-1);
  };
  const failure=async()=>{
    const logText=await readFile(log,'utf8').catch(()=>'');
    // Include stable server error numbers only. The init file contains credentials.
    return Error('Temporary MySQL did not start. '+(logText.match(/MY-\d+/g)||[]).slice(-5).join(' '));
  };
  const close=async()=>{
    if(server?.pid && server.exitCode===null && server.signalCode===null){
      server.kill();
      await exited;
    }
    await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  };
  try{
    start('--initialize-insecure');
    const timer=AbortSignal.timeout(90000);
    const initProc=server;
    timer.addEventListener('abort',()=>{if(initProc.exitCode===null)initProc.kill()},{once:true});
    if(await exited!==0)throw await failure();
    await writeFile(init,[
      "ALTER USER 'root'@'localhost' IDENTIFIED BY '"+token()+"';",
      'CREATE DATABASE shop CHARACTER SET utf8mb4;',
      ...provision(options,'ALL'),...provision(reader,'SELECT'),...provision(limited,'SELECT'),
      "GRANT RELOAD, REPLICATION CLIENT, REPLICATION SLAVE ON *.* TO 'cb_test'@'127.0.0.1';",
      "GRANT REPLICATION CLIENT, REPLICATION SLAVE ON *.* TO 'cb_logs'@'127.0.0.1';"
    ].join('\n')+'\n',{mode:0o600});
    start('--bind-address='+host,'--port='+port,'--mysqlx=0','--skip-name-resolve',
       '--log-bin=cb-test-bin','--binlog-format=ROW','--binlog-row-image='+rowImage,'--init-file='+init);
    const ca=await readFile(join(dataDir,'ca.pem'),'utf8');
    const ssl={ca,rejectUnauthorized:true};
    const deadline=Date.now()+60000;
    while (Date.now()<deadline && server.exitCode===null) {
      let connection;
      try {
        connection=await mysql.createConnection({...options,ssl,connectTimeout:1100});
      } catch(e) {if(!['ECONNREFUSED','ETIMEDOUT','ECONNRESET','PROTOCOL_CONNECTION_LOST'].includes(e.code))throw Error('Isolated test connection: '+e.code);await delay(180);continue;}
      try {
        const [[info]]=await connection.query('SELECT @@datadir AS path, @@log_bin AS enabled, VERSION() AS version');
        if (!info.enabled || !/^8\./.test(info.version) || await realpath(info.path)!==await realpath(dataDir)) {
          throw Error('Isolated MySQL identity or version mismatch');
        }
        for(const account of [reader,limited]) {
          const session=await mysql.createConnection({...account,ssl});
          await session.end();
        }
        await rm(init);
        return {options,reader,limited,dataDir,close};
      } finally {await connection.end();}
    }
    throw await failure();
  }catch(e){await close();throw e;}
}
