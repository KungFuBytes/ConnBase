import { buildSync } from 'esbuild';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { runScript } from '../src/main/plugins/scriptRunner';

const dir = mkdtempSync(join(tmpdir(),'connbase-guest-'));
const worker = join(dir,'sandbox.cjs');
beforeAll(() => {
  buildSync({ entryPoints:['src/main/plugins/sandbox.ts'], outfile:worker, bundle:true, platform:'node', target:'node20' });
});
afterAll(()=>rmSync(dir,{recursive:true,force:true}));

it('runs a portable module with bounded guest memory and UTF-8 input',async()=>{
  const bytes = readFileSync('examples/sdk/uppercase/index.wasm');
  expect(await runScript(worker,bytes,{text:'aBc中文'})).toEqual({type:'text',text:'ABC中文'});
  await expect(runScript(worker,Buffer.from('bad'),{text:''})).rejects.toThrow();
});

it('executes an external ES module with only JSON data and no host APIs', async () => {
  const result = await runScript(worker, `export function run({text}){
    return {type:'json',value:[text.toUpperCase(),typeof process,typeof require,typeof fetch,typeof WebSocket,typeof document]}
  }`,{text:'hello'});
  expect(result).toEqual({type:'json',value:['HELLO','undefined','undefined','undefined','undefined','undefined']});
});

it('rejects a malformed table rather than displaying partially interpreted rows', async () => {
  await expect(runScript(worker,`export function run(){return {type:'table',columns:['n'],rows:[[1,2]]}}`,{text:''})).rejects.toThrow(/结果/);
});

it('bounds resources, cancels work and recovers with a fresh context', async () => {
  const spin='export function run(){for (;;) {}}';
  const request=new AbortController();
  let failures=0;
  const failed=()=>{ failures++; };
  const pending=runScript(worker,spin,{text:''},request.signal,failed);
  request.abort();
  await expect(pending).rejects.toThrow(/取消/);
  expect(failures).toBe(0);
  await expect(runScript(worker,spin,{text:''},undefined,failed)).rejects.toThrow(/超时/);
  expect(failures).toBe(1);
  for (const code of [
    'import fs from "node:fs";export function run(){return fs}',
    'export async function run(){return {type:"text", text:"pending"}}',
    'export function run(){return {type:"text", text:"a".repeat(262145)}}',
    'export function run(){throw new Error("secret user data")}',
    'export function run(){return {type:"text",text:"a",html:"<img>"}}',
  ]) {
    await expect(runScript(worker,code,{text:''})).rejects.toThrow(/载入失败|结果规范|执行失败|输出超过/);
  }
  expect(await runScript(worker,'export function run(){return {type:"text",text:"ok"}}',{text:''})).toEqual({type:'text',text:'ok'});
});
