import {afterEach,describe,expect,it,vi} from 'vitest';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {OfficialCatalog} from '../src/main/tools/officialCatalog';
import {LocalToolStore} from '../src/main/tools/localTools';
import lock from '../bundled-plugins.lock.json';

const fixture = () => {
  const dir=mkdtempSync(join(tmpdir(),'cb-official-'));
  cleanup.push(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new LocalToolStore(dir);
  const request=vi.fn<typeof fetch>();
  const catalog=new OfficialCatalog(store,'examples/optional',request);
  return {store,catalog,request};
};
const cleanup:(()=>void)[]=[];
afterEach(()=>cleanup.splice(0).forEach(remove=>remove()));

describe('发行目录',()=>{
  it('离线校验所有发行包，预览与安装分开，锁定后预览作废', async()=>{
    const {catalog,store,request}=fixture();
    const entries=await catalog.list();
    expect(entries.map(p=>p.id)).toEqual(lock.plugins.map(p=>p.id));
    for (const entry of entries) expect(entry.tool?.version).toBe(entry.version);
    expect(request).not.toHaveBeenCalled();
    const preview=await catalog.preview('drivers.mysql','offline');
    expect(preview.tool.connector?.driver).toBe('mysql');
    expect(preview.integrity?.sha256).toBe(entries.find(p=>p.id==='drivers.mysql')?.sha256);
    expect(store.list()).toEqual([]);
    catalog.reset();
    expect(()=>store.install(preview.token)).toThrow();
    const again=await catalog.preview('drivers.mysql','offline');
    expect(store.install(again.token)).toHaveLength(1);
    await expect(catalog.preview('drivers.mysql','offline')).rejects.toThrow(/高于/);
  });
  it('只接受指定发行渠道与插件，禁止任意 URL、外域跳转、错包和超限',async()=>{
    const {catalog,request}=fixture();
    await expect(catalog.preview('../outside','github')).rejects.toThrow();
    await expect(catalog.preview('tools.json','https://invalid.example')).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(new Response(null,{status:302,headers:{location:'https://invalid.example/a'}}));
    await expect(catalog.preview('tools.json','github')).rejects.toThrow(/地址/);
    expect(request).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce(new Response('wrong'));
    await expect(catalog.preview('tools.json','gitee')).rejects.toThrow(/SHA-256/);
    request.mockResolvedValueOnce(new Response('x',{headers:{'content-length':'33554432'}}));
    await expect(catalog.preview('tools.json','github')).rejects.toThrow(/大小/);
  });
  it('由主进程固定两端地址，保留经过核验的快照，取消下载禁止迟到响应',async()=>{
    const {catalog,store,request}=fixture();
    const content=readFileSync('examples/optional/json.cbp');
    const release=lock.plugins.find(entry=>entry.id==='tools.json')!;
    for (const [index,source] of ['github','gitee'].entries()) {
      request.mockResolvedValueOnce(new Response(content));
      const item=await catalog.preview(release.id,source);
      expect(item.tool.id).toBe(release.id);
      expect(request).toHaveBeenLastCalledWith(release.urls[index],
        expect.objectContaining({credentials:'omit',redirect:'manual'}));
    }
    let finish!:(response:Response)=>void;
    request.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    const result=catalog.preview(release.id,'github');
    catalog.reset();
    finish(new Response(content));
    await expect(result).rejects.toThrow();
    expect(store.list()).toEqual([]);
  });
});
