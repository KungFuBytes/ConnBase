import {afterEach,expect,it,vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {existsSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {runProgram} from '../src/main/plugins/stdioRunner';
import {validateExtension} from '../src/main/tools/localToolExtension';

vi.mock('node:child_process',()=>({spawn:vi.fn()}));
afterEach(()=>{vi.useRealTimers();vi.resetAllMocks()});
const plugin={id:'demo.user',version:'1.0.0',service:'demo.reports',protocolVersion:1 as const};
const hello={...plugin,capabilities:['run','progress','cancel']};
const result={type:'text',text:'done'};
const secret='do-not-send-before-handshake';

function start(){
  const controller=new AbortController(),stdout=new PassThrough(),stdin=new PassThrough();
  const close=(code:number|null=0)=>child.emit('close',code);
  const child=Object.assign(new EventEmitter(),{stdin,stdout,kill:vi.fn(()=>{close(null);return true})});
  const writes:any[]=[];
  stdin.on('data',bytes=>writes.push(JSON.parse(bytes.toString('utf8'))));
  vi.mocked(spawn).mockReturnValueOnce(child as never);
  const updates=vi.fn();
  const done=runProgram('local.exe',plugin,secret,controller.signal,updates);
  const last=()=>writes.at(-1);
  const line=(data:unknown)=>stdout.write(JSON.stringify(data)+'\n');
  const reply=(data:unknown,id=last().id)=>line({jsonrpc:'2.0',id,result:data});
  const run=()=>{reply(hello);reply({connected:true});return last().id};
  const progress=(requestId:string,percent:number,id=1)=>line({jsonrpc:'2.0',id,method:'progress',params:{requestId,percent}});
  return {done,controller,child,close,writes,last,line,reply,run,progress,updates};
}

it('requires native protocol 1 and rejects unversioned and unknown contracts',()=>{
  const parse=(extra:object)=>validateExtension({runtime:{type:'stdio',service:plugin.service,...extra},ui:false,ai:false},plugin.id);
  expect(parse({protocolVersion:1}).runtime).toMatchObject({protocolVersion:1});
  for(const extra of [{},{protocolVersion:0},{protocolVersion:'1'},{protocolVersion:2},{protocolVersion:1,path:'path'}])
    expect(()=>parse(extra)).toThrow();
});

it('delivers input only to the matched service, acknowledges progress and requires clean shutdown',async()=>{
  const s=start();
  const opts=vi.mocked(spawn).mock.calls[0][2]!;
  expect(opts.shell).toBe(false);
  expect(Object.keys(opts.env!).sort()).toEqual(['LANG','TEMP','TMP',...(process.env.SystemRoot?['SystemRoot']:[])].sort());
  expect(s.last()).toEqual({jsonrpc:'2.0',method:'initialize',id:expect.any(String),params:{protocolVersion:1}});
  const bytes=Buffer.from(JSON.stringify({jsonrpc:'2.0',id:s.last().id,result:hello})+'\r\n');
  for(const b of bytes)s.child.stdout.write(Buffer.from([b]));
  expect(s.last().method).toBe('connect');
  expect(JSON.stringify(s.writes)).not.toContain(secret);
  s.reply({connected:true});
  const run=s.last();
  expect(run).toMatchObject({method:'run',params:{text:secret}});
  s.progress(run.id,15);
  expect(s.last()).toEqual({jsonrpc:'2.0',id:1,result:{accepted:true}});
  expect(s.updates).toHaveBeenCalledWith(15);
  s.progress(run.id,99,2);
  s.reply(result,run.id);
  expect(s.last().method).toBe('disconnect');
  s.reply({connected:false});
  expect(new Set(s.writes.filter(x=>x.method).map(x=>x.id)).size).toBe(4);
  expect(s.child.stdin.writableEnded).toBe(true);
  s.close();
  await expect(s.done).resolves.toEqual(result);
  expect(existsSync(String(opts.cwd))).toBe(false);
});

it('does not send any data to a mismatched binary or accept old one-shot replies',async()=>{
  for(const bad of [result,{...hello,version:'1.0.1'},{...hello,id:'other'},{...hello,service:'x'},
    {...hello,protocolVersion:2},{...hello,capabilities:['run']},{...hello,extra:true}]){
    const s=start();s.reply(bad);
    await expect(s.done).rejects.toThrow(/握手/);
    expect(JSON.stringify(s.writes)).not.toContain(secret);
    expect(s.child.kill).toHaveBeenCalledOnce();
  }
});

it('rejects wrong IDs, invalid UTF-8, oversized frames, leaked fields and out-of-order progress',async()=>{
  for(const bad of [
    (s:ReturnType<typeof start>)=>s.reply(result,'other'),
    (s:ReturnType<typeof start>)=>s.child.stdout.write(Buffer.from([255,10])),
    (s:ReturnType<typeof start>)=>s.child.stdout.write(Buffer.alloc(300000,32)),
    (s:ReturnType<typeof start>,id:string)=>s.line({jsonrpc:'2.0',id,method:'progress',params:{requestId:id,percent:1,note:secret}}),
    (s:ReturnType<typeof start>)=>s.progress('wrong',10),
    (s:ReturnType<typeof start>,id:string)=>s.progress(id,101),
    (s:ReturnType<typeof start>,id:string)=>{s.progress(id,10);s.progress(id,5,2)},
    (s:ReturnType<typeof start>,id:string)=>{s.progress(id,10);s.progress(id,20,1)},
    (s:ReturnType<typeof start>,id:string)=>s.line({jsonrpc:'2.0',id,error:{message:secret}}),
    (s:ReturnType<typeof start>,id:string)=>s.line({jsonrpc:'2.0',id,result,error:{message:secret}}),
    (s:ReturnType<typeof start>)=>s.reply({type:'json',value:{},extra:'x'}),
  ]){
    const s=start();bad(s,s.run());
    await expect(s.done).rejects.toThrow(/本机程序/);
    await expect(s.done).rejects.not.toThrow(secret);
    expect(s.child.kill).toHaveBeenCalled();
  }
});

it('discards replies on abort and force stops a program that ignores cancellation',async()=>{
  vi.useFakeTimers();
  const s=start(),id=s.run();s.controller.abort();
  expect(s.last()).toEqual({jsonrpc:'2.0',method:'cancel',params:{requestId:id}});
  s.progress(id,44);s.reply(result,id);
  expect(s.updates).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1000);
  await expect(s.done).rejects.toThrow(/取消/);
  expect(s.child.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('reports timeout, premature EOF, unexpected output and dirty exit without returning partial success',async()=>{
  vi.useFakeTimers();
  for(const phase of ['handshake','idle','absolute','early','extra','dirty','hang']){
    const s=start();
    if(phase==='handshake')vi.advanceTimersByTime(6000);
    else{
      const id=s.run();
      if(phase==='idle')vi.advanceTimersByTime(33000);
      else if(phase==='absolute'){
        for(let i=1;i<35;i++){s.progress(id,i,i);vi.advanceTimersByTime(20000)}
      }else{
        s.reply(result,id);
        if(phase==='early')s.close();
        else{
          s.reply({connected:false});
          if(phase==='extra')s.line({});
          if(phase==='dirty')s.close(1);
          if(phase==='hang')vi.advanceTimersByTime(6000);
        }
      }
    }
    await expect(s.done).rejects.toThrow(/本机程序/);
    expect(vi.getTimerCount()).toBe(0);
  }
});
