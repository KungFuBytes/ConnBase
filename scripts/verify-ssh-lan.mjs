// Bundle with esbuild for an isolated Linux test machine. No routes to the host or public network.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync,execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {createConnection,createServer} from 'node:net';
import {promisify} from 'node:util';
import {setTimeout as wait} from 'node:timers/promises';
import {lanAddresses,publishForward} from '../src/main/drivers/sshForward.ts';

const ip=(...args)=>execFileSync('ip',args,{timeout:15000,encoding:'utf8'}).trim();
const [mode,tag]=process.argv.slice(2);
const lan={address:'192.168.201.1',peer:'192.168.201.2'};
const other='192.168.201.3';
const path=process.argv[1];
const hostName=s=>'cbh'+s,peerName=s=>'cbp'+s;
const loopback='127.0.0.1';

function isolated(){
  assert.equal(process.platform,'linux');
  assert.equal(process.getuid(),0);
  const suffix=randomBytes(4).toString('hex'),host=hostName(suffix),peer=peerName(suffix);
  const created=[];
  try{
    for(const ns of [host,peer]){
      ip('netns','add',ns);created.push(ns);
      ip('-n',ns,'link','set','lo','up');
    }
    // Create both ends directly in the test namespaces, no link on the host.
    ip('-n',host,'link','add','example0','type','veth','peer','name','example1','netns',peer);
    ip('-n',host,'addr','add',lan.address+'/24','dev','example0');
    for(const addr of [lan.peer,other])ip('-n',peer,'addr','add',addr+'/24','dev','example1');
    ip('-n',peer,'link','set','example1','up');
    ip('-n',host,'link','set','example0','up');
    execFileSync('ip',['netns','exec',host,process.execPath,path,'host',suffix],{stdio:'inherit',timeout:35000});
  }finally{
    for(const ns of created.reverse())ip('netns','del',ns);
  }
}
function requireNamespace(name){
  assert.match(tag,/^[a-f0-9]{8}$/);
  assert.equal(ip('netns','identify'),name);
  assert.equal(ip('route','show','default'),'');
}
async function listen(server,port=0){
  server.listen(port,loopback);await once(server,'listening');
  return server.address().port;
}
async function client(){
  requireNamespace(peerName(tag));
  const [, , , ,source,rawPort,mode]=process.argv;
  const port=Number(rawPort);
  assert.ok([other,lan.peer].includes(source)&&port>=1024&&port<=65535);
  const socket=createConnection({host:lan.address,localAddress:source,port});
  let response='',failure;
  socket.on('data',data=>{
    response+=data;
    if(mode==='hold'||mode==='loss')process.stdout.write('received');
    else socket.end();
  });
  socket.on('error',e=>{failure=e.code;});
  if(mode==='loss')process.stdin.once('data',()=>socket.destroy());
  socket.setTimeout(mode==='loss'?6000:2200,()=>{failure='timeout';socket.destroy();});
  socket.on('connect',()=>socket.write('sample'));
  await new Promise(resolve=>socket.on('close',resolve));
  if(mode==='hold'||mode==='loss'){
    process.stdin.pause();
    assert.equal(response,'sample');
    assert.notEqual(failure,'timeout');
  }
  else if(mode==='allow')assert.equal(response,'sample');
  else{
    assert.equal(response,'');
    assert.notEqual(failure,'timeout');
    if(mode==='closed')assert.equal(failure,'ECONNREFUSED');
  }
}
async function serve(){
  requireNamespace(hostName(tag));
  for(let i=0;i<40&&!lanAddresses().includes(lan.address);i++)await wait(50);
  assert.deepEqual(lanAddresses(),[lan.address]);
  let count=0,lost=0,approved=0,active=false;
  const live=new Set();
  const server=createServer(socket=>{
    count++;live.add(socket);
    socket.once('close',()=>live.delete(socket)).on('error',()=>socket.destroy());
    socket.pipe(socket);
  });
  const localPort=await listen(server);
  const holder=createServer(s=>s.destroy());
  const fixed=await listen(holder);
  await new Promise(resolve=>holder.close(resolve));
  const channel={localHost:loopback,localPort,close:async()=>{}};
  const ctl=new AbortController();
  const command=(address,port,expected)=>['netns','exec',peerName(tag),process.execPath,path,'client',tag,address,String(port),expected];
  const probe=(address,port,expected)=>promisify(execFile)('ip',command(address,port,expected),{timeout:5000});
  const hold=async (port,mode='hold')=>{
    const child=spawn('ip',command(lan.peer,port,mode),{timeout:8000,stdio:['pipe','pipe','inherit']});
    child.stdin.on('error',()=>{});
    const done=once(child,'exit');
    const ready=await Promise.race([once(child.stdout,'data'),done]);
    assert.equal(ready[0]?.toString(),'received');
    return async()=>{
      if(mode==='loss')child.stdin.end('verified');
      assert.deepEqual(await done,[0,null]);
    };
  };
  const open=(spec,approve)=>publishForward(spec,channel,ctl.signal,()=>active,()=>lost++,approve);
  const permit=async(chosen,port)=>{
    assert.deepEqual(chosen,lan);
    await probe(lan.peer,port,'closed');
    approved++;
    return true;
  };
  let forward;
  try{
    await assert.rejects(open({lan,port:fixed},async()=>false),{code:'SSH_LAN_DECLINED'});
    await probe(lan.peer,fixed,'closed');
    // A collision on the second interface must also release the first listener.
    holder.listen(fixed,lan.address);await once(holder,'listening');
    await assert.rejects(open({lan,port:fixed},async()=>true),{code:'SSH_PORT_BUSY'});
    await new Promise(resolve=>holder.close(resolve));
    assert.equal(await listen(holder,fixed),fixed);
    await new Promise(resolve=>holder.close(resolve));
    console.log('PASS occupied LAN port rolls back the loopback listener');
    forward=await open({lan,port:fixed},permit);
    await probe(lan.peer,fixed,'deny');
    active=true;
    await probe(other,fixed,'deny');
    assert.equal(count,0);
    await probe(lan.peer,fixed,'allow');
    assert.equal(count,1);
    const local=createConnection(fixed,loopback);
    local.on('error',()=>local.destroy());
    local.write('host');
    assert.equal((await once(local,'data'))[0].toString(),'host');
    const checkPeerClosed=await hold(fixed);
    const closed=once(local,'close');
    forward.stop();await closed;await checkPeerClosed();
    await probe(lan.peer,fixed,'closed');
    console.log('PASS isolated LAN, no listener before consent, only exact peer can send, local client closed and fixed port released');
    forward=await open({lan},permit);
    assert.equal(approved,2);
    await probe(lan.peer,localPort,'allow');
    await probe(other,localPort,'deny');
    assert.equal(count,4);
    const finishPeer=await hold(localPort,'loss');
    assert.equal(live.size,1);
    ip('address','del',lan.address+'/24','dev','example0');
    for(let i=0;i<32&&!lost;i++)await wait(100);
    assert.equal(lost,1);
    // With its route gone the host cannot deliver FIN to the peer. Verify termination
    // at the tunnel end, then release the test process in the other namespace.
    for(let i=0;i<20&&live.size;i++)await wait(25);
    assert.equal(live.size,0);
    await finishPeer();
    assert.equal(forward.failure?.code,'SSH_LAN_ADDRESS');
    ip('address','add',lan.address+'/24','dev','example0');
    await probe(lan.peer,localPort,'closed');
    console.log('PASS random LAN port, fresh approval, adapter removal closes the upstream session and listener and reattachment never reopens it');
  }finally{
    ctl.abort();forward?.stop();server.close();
  }
}

async function main(){
  if(mode==='--isolated')return isolated();
  if(mode==='host')return serve();
  if(mode==='client')return client();
  throw Error('Use --isolated on a disposable Linux test machine with iproute2.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
