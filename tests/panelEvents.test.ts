import {setImmediate as tick} from 'node:timers/promises';
import {expect,it,vi} from 'vitest';
import type {EventService,PanelEventBatch} from '../sdk';
import {PanelEvents} from '../src/main/plugins/panelEvents';
import {IoJobs} from '../src/main/io/jobs';
import {EventEmitter} from 'node:events';
import type {WebContents} from 'electron';
import {randomUUID} from 'node:crypto';

function listen(bus:PanelEvents,service:EventService,allowed=()=>true){
  const batches:PanelEventBatch[]=[];
  const sub=bus.subscribe(service,allowed,batch=>batches.push(batch));
  return {sub,batches,items:()=>batches.flatMap(b=>b.events),ack:()=>sub.ack(batches.at(-1)!.batch)};
}
const secret='PRIVATE_DB_USER_QUERY';
const response={hasError:false,totalDurationMs:1,results:[{
  sql:secret,columns:[],rows:[{password:secret}],message:secret,rowCount:1,durationMs:1,
}]};

it('emits only registered connection events, with a session alias that cannot be used as a handle',async()=>{
  const bus=new PanelEvents(), connections=listen(bus,'events:connections'),other=listen(bus,'events:queries');
  const session={config:{id:secret,password:secret}};
  bus.connection('opened',session);
  bus.connection('lost',session);
  bus.connection('closed',session);
  bus.connection('opened',{...session});
  bus.connection('failed');
  bus.connection('unknown' as never,session);
  await tick();
  const events=connections.items();
  expect(events.map(e=>e.kind)).toEqual(['connection.opened','connection.liveness_lost','connection.closed','connection.opened','connection.open_failed']);
  expect(events[0].payload).toEqual(events[1].payload);
  expect(events[1].payload).toEqual(events[2].payload);
  expect(events[0].payload).not.toEqual(events[3].payload);
  expect(JSON.stringify(events)).not.toContain(secret);
  expect(other.items()).toEqual([]);
});

it('reports a single terminal status for each SQL batch, with cancellation ahead of partial failures',async()=>{
  const bus=new PanelEvents(),queries=listen(bus,'events:queries');
  const bad={...response,results:[...response.results,{...response.results[0],error:secret}]};
  const cancelled={...bad,results:[...bad.results,{...response.results[0],cancelled:true}]};
  for(const result of [response,bad,cancelled]){
    expect(await bus.query('editor',undefined,async()=>result)).toBe(result);
  }
  const fail=Error(secret);
  await expect(bus.query('transaction',undefined,async()=>{throw fail;})).rejects.toBe(fail);
  const controller=new AbortController();
  await bus.query('explain',controller.signal,async()=>{controller.abort();return response;});
  await tick();
  const rows=queries.items();
  expect(JSON.stringify(rows)).not.toContain(secret);
  const starts=rows.filter(e=>e.kind==='query.started');
  const ends=rows.filter(e=>e.kind==='query.finished' && e.payload.scope==='batch');
  expect(ends.map(e=>'status' in e.payload && e.payload.status)).toEqual(['ok','error','cancelled','error','cancelled']);
  expect(ends.map(e=>e.task)).toEqual(starts.map(e=>e.task));
  expect(new Set(ends.map(e=>e.task)).size).toBe(5);
  expect(ends[1].payload).toMatchObject({completedStatements:1,failedStatements:1});
  expect(rows.filter(e=>e.kind==='query.finished' && e.payload.scope==='statement')).toHaveLength(7);
  expect(rows.filter(e=>e.kind==='query.message')).toHaveLength(7);
  expect(rows.map(e=>e.id)).toEqual([...rows.map(e=>e.id)].sort((a,b)=>a-b));
});

it('only reports AI lifecycle metadata and enum values, never raw model or plugin data',async()=>{
  const bus=new PanelEvents(),ai=listen(bus,'events:ai'),plugins=listen(bus,'events:plugins');
  const turn=bus.agent();
  for(const type of ['token','reasoning','tool-start','tool-approval','tool-end','chart','unknown','done','error']){
    turn({type,runId:secret,delta:secret,message:secret,finalText:secret,toolCall:{name:secret,arguments:secret}} as never);
  }
  bus.plugin('installed');bus.plugin('removed');bus.plugin(secret as never);
  await tick();
  expect(ai.items().map(e=>e.kind)).toEqual(['ai.started','ai.tool_started','ai.approval_required','ai.tool_finished','ai.finished']);
  expect(plugins.items().map(e=>e.kind)).toEqual(['plugin.installed','plugin.removed']);
  expect(JSON.stringify([ai.batches,plugins.batches])).not.toContain(secret);
});

it('keeps raw job ids and untrusted progress values out of the transfer channel',async()=>{
  const bus=new PanelEvents(),transfers=listen(bus,'events:transfers');
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:vi.fn()}) as unknown as WebContents;
  const id=randomUUID();
  await new IoJobs(bus).run(owner,id,async job=>{
    job.progress('write',10,20,0);
    job.progress('write',Number.NaN);
    job.progress(secret as never,1);
  });
  await tick();
  expect(transfers.items().map(e=>e.kind)).toEqual(['transfer.progress']);
  expect(transfers.items()[0].payload).toEqual({phase:'write',rows:10,total:20,tableIndex:0});
  expect(JSON.stringify(transfers.batches)).not.toContain(id);
  expect(JSON.stringify(transfers.batches)).not.toContain(secret);
});

it('bounds slow consumers, reports exact skipped counts and ignores stale acknowledgements',async()=>{
  const bus=new PanelEvents(),slow=listen(bus,'events:plugins');
  bus.plugin('enabled');
  await tick();
  const batch=slow.batches[0];
  for(let i=0;i<150;i++)bus.plugin('disabled');
  slow.sub.ack('forged');
  await tick();
  expect(slow.batches).toHaveLength(1);
  slow.ack();
  await tick();
  expect(slow.batches[1].skipped).toBe(22);
  expect(slow.batches[1].events).toHaveLength(32);
  expect(slow.batches[1].events[0].id).toBe(batch.events[0].id+23);
  slow.sub.ack(batch.batch);
  await tick();
  expect(slow.batches).toHaveLength(2);
  slow.ack();
  slow.sub.close();
  await tick();
  expect(slow.batches).toHaveLength(2);
});

it('drops pending data on revocation and never gives a new subscriber the end of a prior query',async()=>{
  const bus=new PanelEvents();
  let enabled=true;
  const old=listen(bus,'events:queries',()=>enabled);
  let finish!:()=>void;
  const pending=bus.query('editor',undefined,async()=>{
    await new Promise<void>(resolve=>{finish=resolve;});
    return response;
  });
  enabled=false;
  await tick();
  const fresh=listen(bus,'events:queries');
  enabled=true;
  finish();
  await pending;
  await tick();
  expect(old.items()).toEqual([]);
  expect(fresh.items()).toEqual([]);
  await bus.query('editor',undefined,async()=>response);
  await tick();
  expect(old.items()).toEqual([]);
  expect(fresh.items()).toHaveLength(4);
});

it('keeps a faulty subscriber independent of work and other listeners',async()=>{
  const bus=new PanelEvents(),ok=listen(bus,'events:queries');
  const fail=()=>{throw Error('closed');};
  bus.subscribe('events:queries',fail,fail);
  bus.subscribe('events:queries',()=>true,fail);
  expect(await bus.query('editor',undefined,async()=>response)).toBe(response);
  await tick();
  expect(ok.items()).toHaveLength(4);
});
