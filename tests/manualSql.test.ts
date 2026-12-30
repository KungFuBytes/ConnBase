import {EventEmitter} from 'node:events';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {ManualSqlSessions} from '../plugins/workbenches/data/src/main/ipc/manualSql';

function setup() {
  const owner = Object.assign(new EventEmitter(),{id:3,isDestroyed:()=>false});
  const result = {results:[],hasError:false,totalDurationMs:1};
  const session = {active:vi.fn(()=>true), execute:vi.fn(async (_sql:string, _signal?:AbortSignal)=>result),finish:vi.fn(async (_commit:boolean)=>{})};
  const open = vi.fn(async()=>session);
  const adapter = {capabilities:{'sql.manual-transaction':open}};
  const active = {config:{readOnly:false},adapter};
  const registry = {getSession:vi.fn(()=>active)};
  const sessions = new ManualSqlSessions(registry as never,5000);
  const sender=owner as unknown as Electron.WebContents;
  const start=()=>sessions.open(sender,'sql-1','c','shop');
  return {sessions,start,session,sender,owner,registry,active,result,open};
}

describe('editor lease lifecycle',()=>{
  afterEach(()=>vi.useRealTimers());
  it('detects an idle backend disconnect before accepting a commit',async()=>{
    const {sessions,start,session,sender}=setup();
    const token=await start();
    session.active.mockReturnValue(false);
    expect(sessions.active(sender,token)).toBe(false);
    await expect(sessions.finish(sender,token,true)).rejects.toThrow();
    expect(session.finish).not.toHaveBeenCalledWith(true);
  });
  it('binds one connection, database, tab and window to the same session until explicit commit',async()=>{
    const {sessions,start,session,sender,open}=setup();
    const token=await start();
    await expect(start()).rejects.toThrow();
    expect(open).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith('shop');
    await expect(sessions.execute({id:4} as never,token,'SELECT 1')).rejects.toThrow();
    await sessions.execute(sender,token,'SELECT 1');
    await sessions.execute(sender,token,'UPDATE t SET a=2');
    expect(session.execute).toHaveBeenCalledTimes(2);
    await sessions.finish(sender,token,true);
    expect(session.finish).toHaveBeenCalledWith(true);
    await expect(sessions.execute(sender,token,'SELECT 1')).rejects.toThrow();
  });
  it('refuses read-only connections, changed adapters and invalid commit flags', async()=>{
    const {sessions,start,session,sender,registry,active}=setup();
    active.config.readOnly=true;
    await expect(start()).rejects.toThrow(/只读/);
    active.config.readOnly=false;
    const token=await start();
    await expect(sessions.finish(sender,token,'false' as never)).rejects.toThrow();
    registry.getSession.mockReturnValue({...active,adapter:{...active.adapter}});
    await expect(sessions.finish(sender,token,true)).rejects.toThrow();
    expect(session.finish).toHaveBeenCalledWith(false);
    expect(session.finish).not.toHaveBeenCalledWith(true);
  });
  it('expires only idle sessions and never renews on status checks', async()=>{
    vi.useFakeTimers();
    const {sessions,start,session,sender}=setup();
    const token=await start();
    await vi.advanceTimersByTimeAsync(4500);
    expect(sessions.active(sender,token)).toBe(true);
    await vi.advanceTimersByTimeAsync(501);
    expect(session.finish).toHaveBeenCalledWith(false);
    expect(sessions.active(sender,token)).toBe(false);
  });
  it('ends the session on query error or reload and refuses a racing commit',async()=>{
    const {sessions,start,session,sender,owner,result}=setup();
    const token=await start();
    let resolve!: (response:typeof result)=>void;
    session.execute.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));
    const running=sessions.execute(sender,token,'SELECT 1');
    await expect(sessions.finish(sender,token,true)).rejects.toThrow(/执行/);
    resolve({...result,hasError:true});
    expect((await running).hasError).toBe(true);
    expect(session.finish).toHaveBeenCalledWith(false);
    expect(sessions.active(sender,token)).toBe(false);
    await start();
    owner.emit('did-navigate');
    expect(session.finish).toHaveBeenCalledTimes(2);
  });
});
