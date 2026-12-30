// This signed connector exposes one self-contained, read-only service per approved tab.
exports.createFilesystem=(identity,lifetime)=>{
  if(identity.providerId!=='manual'||'connectionId' in identity)throw Error('身份不匹配');
  const root='manual://guide/',name='开始使用.txt',uri=root+encodeURIComponent(name);
  const data=Buffer.from('入门手册\n\n此文档随插件提供。可选择下载保存副本，用完后点击撤销访问。\n');
  const etag='manual-v1';
  function check(input,signal,target){
    lifetime.throwIfAborted();
    signal.throwIfAborted();
    if(input.providerId!==identity.providerId||'connectionId' in input||input.uri!==target)throw Error('目标不匹配');
  }
  return {
    async list(input,signal){
      check(input,signal,root);
      if(input.cursor!==undefined)throw Error('没有下一页');
      return {entries:[{name,uri,kind:'file',size:data.length,contentType:'text/plain'}]};
    },
    async read(input,signal){
      check(input,signal,uri);
      const bytes=data.subarray(0,input.maxBytes);
      return {dataBase64:bytes.toString('base64'),contentType:'text/plain',truncated:bytes.length<data.length,etag};
    },
    async download(input,signal){
      check(input,signal,uri);
      const {offset,maxBytes}=input;
      if((offset>0||input.etag!==undefined)&&input.etag!==etag)throw Error('版本变化');
      return {offset,etag,size:data.length,bytes:data.subarray(offset,offset+maxBytes)};
    },
  };
};
