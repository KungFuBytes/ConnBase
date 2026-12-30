// Launch a separately supplied gateway on loopback for the optional real-route acceptance run.
import {spawn,execFileSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {join,resolve} from 'node:path';

export async function startTestTunnel(home,target,env){
  const entry=process.env.CONNBASE_TEST_HTTP_TUNNEL;
  if(!entry||target.host!=='127.0.0.1')throw Error('Expected a local test service and loopback destination');
  const dir=join(home,'tunnel-'+target.port);
  await mkdir(dir);
  const host='127.0.0.1',key='server.key',cert='test.crt',file=join(dir,'service.json');
  execFileSync(process.env.CONNBASE_TEST_OPENSSL||'openssl',[
    'req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert,
  ],{cwd:dir,stdio:'pipe',timeout:15000,windowsHide:true});
  const socket=createServer().listen(0,host);
  await once(socket,'listening');
  const port=socket.address().port;
  await new Promise(done=>socket.close(done));
  const draft={host,port,token:randomBytes(32).toString('hex')};
  const save=()=>writeFile(file,JSON.stringify({key,cert,listenHost:host,listenPort:port,
    targetHost:host,targetPort:target.port,tokenSha256:createHash('sha256').update(draft.token).digest('hex')}),{mode:0o600});
  await save();
  let service;
  const close=async()=>{
    if(!service?.pid||service.exitCode!==null||service.signalCode!==null)return;
    const ended=once(service,'exit');
    service.kill();
    await ended;
  };
  const start=async()=>{
    service=spawn(process.execPath,[resolve(entry),file],{env,cwd:dir,windowsHide:true,stdio:['ignore','pipe','ignore']});
    await new Promise((done,reject)=>{
      const fail=()=>{clearTimeout(timer);reject(Error('Test gateway startup failed'));};
      const timer=setTimeout(fail,10000);
      service.once('error',fail).once('exit',fail);
      service.stdout.once('data',()=>{
        clearTimeout(timer);
        service.off('exit',fail);
        done();
      });
    });
  };
  try{await start();}catch(error){await close();throw error;}
  const rotate=async()=>{
    await close();
    draft.token=randomBytes(32).toString('hex');
    await save();
    await start();
  };
  return {draft,ca:join(dir,cert),drop:close,start,close,rotate};
}
