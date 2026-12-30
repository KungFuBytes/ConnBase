import { describe, expect, it, afterEach } from 'vitest';
import { mkdtemp, readdir, readFile, writeFile, link, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlScriptFiles } from '../plugins/workbenches/data/src/main/io/sqlScriptFiles';

const work: string[]=[];
async function setup(){
  const dir=await mkdtemp(join(tmpdir(),'connbase-sql-script-'));
  work.push(dir);
  return {dir,source:join(dir,'draft.sql'),files:new SqlScriptFiles()};
}
afterEach(async()=>{await Promise.all(work.splice(0).map(dir=>rm(dir,{recursive:true,force:true})));});

describe('SQL script storage',()=>{
  it('retains BOM and CRLF, only exposes a handle and rejects stale or foreign handles',async()=>{
    const {source,files,dir}=await setup();
    await writeFile(source,'\ufeffSELECT 1;\r\n-- 中文\r\n');
    const opened=await files.open(source);
    expect(opened.text).toBe('SELECT 1;\n-- 中文\n');
    expect(opened.file.name).toBe('draft.sql');
    expect(JSON.stringify(opened)).not.toContain(dir);
    await expect(new SqlScriptFiles().save(opened.file.id,'blocked')).rejects.toThrow();
    await files.save(opened.file.id,'SELECT :n;\n');
    expect(await readFile(source,'utf8')).toBe('\ufeffSELECT :n;\r\n');
    await writeFile(source,'external');
    await expect(files.save(opened.file.id,'stale')).rejects.toThrow(/变化/);
    files.release(opened.file.id);
    await expect(files.save(opened.file.id,'stale')).rejects.toThrow();
    expect(await readFile(source,'utf8')).toBe('external');
    expect(await readdir(dir)).toEqual(['draft.sql']);
  });
  it('creates without overwriting, checks workspace liveness before publishing and rejects invalid output',async()=>{
    const {source,files,dir}=await setup();
    const file=await files.create(source,'SELECT 1');
    await expect(files.create(source,'SELECT 2')).rejects.toThrow();
    await expect(files.save(file.id,'SELECT \u0000')).rejects.toThrow();
    await expect(files.save(file.id,'SELECT \udcff')).rejects.toThrow();
    await expect(files.save(file.id,'new',()=>{throw Error('locked');})).rejects.toThrow('locked');
    expect(await readFile(source,'utf8')).toBe('SELECT 1');
    expect(await readdir(dir)).toEqual(['draft.sql']);
    await files.save(file.id,'SELECT 3');
    expect(await readFile(source,'utf8')).toBe('SELECT 3');
  });
  it('refuses invalid UTF-8, binary, mixed endings, oversized files and non-sql output',async()=>{
    const {source,files,dir}=await setup();
    for(const data of [Buffer.from([0xff,0xfe]), Buffer.from('a\0'), Buffer.from('a\r\nb\n'), Buffer.alloc(4*1024*1024+1,97)]){
      await writeFile(source,data);
      await expect(files.open(source)).rejects.toThrow();
      expect((await readFile(source)).equals(data)).toBe(true);
    }
    await expect(files.create(join(dir,'other.txt'),'x')).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['draft.sql']);
  });
  it('rejects hard links and overlapping edits',async()=>{
    const {source,files,dir}=await setup();
    const file=await files.create(source,'A');
    const results=await Promise.allSettled([files.save(file.id,'B'),files.save(file.id,'C')]);
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    await link(source,join(dir,'alias.sql'));
    await expect(files.open(source)).rejects.toThrow();
    await expect(files.save(file.id,'D')).rejects.toThrow();
    expect(await readFile(source,'utf8')).toBe('B');
  });
});
