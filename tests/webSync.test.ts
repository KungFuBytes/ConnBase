import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {WebWorkspaces} from '../src/cli/webWorkspaces';
import {WebSessions} from '../src/cli/webSessions';
import type {WebGrant} from '../src/cli/profile';
import {allScope,type SyncPreview,type SyncRequest} from '../src/shared/types/sync';
import {makeDavTransport,type RemoteFile,type SyncTransport} from '../src/main/sync/transport';
import {decodeSnapshot} from '../src/main/sync/envelope';

const url='https://dav.example.test/w.zip';
const destination={kind:'webdav' as const,url,username:'fixture',secret:randomUUID()};
const request:SyncRequest={direction:'send',password:randomUUID(),destination,scope:allScope()};
const token=()=>randomBytes(32).toString('hex');
const [a,b,c]=[token(),token(),token()];
function grant(id:string,key:string):WebGrant{
  return {id,tokenSha256:createHash('sha256').update(key).digest('hex'),expiresAt:new Date(Date.now()+3600000).toISOString(),
    tables:[{connection:'sample',table:'info',operations:['schema']}],sync:{workspace:id,targets:[url],sources:[]}};
}
let root:string,dir:string,keyFile:string,work:WebWorkspaces,sessions:WebSessions,grants:WebGrant[];
let first:string,second:string,viewer:string,remote:RemoteFile|undefined,writes:number;
const read=vi.fn<SyncTransport['read']>();
const transport:SyncTransport={read,async write(_,signal,raw,etag){
  expect(signal.aborted).toBe(false);
  expect(etag).toBe(remote?.etag);
  remote={raw,etag:'"'+(++writes)+'"'};
}};
const source=vi.fn(()=>{throw Error('unexpected access');});
const profile={syncSource:source,currentWebGrants:async()=>structuredClone(grants)};
const connect=async(key:string)=>(await sessions.login(key))!.session;
const save={title:'demo',content:'select '+JSON.stringify(randomUUID()),id:'',updatedAt:''};
beforeEach(async()=>{
  root=mkdtempSync(join(tmpdir(),'cb-ws-'));dir=join(root,'vaults');keyFile=join(root,'key');
  mkdirSync(dir);writeFileSync(keyFile,token());
  grants=[grant('one',a),grant('two',b),{...grant('viewer',c),sync:null}];
  sessions=new WebSessions(profile);
  remote=undefined;writes=0;
  read.mockReset().mockImplementation(async()=>remote&&{...remote});
  work=new WebWorkspaces(profile,sessions,{dir,keyFile},transport);
  [first,second,viewer]=await Promise.all([a,b,c].map(connect));
});
afterEach(()=>{sessions.close();rmSync(root,{recursive:true,force:true});});
const state=(key=first)=>work.run(key,'state',{});
const preview=async(key:string,r:SyncRequest)=>await work.run(key,'preview',{request:r}) as SyncPreview;
const apply=(key:string,r:SyncRequest,id:string,approve=false)=>work.run(key,'apply',{request:r,id,approve});

it('rejects non-WebDAV, unapproved targets, extra fields and read-only grants before IO',async()=>{
  await expect(state(viewer)).rejects.toMatchObject({status:403});
  await expect(state('missing')).rejects.toMatchObject({status:401});
  expect(readdirSync(dir)).toEqual([]);
  for(const d of [{kind:'file'},{kind:'s3'},{kind:'snippet'}, {...destination,url:url+'x'},
    {...destination,url:'https://other.example.test/w.zip'},{...destination,profileId:'hidden'}]){
    await expect(work.run(first,'preview',{request:{...request,destination:d}})).rejects.toThrow();
    await expect(work.run(first,'saveDav',{destination:d})).rejects.toThrow();
  }
  await expect(work.run(first,'seed',{id:'bad'})).rejects.toThrow();
  expect(source).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(writes).toBe(0);
  expect(()=>makeDavTransport('unsafe\r\nheader')).toThrow();
});

it('binds local data to a grant and service key, keeps clear text out of status, preserves damaged stores',async()=>{
  await work.run(first,'saveSql',save);
  await work.run(first,'saveDav',{destination});
  const current=JSON.stringify(await state());
  expect(current).toContain('demo');
  for(const secret of [save.content,destination.secret,a,grants[0].tokenSha256])expect(current).not.toContain(secret);
  const path=join(dir,readdirSync(dir)[0],'nexusdb-store.json');
  const disk=readFileSync(path,'utf8');
  for(const secret of ['demo',save.content,destination.secret,save.title])expect(disk).not.toContain(secret);
  expect(JSON.stringify(await state(second))).not.toContain('demo');
  sessions.logout(first);
  first=await connect(a);
  expect(await state()).toMatchObject({catalog:{snippets:[{title:save.title}]}});
  sessions.close();
  const key=readFileSync(keyFile);
  writeFileSync(keyFile,token());
  work=new WebWorkspaces(profile,sessions,{dir,keyFile},transport);
  first=await connect(a);
  await expect(state()).rejects.toThrow();
  expect(readFileSync(path,'utf8')).toBe(disk);
  writeFileSync(keyFile,key);
  writeFileSync(path,'broken');
  work=new WebWorkspaces(profile,sessions,{dir,keyFile},transport);
  await expect(state()).rejects.toThrow();
  expect(readFileSync(path,'utf8')).toBe('broken');
});

it('shares desktop snapshots and conditional schedules without transferring live grants or arbitrary secrets',async()=>{
  await work.run(first,'saveSql',save);
  await work.run(first,'saveDav',{destination});
  const send={...request,scheduleMinutes:1 as const};
  const review=await preview(first,send);
  expect(review.counts).toMatchObject({snippets:1,serviceSecrets:0});
  await expect(apply(second,send,review.id)).rejects.toThrow();
  await apply(first,send,review.id);
  const decoded=await decodeSnapshot(remote!.raw,request.password);
  expect(decoded.snippets[0].content).toBe(save.content);
  expect(decoded.serviceSecrets).toEqual([]);
  const {schedule}=await state() as {schedule:{id:string}};
  await work.run(first,'saveSql',{...save,title:'second'});
  await work.run(first,'check',{id:schedule.id});
  expect(writes).toBe(2);
  const receive={...request,direction:'receive' as const};
  const restore=await preview(second,receive);
  expect(restore.titles).toContain(save.title);
  expect(await state(second)).toMatchObject({catalog:{snippets:[]}});
  await apply(second,receive,restore.id);
  expect(await state(second)).toMatchObject({catalog:{snippets:expect.arrayContaining([expect.objectContaining({title:'second'})])},schedule:null});
  await work.run(first,'stop',{id:schedule.id});
  expect(await state()).toMatchObject({schedule:null});
},20000);

it('aborts a live transfer when its grant is revoked and never applies a previous session preview',async()=>{
  await work.run(first,'saveSql',save);
  const review=await preview(first,request);
  sessions.logout(first);
  first=await connect(a);
  await expect(apply(first,request,review.id)).rejects.toThrow();
  let signal:AbortSignal|undefined;
  read.mockImplementationOnce(async(_,s)=>{
    signal=s;
    return new Promise((_,reject)=>s.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));
  });
  const pending=expect(preview(first,request)).rejects.toMatchObject({status:401});
  await vi.waitFor(()=>expect(signal).toBeDefined());
  grants.shift();
  await pending;
  expect(signal!.aborted).toBe(true);
  expect(writes).toBe(0);
  expect(await sessions.check(second)).toBeDefined();
});

it('requires separate approval for credentials on both sides, and exposes only a masked account',async()=>{
  const saved=await work.run(first,'saveDav',{destination}) as {id:string};
  const send={...request,scope:{...allScope(),serviceSecrets:['d:'+saved.id]}};
  const plan=await preview(first,send);
  expect(plan.logins).toHaveLength(1);
  expect(JSON.stringify(plan)).not.toContain(destination.secret);
  await expect(apply(first,send,plan.id)).rejects.toThrow();
  expect(writes).toBe(0);
  await apply(first,send,(await preview(first,send)).id,true);
  const receive={...request,direction:'receive' as const};
  const initial=await preview(second,receive);
  expect(initial.counts.serviceSecrets).toBe(0);
  const chosen={...receive,scope:{...allScope(),serviceSecrets:['r0']}};
  const selected=await work.run(second,'preview',{id:initial.id,request:chosen}) as SyncPreview;
  expect(selected.counts.serviceSecrets).toBe(1);
  expect(JSON.stringify(selected)).not.toContain(destination.secret);
  await expect(apply(second,chosen,selected.id)).rejects.toThrow();
  await apply(second,chosen,(await preview(second,chosen)).id,true);
  expect(await state(second)).toMatchObject({accounts:[{url,account:'f***'}]});
},20000);

it('rechecks the grant after decryption and before local restore even without a browser poll',async()=>{
  await work.run(first,'saveSql',save);
  await apply(first,request,(await preview(first,request)).id);
  const receive={...request,direction:'receive' as const};
  const review=await preview(second,receive);
  const original=grants[1];
  read.mockImplementationOnce(async()=>{
    grants=grants.filter(g=>g!==original);
    return remote;
  });
  await expect(apply(second,receive,review.id)).rejects.toMatchObject({status:401});
  grants.push(original);
  second=await connect(b);
  expect(await state(second)).toMatchObject({catalog:{snippets:[]}});
},15000);

it('changing the approved URL stops an old schedule before any network request',async()=>{
  await work.run(first,'saveSql',save);
  const send={...request,scheduleMinutes:1 as const};
  await apply(first,send,(await preview(first,send)).id);
  grants[0].sync!.targets=['https://dav.example.test/new.cbsync'];
  await expect(state()).rejects.toMatchObject({status:401});
  first=await connect(a);
  const {schedule,blocked}=await state() as {schedule:{id:string};blocked:boolean};
  expect(blocked).toBe(true);
  read.mockClear();
  await expect(work.run(first,'check',{id:schedule.id})).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  await work.run(first,'stop',{id:schedule.id});
  expect(await state()).toMatchObject({schedule:null});
},15000);

it('rejects missing or malformed wrapping keys and keys inside the Web data directory',()=>{
  const open=(file:string)=>new WebWorkspaces(profile,sessions,{dir,keyFile:file},transport);
  const bad=join(dir,'local');
  expect(()=>open(bad)).toThrow();
  writeFileSync(bad,token());
  expect(()=>open(bad)).toThrow();
  for(const value of ['',token().slice(0,63),token()+'!']){
    writeFileSync(keyFile,value);expect(()=>open(keyFile)).toThrow();
  }
  expect(readdirSync(dir)).toEqual(['local']);
});
