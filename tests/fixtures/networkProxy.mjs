// Local test double with exactly one fixed loopback destination, never an open proxy.
import {createConnection,createServer} from 'node:net';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';

export async function startProxy(kind,targetPort,{auth=true,behavior='pass',host='127.0.0.1',port=targetPort}={}) {
  const sockets=new Set(),attempts=[];
  const password=randomUUID();
  const login=auth?{auth:'password',username:'network_test',password}:{auth:'none',username:''};
  const own=socket=>{
    sockets.add(socket);
    socket.on('error',()=>socket.destroy()).once('close',()=>sockets.delete(socket));
    return socket;
  };
  const server=createServer(socket=>{
    own(socket);
    let stage=0,bytes=Buffer.alloc(0);
    const accept=(address,number,success)=>{
      attempts.push([address,number]);
      socket.off('data',onData);
      if(address!==host || number!==port || behavior==='reject'){
        socket.end(kind==='socks5'?Buffer.from([5,2,0,1,0,0,0,0,0,0]):'HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const upstream=own(createConnection(targetPort,'127.0.0.1'));
      socket.once('close',()=>upstream.destroy());
      upstream.once('close',()=>socket.destroy());
      upstream.once('connect',()=>{
        socket.write(success);
        socket.pipe(upstream).pipe(socket);
      });
    };
    function onData(chunk){
      if(behavior==='stall')return;
      bytes=Buffer.concat([bytes,chunk]);
      if(bytes.length>8192)return socket.destroy();
      if(kind==='http-connect'){
        const headers=bytes.toString('latin1');
        if(!headers.includes('\r\n\r\n'))return;
        const first=/^CONNECT ([^\s]+):(\d+) HTTP\/1\.1\r\n/.exec(headers);
        if(!first)return socket.destroy();
        const authorization=/\r\nProxy-Authorization: Basic ([^\r\n]+)/i.exec(headers)?.[1];
        if(authorization!==(auth?Buffer.from(login.username+':'+password).toString('base64'):undefined)){
          socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
          return;
        }
        return accept(first[1],Number(first[2]),'HTTP/1.1 200 OK\r\n\r\n');
      }
      if(stage===0){
        if(bytes.length<3)return;
        const method=auth?2:0;
        if(!bytes.equals(Buffer.from([5,1,method])))return socket.end(Buffer.from([5,255]));
        stage=auth?1:2;
        bytes=Buffer.alloc(0);
        socket.write(Buffer.from([5]));
        setTimeout(()=>socket.write(Buffer.from([behavior==='downgrade'?0:method])),4);
        return;
      }
      if(stage===1){
        if(bytes.length<3 || bytes.length<3+bytes[1]+bytes[2+bytes[1]])return;
        if(bytes[0]!==1 || bytes.subarray(2,2+bytes[1]).toString()!==login.username ||
          bytes.subarray(3+bytes[1]).toString()!==password)return socket.end(Buffer.from([1,1]));
        bytes=Buffer.alloc(0);
        stage=2;
        return socket.write(Buffer.from([1,0]));
      }
      if(bytes.length<7)return;
      const family=bytes[3];
      const length=family===1?4:family===4?16:1+bytes[4];
      if(bytes.length<6+length)return;
      if(bytes[0]!==5||bytes[1]!==1||bytes[2]!==0)return socket.destroy();
      const addr=family===1?bytes.subarray(4,8).join('.'):family===4?bytes.subarray(4,20).toString('hex'):
        bytes.subarray(5,4+length).toString();
      accept(addr,bytes.readUInt16BE(4+length),Buffer.from([5,0,0,3,1,120,0,0]));
    }
    socket.on('data',onData);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const drop=()=>{for(const s of sockets)s.destroy();};
  return {draft:{name:'Local '+kind,env:'dev',kind,host:'127.0.0.1',port:server.address().port,...login},
    attempts,drop,count:()=>sockets.size,async close(){drop();await new Promise(resolve=>server.close(resolve));}};
}
