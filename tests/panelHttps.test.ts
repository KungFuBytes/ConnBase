import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {beforeEach,expect,it,vi} from 'vitest';
import {isPublicAddress,sendPanelRequest} from '../src/main/plugins/panelHttps';

const net=vi.hoisted(()=>({lookup:vi.fn(),request:vi.fn()}));
vi.mock('node:dns/promises',()=>({lookup:net.lookup}));
vi.mock('node:https',()=>({request:net.request}));

const get={url:'https://api.example.org/path?limit=5',method:'GET'} as const;
const send=(signal=new AbortController().signal)=>sendPanelRequest(get,signal);
const address={address:'93.184.216.34',family:4};
const v6={address:'2606:4700:4700::1111',family:6};

beforeEach(()=>{
  vi.resetAllMocks();
  net.lookup.mockResolvedValue([v6,address]);
});

function respond(statusCode:number,headers:Record<string,string>,chunks:Buffer[]=[],complete=true){
  const res=Object.assign(new PassThrough(),{statusCode,headers,complete});
  const end=vi.fn(()=>{
    queueMicrotask(()=>{
      for(const chunk of chunks)res.write(chunk);
      res.end();
    });
  });
  net.request.mockImplementationOnce((_url,opts,callback)=>{
    queueMicrotask(()=>callback(res));
    return Object.assign(new EventEmitter(),{end});
  });
  return {res,end};
}

it('disallows non-public IPv4, IPv6, mapped, transition and mixed DNS results before opening sockets',async()=>{
  for(const blocked of ['0.0.0.0','10.1.2.3','100.64.0.2','127.0.0.1','169.254.169.254','172.16.2.3',
    '192.168.2.3','192.0.2.10','198.19.255.255','203.0.113.5','224.0.0.1','255.255.255.255',
    '::1','::ffff:127.0.0.1','fc00::1','fe80::1%1','64:ff9b::a00:1','2002::aa','2001:db8::1','3fff::1','x']){
    expect(isPublicAddress(blocked),blocked).toBe(false);
    net.lookup.mockResolvedValueOnce([address,{address:blocked,family:blocked.includes(':')?6:4}]);
    await expect(send()).rejects.toThrow(/非公网/);
  }
  net.lookup.mockResolvedValueOnce([]);
  await expect(send()).rejects.toThrow();
  expect(isPublicAddress(address.address)).toBe(true);
  expect(isPublicAddress(v6.address)).toBe(true);
  expect(net.request).not.toHaveBeenCalled();
});

it('interrupts a pending lookup and never uses late DNS answers',async()=>{
  let finish!:(value:typeof address[])=>void;
  net.lookup.mockReturnValue(new Promise(done=>{finish=done;}));
  const controller=new AbortController();
  const pending=send(controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow();
  finish([address]);
  await expect(send(controller.signal)).rejects.toThrow();
  expect(net.lookup).toHaveBeenCalledOnce();
  expect(net.request).not.toHaveBeenCalled();
});

const cors={'access-control-allow-origin':'*'};
it('pins the checked address, keeps TLS verification and exposes only allowed response fields',async()=>{
  const {end}=respond(200,{...cors,'content-type':'text/plain;charset=utf-8','set-cookie':'secret','x-private':'secret'},
    [Buffer.from([0,255]),Buffer.from([1])]);
  const reply=await sendPanelRequest({...get,method:'POST',body:'三'},new AbortController().signal);
  expect(reply).toEqual({status:200,contentType:'text/plain',bytes:new Uint8Array([0,255,1])});
  expect(end).toHaveBeenCalledWith('三');
  expect(net.lookup).toHaveBeenCalledWith('api.example.org',{all:true,verbatim:true});
  const [url,opts]=net.request.mock.calls[0];
  expect(url.href).toBe(get.url);
  expect(opts).toMatchObject({agent:false,method:'POST',family:4,servername:'api.example.org',rejectUnauthorized:true});
  const callback=vi.fn();
  opts.lookup(url.hostname,{},callback);
  expect(callback).toHaveBeenCalledWith(null,address.address,4);
  expect(opts.headers).toEqual({Origin:'null','User-Agent':'ConnBase-Panel','Accept-Encoding':'identity',
    'Content-Type':'text/plain;charset=UTF-8','Content-Length':3});
  expect(net.lookup).toHaveBeenCalledOnce();
});

it('permits IPv6-only public destinations and HEAD without downloading the announced body',async()=>{
  net.lookup.mockResolvedValueOnce([v6]);
  respond(200,{...cors,'content-length':'2097152'});
  const result=await sendPanelRequest({...get,method:'HEAD'},new AbortController().signal);
  expect(result.bytes).toHaveLength(0);
  expect(net.request.mock.calls[0][1].family).toBe(6);
});

it('rejects every redirect, non-public CORS response, encoding, truncated stream and oversize body',async()=>{
  for(const [status,headers] of [[302,{...cors,location:'https://api.example.org/other'}],
    [307,{...cors,location:'https://other.example.org/'}],[200,{}],[200,{'access-control-allow-origin':'null'}],
    [200,{...cors,'content-length':'1048577'}],[200,{...cors,'content-encoding':'gzip'}]] as const){
    const {res}=respond(status,headers);
    const reason=status===302 || status===307?/重定向/:'content-length' in headers?/1 MiB/:
      'content-encoding' in headers?/压缩/:/跨域/;
    await expect(send()).rejects.toThrow(reason);
    expect(res.destroyed).toBe(true);
  }
  respond(200,cors,[Buffer.alloc(2)],false);
  await expect(send()).rejects.toThrow();
  respond(200,cors,[Buffer.alloc(1024*1024),Buffer.alloc(1)]);
  await expect(send()).rejects.toThrow(/1 MiB/);
  expect(net.request).toHaveBeenCalledTimes(8);
});
