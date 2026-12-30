import {join} from 'node:path';
import releases from '../../../bundled-plugins.lock.json';
import type {OfficialEntry, OfficialSource} from '../../shared/types/localTools';
import {MAX_PACKAGE, readCbpBytes, requireValid} from './localToolPackage';
import {inspectRelease, type LocalToolStore} from './localTools';

type Release = typeof releases.plugins[number];
const sources = ['offline','github','gitee'] as const;
const origins = ['https://github.com/KungFuBytes/ConnBase-Plugins','https://gitee.com/chaolemen/connbase-plugins'];
const mirrors = [['github.com','release-assets.githubusercontent.com'],['gitee.com','foruda.gitee.com']];

function validate(entry:Release) {
  const {id,version,file,sha256,urls}=entry;
  requireValid(/^[a-z][a-z0-9-]*\.cbp$/.test(file) && file !== 'dameng.cbp' &&
    ['drivers.','tools.'].some(prefix=>prefix+file.slice(0,-4)===id) &&
    /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version) && /^[a-f0-9]{64}$/.test(sha256) &&
    urls.length===2 && origins.every((origin,i)=>urls[i]===origin+'/releases/download/'+id+'-v'+version+'/'+file),
    '官方插件目录格式无效');
}

async function download(entry:Release, source:Exclude<OfficialSource,'offline'>, signal:AbortSignal, request:typeof fetch) {
  const index=source==='github'?0:1;
  let url=new URL(entry.urls[index]);
  for(let count=0;count<5;count++){
    signal.throwIfAborted();
    requireValid(url.protocol==='https:' && !url.username && !url.password && !url.port &&
      mirrors[index].includes(url.hostname),'下载地址不属于所选发行渠道');
    const response=await request(url.href,{credentials:'omit',redirect:'manual',signal,referrerPolicy:'no-referrer'})
      .catch(()=>{throw Error('无法连接所选发行渠道，请尝试另一渠道或离线包。');});
    try {
      signal.throwIfAborted();
      if([301,302,303,307,308].includes(response.status)){
        const next=response.headers.get('location');
        requireValid(next,'发行渠道重定向地址缺失');
        url=new URL(next,url);
        continue;
      }
      requireValid(response.status===200 && response.body,'下载失败，请检查所选版本或渠道。');
      requireValid(Number(response.headers.get('content-length'))<=MAX_PACKAGE,'插件包大小超出限制');
      const chunks:Uint8Array[]=[];
      let total=0;
      const reader=response.body.getReader();
      try {
        for(;;){
          const {done,value}=await reader.read();
          signal.throwIfAborted();
          if(done) break;
          total+=value.byteLength;
          requireValid(total<=MAX_PACKAGE,'插件包大小超出限制');
          chunks.push(value);
        }
      } finally {reader.releaseLock();}
      return Buffer.concat(chunks);
    } finally {await response.body?.cancel().catch(()=>{});}
  }
  throw Error('发行渠道重定向次数过多');
}

/** Only the application's pinned releases may be fetched. The renderer never specifies a path or URL. */
export class OfficialCatalog {
  private pending?:AbortController;
  private cache?:Promise<OfficialEntry[]>;
  constructor(private store:LocalToolStore, private directory:string|null, private request:typeof fetch = fetch) {}

  list():Promise<OfficialEntry[]> {
    return this.cache ??= this.entries();
  }

  private async entries():Promise<OfficialEntry[]> {
    const results:OfficialEntry[]=[];
    for(const release of releases.plugins) {
      validate(release);
      const {id,version,sha256}=release;
      const item:OfficialEntry={id,version,sha256};
      if(this.directory===null) {results.push(item);continue;}
      try {
        item.tool=inspectRelease(release,await readCbpBytes(join(this.directory,release.file)));
      } catch {
        item.problem='离线包缺失或校验失败，原文件已保留。';
      }
      results.push(item);
    }
    return results;
  }

  reset() {
    this.pending?.abort();
    this.pending=undefined;
    this.store.cancelPreview();
  }

  async preview(id:string, source:string) {
    const entry=releases.plugins.find(item=>item.id===id);
    requireValid(entry && sources.some(channel=>channel===source),'请选择目录中的插件和发行渠道');
    validate(entry);
    this.reset();
    const controller=this.pending=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(45000)]);
    try {
      if(source==='offline' && this.directory===null)throw Error('请从发行渠道下载或导入本地插件。');
      const bytes=source==='offline' ? await readCbpBytes(join(this.directory!,entry.file))
        : await download(entry,source as 'github'|'gitee',signal,this.request);
      signal.throwIfAborted();
      const result=this.store.reviewOfficial(entry,bytes);
      return {...result,integrity:{source:source as OfficialSource,sha256:entry.sha256}};
    } finally { if(this.pending===controller) this.pending=undefined; }
  }
}
