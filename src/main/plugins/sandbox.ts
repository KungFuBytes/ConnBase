// Executed only as an Electron utility process or standalone SDK child.
// The ES module is data for the WASM interpreter. No Node object is exported to the guest.
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, Scope, type QuickJSHandle } from 'quickjs-emscripten-core';
import { scriptLimits as limits } from '../../shared/types/pluginScript';

interface Job { code: string; input: string; wasm?: string }
type Reply = { json: string } | { error: 'timeout' | 'module' | 'entry' | 'run' | 'result' | 'size' };

// Only a bounded env.memory import. Reject module-owned memory, starts and tables
// before instantiating the module, including a module with an infinite start handler.
function executeWasm(encoded:string, input:string): Reply {
  try {
    const bytes=Uint8Array.from(Buffer.from(encoded,'base64'));
    if (bytes.length>65536) return {error:'size'};
    for (let i=8; i<bytes.length;) {
      const tag=bytes[i++];
      if ([4,5,8].includes(tag)) return {error:'module'};
      let size=0, shift=0, b;
      do {
        if (i>=bytes.length || shift>28) return {error:'module'};
        b=bytes[i++];
        size+=(b&127)*2**shift;
        shift+=7;
      } while (b&128);
      i+=size;
    }
    const module=new WebAssembly.Module(bytes);
    const imports=WebAssembly.Module.imports(module);
    if (imports.length!==1 || imports[0].kind!=='memory'||imports[0].module!=='env'||imports[0].name!=='memory') {
      return {error:'module'};
    }
    const memory=new WebAssembly.Memory({initial:32,maximum:256});
    const {run}=new WebAssembly.Instance(module,{env:{memory}}).exports;
    if (typeof run!=='function') return {error:'entry'};
    const start=1048576;
    const data=JSON.parse(input);
    const payload=new TextEncoder().encode(data.view || data.action?input:data.text);
    new Uint8Array(memory.buffer,start,payload.length).set(payload);
    const value=run(start,payload.length);
    if (typeof value!=='bigint') return {error:'result'};
    const ptr=Number(BigInt.asUintN(64,value)>>32n);
    const len=Number(value&0xffffffffn);
    if (len>limits.maxResultBytes || ptr+len>memory.buffer.byteLength) return {error:'size'};
    const text=new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(memory.buffer,ptr,len));
    return {json:JSON.stringify({type:'text',text})};
  } catch {return {error:'module'};}
}

async function execute({code,input,wasm}: Job): Promise<Reply> {
  if (wasm!==undefined) return executeWasm(wasm,input);
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const deadline = performance.now() + limits.executionMs;
  let stage: Extract<Reply,{error:string}>['error'] = 'module';
  try {
    return Scope.withScope<Reply>(scope => {
      const runtime = scope.manage(engine.newRuntime());
      runtime.setMemoryLimit(limits.memoryBytes);
      runtime.setMaxStackSize(limits.stackBytes);
      runtime.setInterruptHandler(() => performance.now() >= deadline);
      const ctx = scope.manage(runtime.newContext());
      function unwrap(result: {value?: QuickJSHandle; error?: QuickJSHandle}) {
        if (result.error) {
          result.error.dispose();
          throw new Error('Guest call failed');
        }
        return scope.manage(result.value!);
      }
      const json = scope.manage(ctx.getProp(ctx.global,'JSON'));
      const parse = scope.manage(ctx.getProp(json,'parse'));
      const stringify = scope.manage(ctx.getProp(json,'stringify'));
      const raw = scope.manage(ctx.newString(input));
      const request = unwrap(ctx.callFunction(parse,json,raw));
      const module = unwrap(ctx.evalCode(code,'index.mjs',{type:'module'}));
      stage = 'entry';
      const run = scope.manage(ctx.getProp(module,'run'));
      if (ctx.typeof(run) !== 'function') return {error:stage};
      stage = 'run';
      const output = unwrap(ctx.callFunction(run,ctx.undefined,request));
      stage = 'result';
      const state = ctx.getPromiseState(output);
      if (state.type !== 'fulfilled' || !state.notAPromise) {
        if (state.type === 'fulfilled') state.value.dispose();
        if (state.type === 'rejected') state.error.dispose();
        return {error:stage};
      }
      const string = unwrap(ctx.callFunction(stringify,json,output));
      if (ctx.typeof(string) !== 'string') return {error:stage};
      const value = ctx.getString(string);
      if (Buffer.byteLength(value) > limits.maxResultBytes) return {error:'size'};
      return {json:value};
    });
  } catch {
    // Guest exceptions may contain user data. Never serialize exception text or stack to the host.
    return {error:performance.now() >= deadline ? 'timeout' : stage};
  }
}

const parent = process.parentPort;
async function handle(job: Job) {
  const result = await execute(job).catch(() => ({error:'module'}));
  if (parent) parent.postMessage(result);
  else process.send?.(result);
}
if (parent) parent.once('message',event => void handle(event.data));
else process.once('message',(job: Job) => void handle(job));
