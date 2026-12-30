import {EventEmitter} from 'node:events';
import type {IpcMainInvokeEvent} from 'electron';
import {expect,it,vi} from 'vitest';
import {registerConnectionQuestions} from '../src/main/ipc/connectionQuestions';
import type {WorkspaceAccess} from '../src/main/security/access';
import type {ConnectionQuestion,PendingConnectionQuestion} from '../src/shared/types/connection';

function fixture(){
  const send=vi.fn();
  const owner=Object.assign(new EventEmitter(),{send,isDestroyed:()=>false});
  const event={sender:owner,senderFrame:{}} as unknown as IpcMainInvokeEvent;
  const access={epoch:1,requireOwner:vi.fn(),requireOpen:vi.fn(),
    handle:vi.fn()} as unknown as WorkspaceAccess;
  const forOwner=registerConnectionQuestions(access);
  const reply=vi.mocked(access.handle).mock.calls[0][1];
  const question:ConnectionQuestion={intent:'connect',connectionName:'主库',env:'prod',connectorName:'例子',
    connectorId:'example',version:'1.0.0',expiresAt:Date.now()+10000,spec:{kind:'secret',prompt:'动态码'}};
  const controller=new AbortController();
  const ask=()=>forOwner(event)(question,controller.signal);
  const id=()=>(send.mock.calls.at(-1)![1] as PendingConnectionQuestion).id;
  return {owner,send,access,event,reply,controller,ask,id};
}

it('allows one pending question per main frame and consumes each random id once',async()=>{
  const f=fixture();
  const first=f.ask();
  const id=f.id();
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  await expect(f.ask()).rejects.toThrow();
  expect(await f.reply(f.event,'other','bad')).toBe(false);
  expect(await f.reply({...f.event,senderFrame:{}} as IpcMainInvokeEvent,id,'bad')).toBe(false);
  expect(await f.reply(f.event,id,'one-time-code')).toBe(true);
  expect(await first).toBe('one-time-code');
  expect(await f.reply(f.event,id,'bad')).toBe(false);
  const second=f.ask();
  const id2=f.id();
  expect(id2).not.toBe(id);
  expect(await f.reply(f.event,id,'bad')).toBe(false);
  expect(await f.reply(f.event,id2,null)).toBe(true);
  expect(await second).toBeNull();
  expect(JSON.stringify(f.send.mock.calls)).not.toContain('one-time-code');
  expect(f.owner.listenerCount('destroyed')).toBe(0);
});

it.each(['abort','destroyed','did-start-navigation','lock'])('closes pending verification on %s',async reason=>{
  const f=fixture();
  const request=f.ask(),id=f.id();
  if(reason==='abort')f.controller.abort();
  else if(reason==='lock'){
    vi.mocked(f.access.requireOpen).mockImplementation(()=>{throw Error('locked');});
    expect(await f.reply(f.event,id,'ignore')).toBe(false);
    vi.mocked(f.access.requireOpen).mockReset();
  }else f.owner.emit(reason);
  expect(await request).toBeNull();
  expect(await f.reply(f.event,id,'ignore')).toBe(false);
  expect(f.owner.listenerCount('did-start-navigation')).toBe(0);
  expect(f.owner.listenerCount('destroyed')).toBe(0);
});
