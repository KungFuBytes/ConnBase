import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {generateKeyPairSync,sign} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CatalogFeed,downloadCatalog} from '../src/main/tools/catalogFeed';
import {catalogLimit,signCatalog} from '../src/main/tools/publishers';
import {LocalToolStore} from '../src/main/tools/localTools';
import {catalogAddress} from '../src/shared/utils/catalogAddress';
import {testCrypto} from './fixtures/testCrypto';

const address='https://updates.example.org/connbase/publishers.cbtrust';
const other='https://mirror.example.org:8443/catalog.cbtrust';
const {publicKey,privateKey}=generateKeyPairSync('ed25519');
const authority=String(publicKey.export({type:'spki',format:'pem'}));
const packet=(serial:number,keys:string[]=[])=>signCatalog({serial,releases:[],revokedVersions:[],revokedKeys:keys},
  body=>sign(null,body,privateKey),authority);
const revoked='a'.repeat(64);
const response=(data:Buffer)=>new Response(new Uint8Array(data));
let dir:string,store:LocalToolStore,feed:CatalogFeed,source:string;
const notify=vi.fn();
const request=vi.fn<typeof fetch>();
const apply=vi.fn((bytes:Buffer)=>{
  if(store.publisherCurrent(bytes))return;
  const preview=store.previewPublisherCatalog(bytes);
  store.applyPublisherCatalog(bytes);
  return preview;
});
const create=()=>new CatalogFeed(dir,testCrypto(dir),apply,notify,request);
beforeEach(()=>{
  vi.useFakeTimers();
  vi.clearAllMocks();request.mockReset();
  dir=mkdtempSync(join(tmpdir(),'connbase-feed-'));
  source=join(dir,'publisher-feed.json');
  store=new LocalToolStore(dir,authority);
  feed=create();feed.start();
});
afterEach(()=>{feed.close();vi.useRealTimers();rmSync(dir,{recursive:true,force:true,maxRetries:4});});

it('accepts explicit HTTPS catalog addresses without embedded credentials, queries, fragments or traversal',()=>{
  for(const url of [address,other,'https://raw.githubusercontent.com/org/repo/main/releases/latest.cbtrust'])
    expect(catalogAddress(url)).toBe(url);
  const withLogin=new URL(address);
  withLogin.username='fixture';
  withLogin.password='unused';
  for(const url of [null,0,{},'http://example.org/a.cbtrust',address+'?',address+'#',address+'?format=binary',address+'#fragment',
    withLogin.href,'https://@example.org/a.cbtrust','https://host/a/../b.cbtrust','https://host/a%2fb.cbtrust',
    'https://host/a.cbp','https://a\\b/c.cbtrust',address+'\n','https://host/'+('x'.repeat(2100))+'.cbtrust'])
    expect(catalogAddress(url)).toBeUndefined();
});

it('uses one credential-free request and rejects redirects, partial files and over-limit headers or chunks',async()=>{
  const signal=new AbortController().signal;
  request.mockResolvedValueOnce(response(packet(1)));
  expect(await downloadCatalog(address,signal,request)).toEqual(packet(1));
  expect(request).toHaveBeenCalledWith(address,expect.objectContaining({
    signal,redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',
    headers:{'Accept-Encoding':'identity'},
  }));
  for(const rejected of [new Response(null,{status:302,headers:{location:other}}),new Response('x',{status:206}),
    new Response('x',{headers:{'content-length':String(catalogLimit+1)}}),new Response('x',{headers:{'content-length':'55'}}),
    new Response('x',{headers:{'content-encoding':'gzip'}}),new Response(new Uint8Array(catalogLimit+1))]){
    request.mockResolvedValueOnce(rejected);
    await expect(downloadCatalog(address,signal,request)).rejects.toThrow();
  }
  expect(request).toHaveBeenCalledTimes(7);
  await expect(downloadCatalog('http://host/file.cbtrust',signal,request)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(7);
});

it('persists only a verified source, refreshes on unlock and every six hours, and ignores identical signed bytes',async()=>{
  await vi.advanceTimersByTimeAsync(7*3600_000);
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(response(packet(1)));
  await feed.refresh(address);
  expect(feed.state()).toMatchObject({url:address,running:false});
  expect(readFileSync(source,'utf8')).not.toContain(address);
  expect(store.publisherStatus().serial).toBe(1);
  const pending=store.previewPublisherCatalog(packet(2));
  const write=vi.spyOn(store,'applyPublisherCatalog');
  feed.close();feed=create();feed.start();feed.start();
  request.mockResolvedValueOnce(response(packet(1)));
  await vi.advanceTimersByTimeAsync(5000);
  expect(write).not.toHaveBeenCalled();
  expect(feed.state().error).toBeUndefined();
  expect(store.previewPublisherCatalog(packet(2))).toEqual(pending);
  request.mockResolvedValueOnce(response(packet(2,[revoked])));
  await vi.advanceTimersByTimeAsync(6*3600_000);
  expect(store.publisherStatus()).toMatchObject({serial:2,revokedKeys:1});
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({url:address,running:false}),expect.objectContaining({serial:2}));
  expect(request).toHaveBeenCalledTimes(3);
  feed.disable();feed.close();feed=create();feed.start();
  await vi.advanceTimersByTimeAsync(7*3600_000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(feed.state().url).toBeNull();
  expect(store.publisherStatus().serial).toBe(2);
});

it('rejects forks, tampering, rollback and removed revocations, retains the approved mirror and retries after failure',async()=>{
  const bytes=packet(2,[revoked]);
  request.mockResolvedValueOnce(response(bytes));await feed.refresh(address);
  const original=readFileSync(source);
  const invalid=Buffer.from(packet(3,[revoked]));invalid[0]^=1;
  for(const next of [packet(2),packet(1),invalid,packet(3)]){
    request.mockResolvedValueOnce(response(next));
    await feed.refresh(other);
    expect(feed.state().url).toBe(address);
    expect(feed.state().error).toBeTruthy();
    expect(readFileSync(source)).toEqual(original);
    expect(readFileSync(join(dir,'publishers.cbtrust'))).toEqual(bytes);
  }
  request.mockRejectedValueOnce(Error('private-host xyz'));
  await feed.refresh();
  expect(feed.state().error).not.toContain('private-host');
  request.mockResolvedValueOnce(response(packet(4,[revoked])));
  await vi.advanceTimersByTimeAsync(15*60_000);
  expect(request.mock.lastCall?.[0]).toBe(address);
  expect(store.publisherStatus().serial).toBe(4);
  expect(feed.state().error).toBeUndefined();
});

it('cancels on lock or unsubscribe, prevents overlapping downloads and ignores late replies',async()=>{
  request.mockResolvedValueOnce(response(packet(1)));await feed.refresh(address);
  for(const lock of [true,false]){
    let finish!:(r:Response)=>void;
    request.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    const pending=feed.refresh();
    const signal=request.mock.lastCall?.[1]?.signal;
    expect(feed.state().running).toBe(true);
    await expect(feed.refresh()).rejects.toThrow();
    if(lock)feed.close();else feed.disable();
    expect(signal?.aborted).toBe(true);
    const count=notify.mock.calls.length;
    if(lock)feed.start();
    finish(response(packet(2)));
    await pending;
    expect(notify).toHaveBeenCalledTimes(count);
    expect(store.publisherStatus().serial).toBe(1);
  }
});

it('refuses corrupt or changed preferences without overwriting the file or sending requests',async()=>{
  for(const s of ['{}','{"version":0,"url":"'+address+'"}','broken']){
    feed.close();writeFileSync(source,s);feed=create();feed.start();
    expect(feed.state().invalid).toBe(true);
    await expect(feed.refresh(address)).rejects.toThrow();
    expect(()=>feed.disable()).toThrow();
    expect(readFileSync(source,'utf8')).toBe(s);
  }
  await vi.advanceTimersByTimeAsync(30000);
  expect(request).not.toHaveBeenCalled();
});

it('aborts a stalled download and schedules a retry without replacing the catalog',async()=>{
  request.mockResolvedValueOnce(response(packet(1)));await feed.refresh(address);
  request.mockImplementationOnce((_url,options)=>new Promise((_resolve,reject)=>{
    options!.signal!.addEventListener('abort',()=>reject(Error('timed out')));
  }));
  const busy=feed.refresh();
  await vi.advanceTimersByTimeAsync(25000);
  await busy;
  expect(feed.state().error).toContain('超时');
  expect(feed.state().nextAt).toBe(Date.now()+15*60_000);
  expect(store.publisherStatus().serial).toBe(1);
});

it('leaves a damaged local catalog untouched even if a newer signed catalog is available',async()=>{
  request.mockResolvedValueOnce(response(packet(1)));await feed.refresh(address);
  const file=join(dir,'publishers.cbtrust');
  writeFileSync(file,'damaged');
  request.mockResolvedValueOnce(response(packet(2)));await feed.refresh();
  expect(feed.state().error).toContain('保留原文件');
  expect(readFileSync(file,'utf8')).toBe('damaged');
  expect(()=>store.publisherStatus()).toThrow();
});

it('checks an updated mirror before switching and never persists the address as plaintext',async()=>{
  request.mockResolvedValueOnce(response(packet(1)));await feed.refresh(address);
  request.mockResolvedValueOnce(response(packet(1)));await feed.refresh(other);
  feed.close();feed=create();feed.start();
  expect(feed.state().url).toBe(other);
  expect(readFileSync(source,'utf8')).not.toContain(other);
  request.mockResolvedValueOnce(response(packet(2)));
  await vi.advanceTimersByTimeAsync(5000);
  expect(request.mock.lastCall?.[0]).toBe(other);
  expect(store.publisherStatus().serial).toBe(2);
});

it('does not write a catalog if the stored approval changes during the request',async()=>{
  request.mockResolvedValueOnce(response(packet(1)));await feed.refresh(address);
  request.mockImplementationOnce(async()=>{writeFileSync(source,'changed');return response(packet(2));});
  await feed.refresh();
  expect(readFileSync(source,'utf8')).toBe('changed');
  expect(feed.state().invalid).toBe(true);
  expect(store.publisherStatus().serial).toBe(1);
});
