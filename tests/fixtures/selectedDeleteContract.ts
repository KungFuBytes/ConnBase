import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import type {WebContents} from 'electron';
import {expect,vi} from 'vitest';
import type {ConnectionConfig} from '../../src/shared/types/connection';
import type {LargeComparisonRequest} from '../../src/shared/types/rowComparison';
import type {ConnectionRegistry} from '../../src/main/drivers/registry';
import {IoJobs} from '../../src/main/io/jobs';
import {LargeComparisons} from '../../plugins/workbenches/data/src/main/io/comparisonReports';

// The caller supplies an isolated MySQL/PostgreSQL instance or two temporary SQLite files.
export async function checkSelectedDelete(registry:ConnectionRegistry,config:ConnectionConfig) {
  const other={...config,id:'delete-destination',filePath:config.filePath+'.delete.sqlite'};
  const connected=await registry.connect(other);
  expect(connected.status,connected.error).toBe('connected');
  const left={connectionId:config.id,database:config.database??'main',table:'cb_del_l',
    ...(config.type==='postgresql'?{schema:'public'}:{})};
  const right={...left,connectionId:other.id,table:'cb_del_r'};
  const query=async(sql:string,source=false)=>{
    const res=await registry.getSqlAdapter(source?config.id:other.id).executeQuery(sql,left.database);
    expect(res.hasError,res.results[0]?.error).toBe(false);
    return res.results[0].rows;
  };
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false,send(){}}) as unknown as WebContents;
  const jobs=new IoJobs(),approve=vi.fn(async()=>true),exchange=vi.fn(async()=>true);
  const manager=new LargeComparisons(registry,async()=>undefined,approve,exchange);
  const run=(req:LargeComparisonRequest)=>jobs.run(owner,req.requestId,job=>manager.run(owner,req,job,()=>{}));
  const read=()=>query('SELECT * FROM cb_del_r ORDER BY tenant,id');
  const compare=async()=>{
    const meta=await run({action:'mapping',left,right,requestId:randomUUID()});
    if(meta.kind!=='mapping')throw Error('no mapping');
    const pairs=[{left:'tenant',right:'tenant'},{left:'code',right:'id'},{left:'amount',right:'amount'},
      {left:'note',right:'memo'}];
    const report=await run({action:'compare',requestId:randomUUID(),left,right,ignored:['note'],
      mapping:{kind:'pairs',stamp:meta.stamp,key:'primary',pairs},match:{kind:'primary'}});
    if(report.kind!=='report')throw Error('no report');
    return report;
  };
  const selection=async()=>{
    const report=await compare();
    expect(report.sync.disabled).toBeUndefined();
    expect(report.deletion).toEqual({});
    const {token}=report;
    const page=await run({action:'page',token,filter:'differences',query:'',page:1,requestId:randomUUID()});
    if(page.kind!=='page'||!page.deleteIds)throw Error('missing delete handles');
    const ids=page.deleteIds;
    const selected:string[]=[];
    for(const [i,row] of page.rows.entries()) {
      if(row.status==='right') {
        expect(page.rowIds[i]).toBeNull();
        expect(row.right).not.toHaveProperty('note');
        if(row.key.tenant===1) selected.push(ids[i]!);
      } else expect(ids[i]).toBeNull();
    }
    expect(selected).toHaveLength(2);
    const preview=(values=selected)=>run({action:'deletePreview',requestId:randomUUID(),token,selected:values});
    return {token,selected,preview,foreign:page.rowIds.find(id=>!!id)!};
  };
  const plan=async()=>{
    const {token,preview}=await selection();
    const p=await preview();
    if(p.kind!=='deletePreview')throw Error('expected preview');
    expect(p.rows).toHaveLength(2);
    expect(p.rows.map(r=>r.original.memo).sort()).toEqual(['memo2','memo3']);
    expect(exchange).toHaveBeenLastCalledWith(left,right,['tenant','code'],'delete');
    return (confirmTable=right.table,confirmRows=2)=>run({action:'deleteApply',token,requestId:randomUUID(),
      approval:p.approval,confirmTable,confirmRows});
  };
  try {
    await query('CREATE TABLE cb_del_l (tenant INT NOT NULL,code INT NOT NULL,amount INT,note VARCHAR(32),PRIMARY KEY(tenant,code))',true);
    await query('CREATE TABLE cb_del_r (tenant INT NOT NULL,id INT NOT NULL,amount INT,memo VARCHAR(32),PRIMARY KEY(tenant,id))');
    await query("INSERT INTO cb_del_l VALUES (1,1,15,'keep'),(3,1,1,NULL)",true);
    await query("INSERT INTO cb_del_r VALUES (1,1,10,'keep'),(1,2,12,'memo2'),(1,3,13,'memo3'),(2,2,22,NULL)");
    const original=await read();
    const first=await selection();
    await expect(first.preview([first.foreign])).rejects.toThrow();
    await expect(first.preview([first.selected[0],first.selected[0]])).rejects.toThrow();
    expect(exchange).not.toHaveBeenCalled();
    exchange.mockResolvedValueOnce(false);
    await expect(first.preview()).rejects.toThrow('未授权');
    const wrong=await plan();
    await expect(wrong('cb_del_l')).rejects.toThrow('表名');
    await expect(wrong()).rejects.toThrow('过期');
    await expect((await plan())(right.table,1)).rejects.toThrow('行数');
    expect(approve).not.toHaveBeenCalled();
    const drift=await plan();
    await query("UPDATE cb_del_r SET memo='concurrent' WHERE tenant=1 AND id=3");
    await expect(drift()).rejects.toThrow('原值');
    expect(await read()).toEqual(original.map((r,i)=>i===2?{...r,memo:'concurrent'}:r));
    await query("UPDATE cb_del_r SET memo='memo3' WHERE tenant=1 AND id=3");
    const appeared=await plan();
    await query("INSERT INTO cb_del_l VALUES (1,3,123,'new')",true);
    await expect(appeared()).rejects.toThrow('左方');
    await query('DELETE FROM cb_del_l WHERE code=3',true);
    expect(await read()).toEqual(original);
    const remove=registry.getSqlAdapter(other.id).capabilities?.['sql.verified-delete']!;
    const base={database:right.database,schema:right.schema,table:right.table,keys:['tenant','id'],
      fields:['tenant','id','amount','memo']};
    const signal=new AbortController().signal;
    const expected=await remove({...base,action:'inspect'},async()=>{},signal);
    const veto=vi.fn(async()=>{throw Error('veto')});
    await expect(remove({...base,action:'apply',expected,rows:original.slice(1,3)},veto,signal)).rejects.toThrow();
    expect(veto).toHaveBeenCalledOnce();
    expect(await read()).toEqual(original);
    const accepted=await plan();
    expect(await accepted()).toEqual({kind:'deleted',deleted:2});
    expect(approve).toHaveBeenLastCalledWith(right,{insert:0,update:0,delete:2});
    expect(await read()).toEqual([original[0],original[3]]);
    await expect(accepted()).rejects.toThrow('过期');
    await query('CREATE TABLE cb_del_child (tenant INT,id INT,FOREIGN KEY(tenant,id) REFERENCES cb_del_r(tenant,id) ON DELETE CASCADE)');
    await query('INSERT INTO cb_del_child VALUES (2,2)');
    expect((await compare()).deletion?.disabled).toBeTruthy();
    expect(await query('SELECT * FROM cb_del_child')).toEqual([{tenant:2,id:2}]);
    expect(await read()).toEqual([original[0],original[3]]);

    // Same adapter, different tables. SQLite must not re-enter its exclusive file session.
    const a={...right,table:'cb_local_left'},b={...right,table:'cb_local_right'};
    const local=async()=>{
      const report=await run({action:'compare',left:a,right:b,requestId:randomUUID(),ignored:[],
        mapping:{kind:'names'},match:{kind:'primary'}});
      if(report.kind!=='report')throw Error('missing local report');
      return report;
    };
    const exchangeCount=exchange.mock.calls.length;
    const keyType=config.type==='sqlite'?'TEXT COLLATE NOCASE':'VARCHAR(32)';
    for(const name of [a.table,b.table]) await query('CREATE TABLE '+name+' (id '+keyType+' NOT NULL PRIMARY KEY, value_num INT)');
    await query("INSERT INTO cb_local_right VALUES ('Alpha',10),('Bravo',20)");
    if(config.type==='sqlite')await query("INSERT INTO cb_local_left VALUES ('alpha',11)");
    const {token}=await local();
    const list=await run({action:'page',requestId:randomUUID(),token,filter:'right',query:'',page:1});
    if(list.kind!=='page' || !list.deleteIds)throw Error('missing local selections');
    const previewKey=(value:string)=>run({action:'deletePreview',token,requestId:randomUUID(),
      selected:[list.deleteIds![list.rows.findIndex(r=>r.key.id===value)]!]});
    if(config.type==='sqlite')await expect(previewKey('Alpha')).rejects.toThrow('左方');
    const pre=await previewKey('Bravo');
    if(pre.kind!=='deletePreview')throw Error('local preview');
    expect(await run({action:'deleteApply',token,requestId:randomUUID(),approval:pre.approval,
      confirmTable:b.table,confirmRows:1})).toEqual({kind:'deleted',deleted:1});
    expect(exchange).toHaveBeenCalledTimes(exchangeCount);
    expect(await query('SELECT * FROM cb_local_right')).toEqual([{id:'Alpha',value_num:10}]);
    if(config.type==='sqlite') {
      // Set up an existing trigger with SQLite's native parser. The workbench splits scripts at semicolons.
      await registry.disconnect(other.id);
      const {DatabaseSync}=await import('node:sqlite');
      const file=new DatabaseSync(other.filePath);
      try {file.exec('CREATE TRIGGER cb_del_guard AFTER DELETE ON cb_local_right BEGIN DELETE FROM cb_local_left; END')}
      finally {file.close()}
      const reopened=await registry.connect(other);
      expect(reopened.status,reopened.error).toBe('connected');
      const blocked=await local();
      expect(blocked.sync.disabled || blocked.deletion?.disabled).toBeTruthy();
      expect(await query('SELECT * FROM cb_local_left')).toEqual([{id:'alpha',value_num:11}]);
    }
  } finally {owner.emit('destroyed')}
}
