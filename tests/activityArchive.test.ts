import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AppStore} from '../src/main/storage/appStore';
import {activitySummary,updateActivityArchive,validActivityArchives} from '../src/main/storage/activityArchive';
import {activityPointLimit,activityScopeLimit,type SqlActivitySnapshot} from '../src/shared/types/sqlActivity';
import {exportConnections} from '../src/main/storage/exportConnection';
import {testCrypto} from './fixtures/testCrypto';

let dir:string,store:AppStore,vault:ReturnType<typeof testCrypto>;
const path=()=>join(dir,'nexusdb-store.json');
const disk=()=>readFileSync(path(),'utf8');
const reopen=()=>new AppStore(dir,testCrypto(dir));
const scope={connectionId:'demo',database:'private_catalog'};
function save(id:string,host='example.invalid'){
  return store.saveConnection({id,name:id,type:'postgresql',env:'local',connectorSource:'local',connectorId:'drivers.postgresql',
    host,port:5432,createdAt:'',updatedAt:'',ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
    ssl:{enabled:false,rejectUnauthorized:true}});
}
const sample=(now=1735546065000):SqlActivitySnapshot=>{
  const row={session:501333,operation:'private-operation',state:'private-state',seconds:14};
  return {engine:'postgresql',database:scope.database,sessionToken:'a'.repeat(64),notice:'private-notice',
    queries:{sampledAt:now-2,rows:Array(100).fill(row),truncated:true},
    transactions:{sampledAt:now-1,rows:[],truncated:false,error:'private-error'},
    locks:{sampledAt:now,rows:[{...row,blocker:502444},{...row,seconds:null}],truncated:false}};
};
const list=()=>store.activityArchive(scope,{action:'list'});
const enable=()=>store.activityArchive(scope,{action:'enable',version:null});
const append=(time?:number)=>store.activityArchive(scope,{action:'append',point:activitySummary(sample(time))});
const opened=()=>JSON.parse(vault.openWorkspace(disk()));
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'connbase-activity-'));
  vault=testCrypto(dir);
  store=new AppStore(dir,vault);
  save('demo');
});
afterEach(()=>{vi.restoreAllMocks();rmSync(dir,{recursive:true,force:true});});

it('默认不写，启动后仅加密保存计数、最长等待和可见性，重启后继续追加',()=>{
  const before=disk();
  expect(append()).toMatchObject({enabled:false,count:0});
  expect(disk()).toBe(before);
  expect(enable().enabled).toBe(true);
  expect(append()).toMatchObject({enabled:true,count:1});
  const expected={at:1735546065000,queries:100,transactions:null,locks:2,truncated:['queries'],
    maxWait:14,lowerBound:true,limited:true};
  expect(list().points).toEqual([expected]);
  list().points[0].locks=0;
  expect(list().points[0]).toEqual(expected);
  const raw=JSON.stringify(opened().activityArchives);
  expect(raw).not.toMatch(/private-|501333|502444|session|operation|blocker|aaaaa{20}|password/i);
  for(const text of [disk(),JSON.stringify(exportConnections(store.getConnections(),[]))]){
    expect(text).not.toMatch(/activityArchives|private_catalog|1735546065000/);
  }
  store=reopen();
  expect(list()).toMatchObject({enabled:true,points:[expected]});
  append(expected.at+100);
  expect(list().points.map(p=>p.at)).toEqual([expected.at+100,expected.at]);
  expect(store.activityArchive({...scope,database:'other'},{action:'list'}).points).toEqual([]);
  const clone=store.duplicateConnection(scope.connectionId);
  expect(store.activityArchive({...scope,connectionId:clone.id},{action:'list'}).points).toEqual([]);
});

it('暂停保留原记录，清空需核对版本，切换连接配置后不混读、不覆盖，删除连接同步移除',()=>{
  const initial=enable();
  append();
  expect(()=>store.activityArchive(scope,{action:'clear',version:initial.version})).toThrow(/变化/);
  store.activityArchive(scope,{action:'disable',version:list().version});
  const paused=disk();
  append();
  expect(disk()).toEqual(paused);
  expect(list()).toMatchObject({enabled:false,count:1});
  save('demo','elsewhere.invalid');
  const stale=list();
  expect(stale).toMatchObject({stale:true,enabled:false,points:[]});
  expect(()=>store.activityArchive(scope,{action:'enable',version:stale.version})).toThrow();
  const changed=disk();
  expect(append().stale).toBe(true);
  expect(disk()).toBe(changed);
  expect(store.activityArchive(scope,{action:'clear',version:stale.version})).toMatchObject({version:null,count:0});
  enable();append();
  store.deleteConnection('demo');
  expect(opened().activityArchives).toEqual([]);
  save('demo');
  expect(list().points).toEqual([]);
});

it('保留不可用、未知和截断的不同含义，拒绝用错误详情或原始会话替代摘要',()=>{
  const base=sample();
  expect(activitySummary({...base,locks:{...base.locks,rows:[]}})).toMatchObject({locks:0,maxWait:null,lowerBound:false});
  expect(activitySummary({...base,locks:base.transactions})).toMatchObject({locks:null,maxWait:null,lowerBound:false});
  const unknown={...base,locks:{...base.locks,rows:[base.locks.rows[1]]}};
  expect(activitySummary(unknown)).toMatchObject({locks:1,maxWait:null,lowerBound:false});
  enable();append();
  const original=opened();
  for(const wrong of [{locks:0},{maxWait:-1},{sessionToken:'a'.repeat(64)},{limited:0},
    {truncated:['locks']},{at:-1},{queries:101},{transactions:0.5}]){
    const malformed=structuredClone(original);
    Object.assign(malformed.activityArchives[0].points[0],wrong);
    writeFileSync(path(),vault.sealWorkspace(JSON.stringify(malformed)));
    const bytes=disk();
    expect(reopen).toThrow(/原文件已保留/);
    expect(disk()).toEqual(bytes);
  }
});

it('按一分钟一轮模拟一天，跨越重启与容量边界后仍可定位等待，其他库不被挤出',()=>{
  enable();
  const state=opened(),start=Date.UTC(2026,11,28);
  const plain=activitySummary(sample(start));
  const appendRange=(begin:number,end:number)=>{
    for(let n=begin;n<end;n++){
      const point={...plain,at:start+n*60000,locks:n===60?1:0,maxWait:n===60?31:null,lowerBound:false};
      state.activityArchives=updateActivityArchive(state.activityArchives,state.connections,scope,{action:'append',point}).next;
    }
  };
  appendRange(0,720);
  writeFileSync(path(),vault.sealWorkspace(JSON.stringify(state)));
  store=reopen();
  expect(list().points).toHaveLength(720);
  state.activityArchives=opened().activityArchives;
  appendRange(720,1441);
  writeFileSync(path(),vault.sealWorkspace(JSON.stringify(state)));
  store=reopen();
  const {points}=list();
  expect(points).toHaveLength(1440);
  expect(points[0].at).toBe(start+86400000);
  expect(points.at(-1)?.at).toBe(start+60000);
  expect(points.filter(p=>p.locks)).toMatchObject([{at:start+3600000,locks:1,maxWait:31}]);
  for(let i=1;i<activityScopeLimit;i++){
    store.activityArchive({...scope,database:'test_'+i},{action:'enable',version:null});
  }
  const full=disk();
  expect(()=>store.activityArchive({...scope,database:'excess'},{action:'enable',version:null})).toThrow(/已保留/);
  expect(disk()).toBe(full);
  expect(list().points).toEqual(points);
});

it('锁定和写盘失败均不提交，范围和每库点数有上限',()=>{
  enable();
  const original=disk();
  vi.spyOn(vault,'sealWorkspace').mockImplementationOnce(()=>{throw Error('simulated');});
  expect(()=>append()).toThrow();
  expect(disk()).toBe(original);
  expect(list().count).toEqual(0);
  store.suspend();
  expect(list).toThrow(/锁定/);
  store.resume();
  append();
  const state=opened(),entry=state.activityArchives[0];
  entry.points=Array.from({length:activityPointLimit},(_,i)=>activitySummary(sample(1735546065000-i)));
  writeFileSync(path(),vault.sealWorkspace(JSON.stringify(state)));
  store=reopen();
  append(1735546065001);
  expect(list().count).toBe(activityPointLimit);
  expect(list().points.at(-1)?.at).toEqual(1735546065002-activityPointLimit);
  entry.points.push(entry.points[0]);
  expect(validActivityArchives(state.activityArchives,state.connections)).toBe(false);
  const excess=Array.from({length:activityScopeLimit+1},(_,i)=>({...entry,database:'d'+i,points:[]}));
  expect(validActivityArchives(excess,state.connections)).toBe(false);
});
