import {expect,it,vi} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {CreateSshHub,SshHub, SSHConfig} from '../sdk/driver';
import {SshPool} from '../src/main/drivers/sshPool';
import type {ConnectorPlugin} from '../src/shared/plugins/catalog';
const provider={id:'drivers.ssh',version:'2.0.2'} as ConnectorPlugin;
const jump:SSHConfig={host:'jump.invalid',hostFingerprint:'SHA256:'+'A'.repeat(43),
  username:'tester',enabled:true,port:22,authMethod:'password'};
const mockHub=()=>({
  close:vi.fn(),
  forward:vi.fn(async()=>({localHost:'127.0.0.1',localPort:3456,close:vi.fn(async()=>{})})),
});

it('key replacement at the same path cannot reuse the old login',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'cb-jump-key-'));
  const pool=new SshPool();
  const privateKeyPath=join(dir,'fixture');
  const factory=vi.fn<CreateSshHub>(async()=>mockHub());
  const login=()=>pool.open(factory,provider,'owner','dev',{...jump,authMethod:'privateKey',privateKeyPath},
    'db.invalid',3306,3000,new AbortController().signal,vi.fn());
  try {
    writeFileSync(privateKeyPath,'fixture 1');
    const first=await login();
    writeFileSync(privateKeyPath,'fixture 2');
    const second=await login();
    expect(factory).toHaveBeenCalledTimes(2);
    expect(factory.mock.calls.map(args=>args[0].privateKey)).toEqual(['fixture 1','fixture 2']);
    rmSync(privateKeyPath);
    await expect(login()).rejects.toMatchObject({code:'SSH_KEY'});
    await first.close();
    await second.close();
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it('cancelling one wait does not close the handshake for other borrowers',async()=>{
  const pool=new SshPool();
  let resolve!:(hub:SshHub)=>void;
  const promise=new Promise<SshHub>(done=>{resolve=done;});
  const gate={promise,resolve};
  const factory=vi.fn<CreateSshHub>(()=>gate.promise);
  const first=new AbortController(), second=new AbortController();
  const open=(signal:AbortSignal)=>pool.open(factory,provider,'owner','dev',jump,'db.invalid',3306,6000,signal,vi.fn());
  const pending=open(first.signal);
  const next=open(second.signal);
  first.abort();
  await expect(pending).rejects.toMatchObject({name:'AbortError'});
  expect(factory).toHaveBeenCalledTimes(1);
  expect(factory.mock.calls[0][2].aborted).toBe(false);
  const hub=mockHub();
  gate.resolve(hub);
  const lease=await next;
  expect(hub.forward).toHaveBeenCalledTimes(1);
  await lease.close();
  await lease.close();
  expect(hub.close).toHaveBeenCalledTimes(1);
});

it('aborts the last pending handshake, closes late arrivals and isolates environments',async()=>{
  const pool=new SshPool();
  let resolve!:(hub:SshHub)=>void;
  const promise=new Promise<SshHub>(done=>{resolve=done;});
  const gate={promise,resolve};
  const factory=vi.fn<CreateSshHub>(()=>gate.promise);
  const cancel=new AbortController();
  const pending=pool.open(factory,provider,'owner','dev',jump,'db.invalid',3306,6000,cancel.signal,vi.fn());
  cancel.abort();
  await expect(pending).rejects.toMatchObject({name:'AbortError'});
  expect(factory.mock.calls[0][2].aborted).toBe(true);
  const late=mockHub();
  gate.resolve(late);
  await gate.promise;
  expect(late.close).toHaveBeenCalledTimes(1);
  expect(late.forward).not.toHaveBeenCalled();
  const connected=vi.fn<CreateSshHub>(async()=>mockHub());
  const leases=await Promise.all(['dev','prod'].map(env=>pool.open(connected,provider,'owner',env,jump,
    'db.invalid',3306,6000,new AbortController().signal,vi.fn())));
  expect(connected).toHaveBeenCalledTimes(2);
  await Promise.all(leases.map(lease=>lease.close()));
});
