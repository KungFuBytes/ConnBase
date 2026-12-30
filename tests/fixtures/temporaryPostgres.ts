import {EventEmitter} from 'node:events';
import {expect} from 'vitest';
import type {ConnectionRegistry} from '../../src/main/drivers/registry';
import {TemporarySqlWrites} from '../../plugins/workbenches/data/src/main/ipc/temporarySql';
import type {ConnectionConfig} from '../../src/shared/types/connection';

export async function checkTemporaryPostgres(registry:ConnectionRegistry,config:ConnectionConfig) {
  const sql=registry.getSqlAdapter(config.id);
  const saved={...config,id:'pg-readonly',readOnly:true,env:'prod' as const,password:undefined};
  const target={tab:'temporary',connectionId:saved.id,database:'postgres'};
  const sender=Object.assign(new EventEmitter(),{id:3,isDestroyed:()=>false});
  const event={sender} as unknown as Electron.IpcMainInvokeEvent;
  let prompts=0;
  const writer=new TemporarySqlWrites(registry,{getConnectionById:id=>id===saved.id?saved:undefined,
    resolveConnection:()=>({...saved,password:config.password})},
    {epoch:0,requireOwner:()=>{},requireOpen:()=>{}},async review=>review.production,
    async(id,review)=>{prompts++;return id===saved.id && review.database==='postgres';});
  expect((await sql.executeQuery('CREATE TABLE public.lease_test (id INTEGER PRIMARY KEY, label TEXT)','postgres')).hasError).toBe(false);
  try {
    expect((await registry.connect({...saved,password:config.password})).status).toBe('connected');
    const base=registry.getSession(saved.id);
    const {token}=await writer.open(event,{...target,minutes:1});
    const write={...target,token,sql:'INSERT INTO public.lease_test (id,label) VALUES (1,:label)',
      params:[{name:'label',type:'text' as const,value:"中'文; --"}]};
    const result=await writer.execute(event,write);
    expect(result.results[0].affectedRows).toBe(1);
    expect(prompts).toBe(1);
    expect(registry.getSession(saved.id)).toBe(base);
    expect(base.config.readOnly).toBe(true);
    const original=registry.getSqlAdapter(saved.id);
    expect((await original.executeQuery('DELETE FROM public.lease_test','postgres')).hasError).toBe(true);
    expect((await original.executeQuery('SELECT * FROM public.lease_test','postgres')).results[0].rows)
      .toEqual([{id:1,label:"中'文; --"}]);
    writer.revoke(event,token);
    await expect(writer.execute(event,{...target,token,sql:'DELETE FROM public.lease_test'})).rejects.toThrow();
    expect((await sql.executeQuery('SELECT id FROM public.lease_test','postgres')).results[0].rows).toEqual([{id:1}]);
  } finally {
    writer.clear();
    await registry.disconnect(saved.id);
    await sql.executeQuery('DROP TABLE public.lease_test','postgres');
  }
}
