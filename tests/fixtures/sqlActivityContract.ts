import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { readSqlActivity } from '../../plugins/workbenches/data/src/main/ipc/sqlActivity';
import { activitySummary } from '../../src/main/storage/activityArchive';
import type { ConnectionConfig } from '../../src/shared/types/connection';

/** Only called from the disposable MySQL and PostgreSQL fixtures, never an external connection. */
export async function checkSqlActivity(registry:ConnectionRegistry, writer:ConnectionConfig, limited?:ConnectionConfig) {
  const database = writer.database!;
  const db = registry.getSqlAdapter(writer.id);
  const begin = db.capabilities!['sql.manual-transaction']!;
  const monitor = {...writer, id:'monitor', readOnly:true};
  const sample = (connectionId:string, sessionToken:string|null) => readSqlActivity(registry,
    {connectionId,database,requestId:randomUUID(),sessionToken},0,()=>{});
  if (!limited) {
    const password = randomUUID();
    expect((await db.executeQuery("CREATE ROLE activity_reader LOGIN PASSWORD '"+password+"'")).hasError).toBe(false);
    limited = {...monitor, id:'limited', username:'activity_reader', password};
  }
  expect((await registry.connect(monitor)).status).toBe('connected');
  expect((await registry.connect(limited)).status).toBe('connected');
  const {sessionToken}=await sample(monitor.id,null);
  const snapshot=()=>sample(monitor.id,sessionToken);
  await expect(sample(limited.id,sessionToken)).rejects.toThrow(/已变化/);
  const setup = await db.executeQuery("CREATE TABLE activity_probe(id INT PRIMARY KEY, label VARCHAR(60)); INSERT INTO activity_probe VALUES (1,'before')");
  expect(setup.hasError).toBe(false);
  const holder = await begin(database);
  try {
    expect((await holder.execute("UPDATE activity_probe SET label='holder-private' WHERE id=1")).hasError).toBe(false);
    const waiter = await begin(database);
    const controller = new AbortController();
    const pending = waiter.execute("UPDATE activity_probe SET label='waiter-private' WHERE id=1",controller.signal);
    try {
      await vi.waitFor(async()=>{
        const report = await snapshot();
        expect(report.sessionToken).toBe(sessionToken);
        expect(report.notice).toBeUndefined();
        expect(report.locks.error).toBeUndefined();
        expect(report.transactions.error).toBeUndefined();
        expect(report.queries.error).toBeUndefined();
        expect(report.locks.rows).toHaveLength(1);
        const {session,blocker,seconds} = report.locks.rows[0];
        expect(seconds).toBeGreaterThanOrEqual(1);
        const point=activitySummary(report);
        expect(point).toEqual({at:report.locks.sampledAt,queries:report.queries.rows.length,
          transactions:report.transactions.rows.length,locks:1,truncated:[],maxWait:seconds,lowerBound:false,limited:false});
        expect(blocker).toBeGreaterThan(0);
        expect(blocker).not.toBe(session);
        expect(report.transactions.rows.map(r=>r.session)).toEqual(expect.arrayContaining([session,blocker]));
        expect(report.queries.rows).toEqual(expect.arrayContaining([expect.objectContaining({session,operation:'UPDATE'})]));
        expect(report.queries.rows.find(r=>r.session===session)?.seconds).toBeGreaterThanOrEqual(1);
        expect(JSON.stringify(report)).not.toMatch(/-private|activity_probe|127\.0\.0\.1|cb_test/);
      },{timeout:6000,interval:250});
      const restricted = await sample(limited.id,null);
      expect(restricted.sessionToken).not.toBe(sessionToken);
      expect(activitySummary(restricted)).toMatchObject(writer.type==='mysql'
        ?{queries:null,transactions:null,locks:null,maxWait:null}:{limited:true});
      if (writer.type === 'mysql') {
        expect(restricted.queries.error).toContain('setup_consumers');
        expect(restricted.transactions.error).toContain('PROCESS');
        expect(restricted.locks.error).toContain('data_lock_waits');
      } else {
        expect(restricted.notice).toContain('pg_read_all_stats');
        expect(restricted.queries.rows).toEqual([]);
        expect(restricted.locks.rows).toEqual([]);
      }
      expect(holder.active()).toBe(true);
      expect(waiter.active()).toBe(true);
    } finally {
      controller.abort();
      await pending;
      if (waiter.active()) await waiter.finish(false);
    }
  } finally {
    if (holder.active()) await holder.finish(false);
    await registry.disconnect(limited.id);
  }
  await vi.waitFor(async()=>expect((await snapshot()).locks).toMatchObject({rows:[],truncated:false}),{timeout:2500});
  expect((await db.executeQuery('SELECT label FROM activity_probe')).results[0].rows).toEqual([{label:'before'}]);
  expect((await db.executeQuery('DROP TABLE activity_probe')).hasError).toBe(false);
  await registry.disconnect(monitor.id);
  expect((await registry.connect(monitor)).status).toBe('connected');
  try {
    await expect(snapshot()).rejects.toThrow(/已变化/);
    expect((await sample(monitor.id,null)).sessionToken).not.toBe(sessionToken);
  } finally {
    await registry.disconnect(monitor.id);
  }
}
