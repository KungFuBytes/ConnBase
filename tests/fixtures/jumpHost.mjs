import ssh2 from 'ssh2';
import {createHash,generateKeyPairSync,randomUUID} from 'node:crypto';
import {createConnection} from 'node:net';
import {once} from 'node:events';
const {Server,utils}=ssh2;

export async function startJumpHost(targetPort,{rejectForward=false,destination}={}){
  const key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs1'});
  const fingerprint='SHA256:'+createHash('sha256').update(utils.parseKey(key).getPublicSSH()).digest('base64').replace(/=+$/,'');
  const connections=new Set(),sockets=new Set();
  const observations={logins:0,forwards:0};
  const password=randomUUID();
  const jump=new Server({hostKeys:[key]},session=>{
    connections.add(session);
    session.on('close',()=>connections.delete(session));
    session.on('error',()=>session.end());
    session.on('authentication',ctx=>{
      if(ctx.method==='password'&&ctx.username==='tester'&&ctx.password===password){
        observations.logins++;
        ctx.accept();
      }else ctx.reject(['password']);
    });
    session.on('tcpip', (accept,reject,info)=>{
      observations.forwards++;
      const matches=destination?info.destIP===destination.host&&info.destPort===destination.port:
        ['mysql.internal.test','second.internal.test'].includes(info.destIP)&&info.destPort===3306;
      if(rejectForward||!matches)return reject();
      const upstream=createConnection(targetPort,'127.0.0.1');
      sockets.add(upstream);
      upstream.on('close',()=>sockets.delete(upstream));
      const channel=accept();
      upstream.on('error',()=>channel.destroy());
      channel.on('error',()=>upstream.destroy()).on('close',()=>upstream.destroy());
      channel.pipe(upstream).pipe(channel);
    });
  });
  jump.listen(0,'127.0.0.1');
  await once(jump,'listening');
  const drop=()=>{
    for(const c of connections)c.end();
    for(const s of sockets)s.destroy();
  };
  return {
    config:{enabled:true,host:'127.0.0.1',port:jump.address().port,username:'tester',authMethod:'password',password},
    fingerprint,observations,drop,
    async close(){drop();await new Promise(done=>jump.close(done));}
  };
}
