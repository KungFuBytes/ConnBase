import { WebSessions } from './webSessions';
import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import css from '../../design-system/connbase.css';
import { html, style, webClient } from './webClient';
import type { Profile } from './profile';
import { isRecord } from '../main/tools/localToolPackage';

async function message(req: IncomingMessage) {
  let size=0;
  const chunks:Buffer[]=[];
  for await (const chunk of req) {
    size+=chunk.length;
    if (size>4096) throw Error();
    chunks.push(chunk);
  }
  const input:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!isRecord(input) || Object.keys(input).length!==2 || typeof input.name!=='string' || !isRecord(input.args)) throw Error();
  return {name:input.name,args:input.args};
}

export async function serve(profile:Profile,port:number) {
  if (process.env.CONNBASE_WEB_TOKEN!==undefined) throw Error('已停用 CONNBASE_WEB_TOKEN。请移除该变量并使用独立配置中的 webGrants。');
  const sessions=new WebSessions(profile);
  let origin='',pending=0;
  let readiness:Promise<boolean>|undefined;
  let tail=Promise.resolve();
  const server=createServer({requestTimeout:10000,headersTimeout:8000},async (req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const send=(code:number,body='',mime='text/plain')=>{
      res.writeHead(code,{'Content-Type':mime+'; charset=utf-8'});
      res.end(body);
    };
    if (!origin || 'http://'+req.headers.host!==origin || (req.headers.origin && req.headers.origin!==origin)) return send(403);
    if (req.method==='GET') {
      if(req.url==='/ready'){
        readiness??=sessions.ready().finally(()=>{readiness=undefined;});
        return send(await readiness?204:503);
      }
      if (req.url==='/') return send(200,html,'text/html');
      if (req.url==='/app.css') return send(200,css+style,'text/css');
      if (req.url==='/app.js') return send(200,'('+webClient.toString()+')();','text/javascript');
      return send(404);
    }
    if (req.method!=='POST' || !['/login','/logout','/check','/read'].includes(req.url??'') || req.headers.origin!==origin ||
        req.headers['content-type']!=='application/json') return send(403);
    const key=/^Bearer ([a-zA-Z0-9_-]{32,256})$/.exec(req.headers.authorization??'')?.[1];
    if (!key) return send(401);
    if (req.url==='/logout') { sessions.logout(key); return send(204); }
    if (pending>=8) return send(429);
    pending++;
    try {
      if (req.url==='/login') {
        const session=await sessions.login(key);
        return session ? send(200,JSON.stringify(session),'application/json') : send(401);
      }
      if (req.url==='/check') return send(await sessions.check(key)?204:401);
      const {name,args}=await message(req);
      // A queued request may lose access both while waiting and while the driver is reading.
      const job=tail.then(async()=>{
        if (res.destroyed || res.writableEnded) return;
        const result=await sessions.read(key,grant=>profile.call(name,args,grant));
        if (res.destroyed) return;
        if (result===undefined) return send(401);
        send(200,JSON.stringify(result),'application/json');
      });
      tail=job.then(()=>{},()=>{});
      await job;
    } catch { if (!res.destroyed && !res.writableEnded) send(400); }
    finally {pending--;}
  });
  server.maxConnections=32;
  const bind=process.env.CONNBASE_CONTAINER_LOOPBACK==='1'?'0.0.0.0':'127.0.0.1';
  server.listen(port,bind);
  await once(server,'listening');
  const address=server.address();
  if (!address || typeof address==='string') throw Error('无法启动 Web 工作台。');
  origin='http://127.0.0.1:'+address.port;
  console.log(origin);
  const stop=()=>{server.close();server.closeAllConnections();};
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  try { await once(server,'close'); }
  finally {process.off('SIGINT',stop);process.off('SIGTERM',stop);}
}
