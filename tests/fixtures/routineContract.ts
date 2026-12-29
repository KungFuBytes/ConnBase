import {expect} from 'vitest';
import type {ConnectionRegistry} from '../../src/main/drivers/registry';
import type {ConnectionConfig} from '../../src/shared/types/connection';
import type {SqlRoutine} from '../../sdk/adapter';
import {readRoutines} from '../../src/main/plugins/routineInput';
import {driverPath} from './workbenchContract';

export async function checkRoutineDirectory(registry:ConnectionRegistry,config:ConnectionConfig) {
  const pg=config.type==='postgresql';
  const database=pg?'postgres':'shop';
  const db=registry.getSqlAdapter(config.id);
  const sql=async(statement:string)=>{
    const result=await db.executeQuery(statement,database);
    expect(result.hasError,result.results.find(r=>r.error)?.error).toBe(false);
  };
  const signal=new AbortController().signal;
  const request={action:'routines',database,query:'cb_calc',offset:0,limit:30} as const;
  const list=()=>readRoutines(db,request,signal);
  if(pg) {
    await sql('CREATE SCHEMA audit');
    await sql("CREATE FUNCTION public.cb_calc(integer) RETURNS integer LANGUAGE SQL AS 'SELECT 42'");
    await sql("CREATE FUNCTION public.cb_calc(text DEFAULT 'PRIVATE_DEFAULT') RETURNS text LANGUAGE SQL AS 'SELECT $1'");
    await sql("CREATE FUNCTION audit.cb_calc(integer) RETURNS integer LANGUAGE SQL AS 'SELECT 88'");
    await sql("CREATE PROCEDURE audit.cb_calc_proc() LANGUAGE SQL AS 'SELECT 12'");
  } else {
    await sql('CREATE FUNCTION shop.cb_calc(x INT) RETURNS INT DETERMINISTIC RETURN x+1');
    await sql('CREATE PROCEDURE shop.cb_calc() SELECT 42');
    await sql('CREATE PROCEDURE shopmirror.cb_calc() SELECT 88');
  }
  const a={database,name:'cb_calc',type:'function' as const,...(pg && {schema:'public',signature:'(integer)'})};
  const b=pg?{...a,signature:'(text)'}:{database,name:'cb_calc',type:'procedure' as const};
  const targets=pg?[a,b,{...a,schema:'audit'},{database,schema:'audit',name:'cb_calc_proc',type:'procedure',signature:'()'}]:[a,b];
  const all=await list();
  expect(all.hasMore).toBe(false);
  expect(all.items).toHaveLength(targets.length);
  expect(all.items).toEqual(expect.arrayContaining(targets));
  expect(JSON.stringify(all)).not.toContain('PRIVATE_DEFAULT');
  const resolve=(routine:SqlRoutine)=>readRoutines(db,{action:'resolveRoutine',routine},signal);
  for(const item of all.items)expect((await resolve(item)).items).toEqual([item]);
  expect(await readRoutines(db,{...request,limit:1,offset:0},signal))
    .toEqual({kind:'routines',items:[all.items[0]],hasMore:true});
  if(!pg)expect((await readRoutines(db,{...request,database:'shopmirror'},signal)).items)
    .toEqual([{...b,database:'shopmirror'}]);
  const drop=()=>sql(pg?'DROP FUNCTION public.cb_calc(integer)':'DROP FUNCTION shop.cb_calc');
  if(process.env.CONNBASE_TEST_ROUTINE_APP){
    const path='../../scripts/verify-routines-ui.mjs';
    await (await import(path)).verifyRoutineDesktop(process.env.CONNBASE_TEST_ROUTINE_APP,driverPath(config.type),config,a,b,drop);
  }else await drop();
  await expect(resolve(a)).rejects.toThrow();
  expect((await resolve(b)).items).toEqual([b]);
}
