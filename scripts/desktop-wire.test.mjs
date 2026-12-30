import assert from 'node:assert/strict';
import test from 'node:test';
import { encode, decode } from '../desktop/windows/wire.mjs';

const roundTrip = input => decode(JSON.parse(JSON.stringify(encode(input))));
test('rejects an oversized WebView request locally and still accepts subsequent calls', async () => {
  let receive;
  const sent=[];
  globalThis.__MAIN__=false;
  globalThis.window={chrome:{webview:{
    postMessage:msg=>sent.push(msg),
    addEventListener:(_,fn)=>{receive=fn}
  }}};
  try {
    const {ipcRenderer}=await import('../desktop/windows/bridge.mjs');
    await assert.rejects(ipcRenderer.invoke('save','a'.repeat(33554432)),/请求过大/);
    assert.equal(sent.length,0);
    const next=ipcRenderer.invoke('read');
    receive({data:{id:sent[0].id,result:'ready'}});
    assert.equal(await next,'ready');
  } finally {
    delete globalThis.window;
    delete globalThis.__MAIN__;
  }
});
test('native messages preserve nested binary files, unicode and null values', () => {
  const bytes = Uint8Array.from({length: 90000}, (_, i) => i % 256);
  const args = [null, { data: [bytes, '连接', { bytes: new Uint8Array(0) }] }, false, 0];
  assert.deepEqual(roundTrip({args}).args, args);
  assert.deepEqual(roundTrip({result: {bytes: bytes.buffer}}).result.bytes, bytes);
  assert.deepEqual(roundTrip({result: {bytes: 'AA==',binary: [],args: []}}).result,
    {bytes: 'AA==',binary: [],args: []});
});
test('malformed attachment paths cannot reach inherited properties or IPC routing', () => {
  for(const path of [['args','__proto__','polluted'], ['channel','0'], ['args',0,'missing'], ['args',0,'label']]){
    assert.throws(()=>decode({channel:'safe',args:[{label:42}],binary:[path]}));
  }
  assert.equal(Object.hasOwn(Object.prototype,'polluted'),false);
});
