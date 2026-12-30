// Only starts a new process with a private data directory. Never accepts a server URL.
import mysql from 'mysql2/promise';
import {createServer} from 'node:net';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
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

export async function startIsolatedMysql({rowImage='FULL',logging=true,binlogTls=false,activity=false,slowLog=false,secondDatabase=false,foreignTarget=false,limitedTriggerTarget=false,partialRevokes=false,nonStrict=false,replacement=false,routines=false}={}){
  if (!['FULL','MINIMAL'].includes(rowImage)) throw Error('Unsupported test row image.');
  const home=process.env.CONNBASE_TEST_MYSQL_HOME;
  if (!home) throw Error('Set CONNBASE_TEST_MYSQL_HOME to the local MySQL 8 distribution.');
  const bin=await realpath(join(home,'bin',process.platform==='win32'?'mysqld.exe':'mysqld'));
  const port=await ephemeralPort();
  const root=await mkdtemp(join(tmpdir(),'connbase-only-mysql-'));
  const dataDir=join(root,'data'), init=join(root,'init.sql'), log=join(root,'test.log');
  const credentials=user=>({host,port,user,password:token(),database:'shop'});
  const options=credentials('cb_test'),reader=credentials('cb_logs'),limited=credentials('cb_read'),listing=credentials('cb_list');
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
    // MySQL's generated certificate lacks loopback names. Issue a test leaf using this
    // disposable server's own CA so the desktop can verify identity on the first login.
    const certArgs=[];
    if (binlogTls) {
      const openssl=(...args)=>promisify(execFile)(process.env.CONNBASE_TEST_OPENSSL || 'openssl',args,
        {cwd:dataDir,windowsHide:true,timeout:15000});
      await writeFile(join(dataDir,'loopback.ext'),
        'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n');
      await openssl('req','-new','-key','server-key.pem','-subj','/CN=localhost','-out','loopback.csr');
      await openssl('x509','-req','-in','loopback.csr','-CA','ca.pem','-CAkey','ca-key.pem',
        '-set_serial','1234','-days','2','-extfile','loopback.ext','-out','loopback.pem');
      certArgs.push('--ssl-ca=ca.pem','--ssl-cert=loopback.pem','--ssl-key=server-key.pem');
    }
    await writeFile(init,[
      "ALTER USER 'root'@'localhost' IDENTIFIED BY '"+token()+"';",
      'CREATE DATABASE shop CHARACTER SET utf8mb4;',
      ...provision(options,'ALL'),...provision(reader,'SELECT'),...provision(limited,'SELECT'),...provision(listing,'SELECT'),
      "GRANT REPLICATION CLIENT ON *.* TO 'cb_list'@'127.0.0.1';",
      "GRANT RELOAD, REPLICATION CLIENT, REPLICATION SLAVE ON *.* TO 'cb_test'@'127.0.0.1';",
      ...(replacement ? ["GRANT SELECT, PROCESS ON *.* TO 'cb_test'@'127.0.0.1';"] : []),
      ...(limitedTriggerTarget ? [
        'CREATE TABLE shop.cb_hidden_target (id INT PRIMARY KEY, label VARCHAR(40) NOT NULL) ENGINE=InnoDB;',
        "GRANT INSERT ON shop.cb_hidden_target TO 'cb_read'@'127.0.0.1';"
      ] : []),
      ...(foreignTarget ? [
        'CREATE DATABASE fk_target CHARACTER SET utf8mb4;',
        ...(replacement?["GRANT LOCK TABLES ON fk_target.* TO 'cb_test'@'127.0.0.1';"]:[]),
        "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, TRIGGER, REFERENCES ON fk_target.* TO 'cb_test'@'127.0.0.1';"
      ] : []),
      ...(secondDatabase ? [
        'CREATE DATABASE shopmirror CHARACTER SET utf8mb4;',
        ...(routines?["GRANT CREATE ROUTINE ON shopmirror.* TO 'cb_test'@'127.0.0.1';"]:[]),
        "GRANT SELECT, INSERT, UPDATE, CREATE ON shopmirror.* TO 'cb_test'@'127.0.0.1';"
      ] : []),
      ...(activity ? [
        "GRANT PROCESS ON *.* TO 'cb_test'@'127.0.0.1';",
        ...['setup_consumers','events_statements_current','threads','data_lock_waits'].map(table=>
          "GRANT SELECT ON performance_schema."+table+" TO 'cb_test'@'127.0.0.1';")
      ] : []),
      "GRANT REPLICATION CLIENT, REPLICATION SLAVE ON *.* TO 'cb_logs'@'127.0.0.1';"
    ].join('\n')+'\n',{mode:0o600});
    start(...certArgs,'--bind-address='+host,'--port='+port,'--mysqlx=0','--skip-name-resolve',
       ...(slowLog ? ['--slow-query-log=ON','--slow-query-log-file=slow-test.log','--long-query-time=0.02','--log-output=FILE'] : []),
       ...(limitedTriggerTarget || routines ? ['--log-bin-trust-function-creators=1'] : []),
       ...(partialRevokes ? ['--partial-revokes=ON'] : []),
       ...(nonStrict ? ['--sql-mode=NO_ENGINE_SUBSTITUTION','--innodb-strict-mode=OFF'] : []),
       ...(logging ? ['--log-bin=cb-test-bin','--binlog-format=ROW','--binlog-row-image='+rowImage] : ['--skip-log-bin']),
       '--init-file='+init);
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
        if (Boolean(info.enabled)!==logging || !/^8\./.test(info.version) || await realpath(info.path)!==await realpath(dataDir)) {
          throw Error('Isolated MySQL identity or version mismatch');
        }
        for(const account of binlogTls ? [] : [reader,limited]) {
          const session=await mysql.createConnection({...account,ssl});
          await session.end();
        }
        await rm(init);
        return {options,reader,limited,listing,dataDir,caPath:join(dataDir,'ca.pem'),close};
      } finally {await connection.end();}
    }
    throw await failure();
  }catch(e){await close();throw e;}
}
