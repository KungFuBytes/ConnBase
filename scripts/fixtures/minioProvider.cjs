// Test-only independent provider appended to the connection-based sample in a disposable signed CBP.
// Each tab receives short-lived URLs for one object. No access key, local path or saved login is needed.
exports.createFilesystem=(id,lifetime)=>{
  if(id.providerId!=='objects'||'connectionId' in id)throw Error('invalid service');
  const {ca,urls}=JSON.parse(process.env.CONNBASE_QA_PRESIGNED);
  const root='s3://private-test/one/',name='test.bin',uri=root+name;
  const stages=new Map();
  lifetime.addEventListener('abort',()=>stages.clear(),{once:true});
  async function call(input,method,signal,headers={},parts=[]){
    if(input.providerId!==id.providerId||'connectionId' in input||
      (input.uri!==uri && !(method==='HEAD'&&input.uri===root)))throw Error('invalid target');
    const address=new URL(urls[method]);
    if(address.protocol!=='https:'||address.hostname!=='127.0.0.1')throw Error('loopback only');
    return new Promise((resolve,reject)=>{
      const req=require('node:https').request(address,{agent:false,method,ca,headers,signal:AbortSignal.any([signal,lifetime])},res=>{
        const body=[];
        let size=0;
        res.on('data',chunk=>{
          size+=chunk.length;
          if(size>4*1024*1024)res.destroy(Error('oversized range'));
          else body.push(chunk);
        });
        res.on('error',reject);
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,bytes:Buffer.concat(body)}));
      });
      req.on('error',reject);
      for(const part of parts)req.write(part);
      req.end();
    });
  }
  async function range(input,signal){
    const {offset,maxBytes,etag}=input;
    const res=await call(input,'GET',signal,{range:'bytes='+offset+'-'+(offset+maxBytes-1),...(etag&&{'if-match':etag})});
    if(res.status!==206)throw Error('S3 did not accept range');
    return {offset,bytes:res.bytes,etag:res.headers.etag,size:Number(res.headers['content-range'].split('/')[1])};
  }
  async function put(input,signal,parts,size){
    const headers={'content-length':size,...(input.create?{'if-none-match':'*'}:{'if-match':input.etag})};
    const {status}=await call(input,'PUT',signal,headers,parts);
    return {success:status===200};
  }
  return {
    async list(input,signal){
      const {status,headers}=await call(input,'HEAD',signal);
      if(status===404)return {entries:[]};
      if(status!==200)throw Error('S3 did not accept HEAD');
      return {entries:[{name,uri,kind:'file',size:Number(headers['content-length'])}]};
    },
    async read(input,signal){
      const {bytes,size,etag}=await range({...input,offset:0},signal);
      return {dataBase64:bytes.toString('base64'),truncated:bytes.length<size,etag};
    },
    download:range,
    async write(input,signal){
      const bytes=Buffer.from(input.dataBase64,'base64');
      return put(input,signal,[bytes],bytes.length);
    },
    async upload(input,signal){
      if(input.providerId!==id.providerId||input.uri!==uri||'connectionId' in input)throw Error('invalid upload');
      const {transferId,phase}=input;
      if(phase==='abort'){stages.delete(transferId);return {aborted:true};}
      if(phase==='begin'){
        if(stages.size||input.size>8*1024*1024)throw Error('invalid size');
        stages.set(transferId,{start:input,parts:[],offset:0});
        return {nextOffset:0};
      }
      const stage=stages.get(transferId);
      if(phase==='chunk'&&input.offset===stage.offset){
        stage.parts.push(input.bytes);
        stage.offset+=input.bytes.length;
        return {nextOffset:stage.offset};
      }
      if(phase!=='commit'||stage.offset!==stage.start.size)throw Error('invalid stage');
      stages.delete(transferId);
      return put(stage.start,signal,stage.parts,stage.offset);
    },
  };
};
