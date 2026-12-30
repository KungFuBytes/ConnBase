import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {allScope,type SnippetDestination,type SnippetRef,type SyncRequest} from '../src/shared/types/sync';
import {AppStore} from '../src/main/storage/appStore';
import {SyncService} from '../src/main/sync/service';
import {makeSnippetTransport,type SnippetHttp,type SnippetTransport} from '../src/main/sync/snippetTransport';
import {decodeSnapshot} from '../src/main/sync/envelope';
import {testCrypto} from './fixtures/testCrypto';

const token=randomUUID(),password=randomUUID(),name='connbase-sync.json';
const gistId='9cd4a2ef9cd4a2ef9cd4a2ef9cd4a2ef';
const hub:SnippetDestination={kind:'snippet',provider:'github',instance:'',id:'',remember:true,token};
const gee:SnippetDestination={...hub,provider:'gitee'};
const lab:SnippetDestination={...hub,provider:'gitlab',instance:'https://git.example.test/group'};
const send=(destination:SnippetDestination):SyncRequest=>({direction:'send',destination,password,scope:allScope()});
const receive=(destination:SnippetDestination):SyncRequest=>({...send(destination),direction:'receive'});
const item={id:'sql1',title:'报告',tags:[],content:'SELECT 927',createdAt:'',updatedAt:'',dbType:'mysql'};
let dir:string;
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'cb-private-sync-'));});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));
function open(transport:SnippetTransport,user='a'){
  const path=join(dir,user);
  const store=new AppStore(path,testCrypto(path));
  const service=new SyncService(store,async()=>{throw Error('no picker');},undefined,transport);
  const apply=async(r:SyncRequest)=>service.apply(r,(await service.preview(r))!.id);
  return {store,service,apply,path};
}
const local=(path:string)=>readFileSync(join(path,'nexusdb-store.json'),'utf8');
function memory(){
  let raw='',writes=0,reads=0;
  const transport:SnippetTransport={
    async read(dest){expect(dest.token).toBe(token);reads++;return raw;},
    async write(dest,_signal,value){
      expect(dest.token).toBe(token);writes++;raw=value;return dest.id||gistId;
    }
  };
  return {transport,get raw(){return raw;},get writes(){return writes;},get reads(){return reads;},
    replace(value:string){raw=value;}};
}

it.each([
  [hub,'https://api.github.com/gists',gistId],
  [gee,'https://gitee.com/api/v5/gists','X8Pq12kz'],
  [lab,'https://git.example.test/group/api/v4/snippets','123456'],
] as const)('writes a non-public file and reads it back only through the fixed API at case %#',async(dest,base,id)=>{
  const calls:Parameters<SnippetHttp>[0][]=[];
  const gitlab=dest.provider==='gitlab';
  let raw='';
  const http:SnippetHttp=async req=>{
    calls.push(req);
    expect(req.url).not.toContain(token);
    expect(req.headers[gitlab?'private-token':'authorization']).toBe(gitlab?token:'Bearer '+token);
    if(req.body){
      expect(req.body).not.toContain(token);
      const body=JSON.parse(req.body);
      if(gitlab){
        if(req.method==='POST')expect(body.visibility).toBe('private');
        else expect(body.files[0].action).toBe('update');
        expect(body.files[0].file_path).toBe(name);
        raw=body.files[0].content;
      }else{
        if(req.method==='POST')expect(body.public).toBe(false);
        raw=body.files[name].content;
      }
    }
    if(req.url.endsWith('/raw'))return raw;
    return JSON.stringify(gitlab?{id:Number(id),visibility:'private',project_id:null,files:[{path:name}]}:
      {id,public:false,files:{[name]:{filename:name,content:raw}}});
  };
  const client=makeSnippetTransport(http),signal=new AbortController().signal;
  expect(await client.write(dest,signal,'sealed')).toBe(id);
  const known={...dest,id};
  expect(await client.read(known,signal)).toBe('sealed');
  await client.write(known,signal,'second');
  expect(calls.map(c=>[c.method,c.url])).toEqual([
    ['POST',base],['GET',base+'/'+id],...(gitlab?[['GET',base+'/'+id+'/raw']]:[]),
    [gitlab?'PUT':'PATCH',base+'/'+id]]);
});

it('rejects public snippets, alternate files, private project snippets and unexpected IDs before reading raw data',async()=>{
  const signal=new AbortController().signal;
  const file={content:'encrypted'};
  const gist={id:gistId,public:false,files:{[name]:file}};
  for(const bad of [{...gist,public:true},{...gist,public:undefined},{...gist,id:'1111111'},
    {...gist,files:{'other.json':file}},{...gist,files:{[name]:file,'notes.txt':file}},{...gist,truncated:true}]){
    const t=makeSnippetTransport(async()=>JSON.stringify(bad));
    await expect(t.read({...hub,id:gistId},signal)).rejects.toThrow();
  }
  const meta={id:17,visibility:'private',project_id:null,files:[{path:name}]};
  for(const bad of [{...meta,visibility:'internal'},{...meta,visibility:'public'},{...meta,project_id:1},
    {...meta,files:[...meta.files,{path:'other'}]},{...meta,files:[{path:'wrong.json'}]}]){
    let reads=0;
    const t=makeSnippetTransport(async()=>{reads++;return JSON.stringify(bad);});
    await expect(t.read({...lab,id:'17'},signal)).rejects.toThrow();expect(reads).toBe(1);
  }
});

it('downloads a truncated GitHub file anonymously only from the expected owner, ID, revision and name',async()=>{
  const signal=new AbortController().signal;
  const prefix='https://gist.githubusercontent.com/fixture/'+gistId+'/raw/';
  const url=prefix+'b'.repeat(40)+'/'+name;
  for(const raw_url of [url.replace('fixture','someone'),url.replace(gistId,'ab1234'),
    url.replace('.com/','.com.example.test/'),url+'?t=bad',url.replace(name,'another-file'),url]){
    let count=0;
    const client=makeSnippetTransport(async req=>{
      count++;
      if(count===1)return JSON.stringify({id:gistId,public:false,owner:{login:'fixture'},
        files:{[name]:{truncated:true,raw_url}}});
      expect(req.headers.authorization).toBeUndefined();expect(req.url).toBe(url);
      return 'complete';
    });
    const op=client.read({...hub,id:gistId},signal);
    if(raw_url===url)expect(await op).toBe('complete');
    else{await expect(op).rejects.toThrow();expect(count).toBe(1);}
  }
});

it('checks the instance, ID, credential, schedule and destination before any network access',async()=>{
  const m=memory(),a=open(m.transport);
  for(const instance of ['','http://example.test','https://name@host.test','https://host.test/?x=123',
    'https://host.test/a/../b','https://host.test/#frag','https://host.test/%2fprivate','https://host.test/api/v4']){
    await expect(a.service.preview(send({...lab,instance}))).rejects.toThrow();
  }
  for(const bad of [receive(hub),send({...hub,instance:lab.instance}),send({...lab,id:'-1'}),send({...lab,id:'x'}),
    send({...gee,id:'../bad'}),send({...hub,id:'ftp://other'}),send({...hub,token:'\r\n'}),
    send({...hub,token:''}),{...send(gee),scheduleMinutes:1 as const}]){
    await expect(a.service.preview(bad)).rejects.toThrow();
  }
  const p=await a.service.preview(send(hub));
  expect(JSON.stringify(p)).not.toContain(token);
  expect(JSON.stringify(p)).not.toContain(password);
  await expect(a.service.apply(send({...hub,token:randomUUID()}),p!.id)).rejects.toThrow();
  expect(m.reads+m.writes).toBe(0);
});

it('persists the returned ID and optional protected token only after verification and never puts them into snapshots',async()=>{
  const m=memory(),a=open(m.transport);
  a.store.saveSnippet(item);
  const ref=await a.apply(send(hub));
  expect(ref).toEqual({provider:'github',instance:'',id:gistId});
  const state=JSON.parse(testCrypto(a.path).openWorkspace(local(a.path)));
  const snap=await decodeSnapshot(m.raw,password);
  expect(snap.snippets[0].content).toBe(item.content);
  for(const s of [token,password]){
    for(const value of [m.raw,JSON.stringify(snap),JSON.stringify(state),local(a.path),JSON.stringify(ref)])
      expect(value).not.toContain(s);
  }
  expect(JSON.stringify(snap)).not.toContain(gistId);
  const restarted=open(m.transport);
  expect(restarted.store.snippetProfiles()).toEqual([{...ref,hasToken:true}]);
  const saved={...hub,token:'',id:gistId};
  await expect(restarted.service.preview(send({...saved,provider:'gitee'}))).rejects.toThrow();
  await restarted.apply(send(saved));
  expect(m.writes).toBe(2);
  restarted.store.clearCredentials();
  const cleared=open(m.transport);
  expect(cleared.store.snippetProfiles()).toEqual([{...ref,hasToken:false}]);
  await expect(cleared.service.preview(send(saved))).rejects.toThrow();
  await cleared.apply(send({...saved,token,remember:false}));
  expect(cleared.store.snippetProfiles()[0].hasToken).toBe(false);
  cleared.store.forgetSnippet(ref as SnippetRef);
  expect(open(m.transport).store.snippetProfiles()).toEqual([]);
  await expect(cleared.service.preview(send({...saved,token}))).rejects.toThrow(/另一台/);
},18000);

it('a different device needs confirmed restore, preview cannot enable overwrite, and a late change before PUT aborts',async()=>{
  const m=memory(),a=open(m.transport),b=open(m.transport,'b');
  a.store.saveSnippet(item);
  await a.apply(send(hub));
  const existing={...hub,id:gistId};
  await b.service.preview(receive(existing));
  expect(b.store.snippetProfiles()).toEqual([]);
  await expect(b.service.preview(send(existing))).rejects.toThrow(/另一台/);
  await b.apply(receive(existing));
  expect(b.store.getSnippets()[0].content).toBe(item.content);
  b.store.saveSettings({theme:'dark'});
  await b.apply(send(existing));
  await expect(a.service.preview(send(existing))).rejects.toThrow(/另一台/);
  const reviewed=await b.service.preview(send(existing));
  const before=m.reads;
  const read=m.transport.read;
  m.transport.read=async(...args)=>{
    if(m.reads===before+1)m.replace('external change');
    return read(...args);
  };
  await expect(b.service.apply(send(existing),reviewed!.id)).rejects.toThrow(/变化/);
  expect(m.writes).toBe(2);
  expect(m.raw).toBe('external change');
},16000);

it('does not store a token or ID if an upload cannot be read back, or overwrite malformed local data',async()=>{
  const m=memory(),a=open(m.transport);
  m.transport.read=async()=>{throw Error(token);};
  await expect(a.apply(send(gee))).rejects.toThrow(/确认/);
  expect(a.store.snippetProfiles()).toEqual([]);
  const crypto=testCrypto(a.path);
  const invalid=crypto.sealWorkspace(JSON.stringify({...JSON.parse(crypto.openWorkspace(local(a.path))),
    snippetProfiles:[{provider:'github',instance:'',id:gistId,credential:token}]}));
  writeFileSync(join(a.path,'nexusdb-store.json'),invalid);
  expect(()=>open(m.transport)).toThrow(/原文件已保留/);
  expect(local(a.path)).toBe(invalid);
});

it('isolates protected credentials and version records between deployments sharing a host and snippet ID',async()=>{
  const second={...lab,instance:lab.instance+'-other',token:randomUUID()};
  const secrets=new Map([[lab.instance,token],[second.instance,second.token]]);
  const blobs=new Map<string,string>();
  const transport:SnippetTransport={
    async read(d){expect(d.token).toBe(secrets.get(d.instance));return blobs.get(d.instance)!;},
    async write(d,_signal,value){
      expect(d.token).toBe(secrets.get(d.instance));blobs.set(d.instance,value);return '71';
    },
  };
  const a=open(transport);
  await a.apply(send({...lab,instance:'https://GIT.example.test:443/group/'}));
  await expect(a.service.preview(send({...second,token:''}))).rejects.toThrow(/访问令牌/);
  await a.apply(send(second));
  const b=open(transport);
  expect(b.store.snippetProfiles().map(p=>p.instance)).toEqual([second.instance,lab.instance]);
  await b.apply(send({...lab,token:'',id:'71',remember:false}));
  await expect(b.service.preview(send({...lab,token:'',id:'71'}))).rejects.toThrow(/访问令牌/);
  await b.apply(send({...second,token:'',id:'71'}));
  expect(b.store.snippetProfiles().map(p=>p.hasToken)).toEqual([true,false]);
},18000);

it('rejects plaintext and a stale upload after clearing credentials while waiting for verification',async()=>{
  const m=memory(),a=open(m.transport);
  m.replace(JSON.stringify({connections:[],snippets:[]}));
  await expect(a.service.preview(receive({...hub,id:gistId}))).rejects.toThrow();
  const read=m.transport.read;
  m.transport.read=async(...args)=>{
    const value=await read(...args);
    a.store.clearCredentials();
    return value;
  };
  await expect(a.apply(send(hub))).rejects.toThrow(/未能确认/);
  expect(m.writes).toBe(1);
  expect(open(m.transport).store.snippetProfiles()).toEqual([]);
});
