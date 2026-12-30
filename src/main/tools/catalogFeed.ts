import {lstatSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {CatalogFeedState,CatalogUpdate} from '../../shared/types/localTools';
import {catalogAddress} from '../../shared/utils/catalogAddress';
import {persistSettings} from '../plugins/extensionGrants';
import type {CryptoStore} from '../security/cryptoStore';
import {catalogLimit,CatalogValidationError} from './publishers';

const interval=6*3600_000;
const retry=15*60_000;
const invalid='订阅设置无法读取或已被修改。原文件已保留，请检查 publisher-feed.json 后重启。';

export async function downloadCatalog(url:string,signal:AbortSignal,request:typeof fetch):Promise<Buffer>{
  if(!catalogAddress(url))throw Error('无效的发行目录网址');
  signal.throwIfAborted();
  const response=await request(url,{
    signal,redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',
    headers:{'Accept-Encoding':'identity'},
  });
  const reader=response.body?.getReader();
  if(!reader)throw Error('缺少发行目录');
  try{
    signal.throwIfAborted();
    const length=response.headers.get('content-length'), encoding=response.headers.get('content-encoding');
    if(response.status!==200 || response.redirected || encoding && encoding!=='identity' ||
      length!==null && (!/^[0-9]+$/.test(length)||Number(length)>catalogLimit))throw Error('发行目录响应无效');
    const output=Buffer.allocUnsafe(length===null?catalogLimit:Number(length));
    let total=0;
    for(;;){
      const {value,done}=await reader.read();
      signal.throwIfAborted();
      if(done)break;
      if(total+value.byteLength>output.length)throw Error('发行目录大小不符');
      output.set(value,total);
      total+=value.byteLength;
    }
    if(total<=64 || length!==null&&Number(length)!==total)throw Error('发行目录不完整');
    return output.subarray(0,total);
  }finally{await reader.cancel().catch(()=>{});}
}

function readSource(file:string){
  let stat;
  try{stat=lstatSync(file);}
  catch(err){if((err as NodeJS.ErrnoException).code==='ENOENT')return;throw err;}
  if(!stat.isFile()||stat.size>32768)throw Error(invalid);
  return readFileSync(file,'utf8');
}

/** Only the main window may subscribe. The URL grants no signing authority.
 * The active workspace owns the timer, consent snapshot and in-flight request. */
export class CatalogFeed {
  private readonly file:string;
  private snapshot?:string;
  private status:CatalogFeedState={url:null,running:false};
  private active=false;
  private timer?:NodeJS.Timeout;
  private task?:AbortController;
  constructor(directory:string,private readonly vault:Pick<CryptoStore,'encrypt'|'decrypt'>,
    private readonly apply:(bytes:Buffer)=>CatalogUpdate|undefined,
    private readonly notify:(state:CatalogFeedState,applied?:CatalogUpdate)=>void,
    private readonly request:typeof fetch=fetch){
    this.file=join(directory,'publisher-feed.json');
  }
  state(){return {...this.status};}

  start(){
    if(this.active)return;
    this.active=true;
    try{
      this.snapshot=readSource(this.file);
      if(this.snapshot===undefined)return;
      const record=JSON.parse(this.snapshot);
      if(record?.version!==1||Object.keys(record).length!==2||!Object.hasOwn(record,'subscription'))throw Error();
      if(record.subscription===null)return;
      const data=JSON.parse(this.vault.decrypt(record.subscription)!);
      const url=catalogAddress(data.url);
      if(!url||data.purpose!=='publisher-feed'||Object.keys(data).length!==2)throw Error();
      this.status.url=url;
      this.schedule(3000);
    }catch{this.status={url:null,running:false,invalid:true,error:invalid};}
  }

  private requireUnchanged(){
    if(!this.active||this.status.invalid)throw Error(invalid);
    try{if(readSource(this.file)===this.snapshot)return;}catch{ /* Preserve original on any read failure. */ }
    this.stop();
    this.status={url:null,running:false,invalid:true,error:invalid};
    this.notify(this.state());
    throw Error(invalid);
  }

  private save(url:string|null){
    const subscription=url===null?null:this.vault.encrypt(JSON.stringify({purpose:'publisher-feed',url}));
    if(url && !subscription)throw Error('无法保护订阅设置');
    const data={version:1,subscription};
    persistSettings(this.file,data);
    this.snapshot=JSON.stringify(data);
  }

  private schedule(delay:number){
    clearTimeout(this.timer);
    if(!this.status.url||!this.active)return;
    this.status.nextAt=Date.now()+delay;
    this.timer=setTimeout(()=>{void this.refresh().catch(()=>{});},delay);
    this.timer.unref();
  }

  private stop(){
    clearTimeout(this.timer);
    this.task?.abort();
    this.task=undefined;
  }

  close(){
    this.stop();
    this.active=false;
    this.snapshot=undefined;
    this.status={url:null,running:false};
  }

  disable(){
    this.requireUnchanged();
    try{this.save(null);}catch{throw Error('无法保存设置，订阅未关闭。请检查工作台目录权限。');}
    this.stop();
    this.status={url:null,running:false};
    this.notify(this.state());
  }

  async refresh(candidate?:string){
    this.requireUnchanged();
    if(this.task)throw Error('正在检查发行目录，请稍后重试。');
    const url=catalogAddress(candidate===undefined?this.status.url:candidate);
    if(!url)throw Error('请使用 HTTPS 的 .cbtrust 直链。');
    clearTimeout(this.timer);
    const task=this.task=new AbortController();
    const deadline=setTimeout(()=>task.abort(),25000);
    this.status={...this.status,running:true,error:undefined,nextAt:undefined};
    this.notify(this.state());
    let applied:CatalogUpdate|undefined;
    let failure='下载失败，请检查网络、HTTPS 证书及文件直链。';
    try{
      const bytes=await downloadCatalog(url,task.signal,this.request);
      if(this.task!==task)return;
      task.signal.throwIfAborted();
      this.requireUnchanged();
      failure='发行目录验证或写入失败，请核对签名、期号、累计记录和本地目录。';
      applied=this.apply(bytes);
      if(url!==this.status.url){
        failure='目录已核验，但无法保存新订阅。请检查系统密钥服务和工作台目录权限。';
        this.save(url);
      }
      this.status={url,running:false,checkedAt:Date.now()};
    }catch(error){
      if(this.task!==task)return;
      if(error instanceof CatalogValidationError)failure=error.message.replace(/。$/,'')+'。请向发行方核对最新的签名文件。';
      if(this.status.url && this.status.url!==url)failure+=' 原订阅保留。';
      this.status={...this.status,running:false,error:task.signal.aborted?'检查发行目录超时，请稍后重试。':failure};
    }finally{
      clearTimeout(deadline);
      if(this.task===task){
        this.task=undefined;
        this.schedule(this.status.error?retry:interval);
        this.notify(this.state(),applied);
      }
    }
  }
}
