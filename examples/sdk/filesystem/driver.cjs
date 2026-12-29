// For the disposable loopback example only. No credentials leave the connector.
const {request}=require('node:http');
exports.createAdapter=(config,host,port,tunneled)=>{
  if(host!=='127.0.0.1'||config.ssl?.enabled||tunneled)throw Error('此示例仅支持 127.0.0.1 上的临时服务');
  function call(method,input,signal){
    return new Promise((resolve,reject)=>{
      const req=request({host,port,path:'/files',agent:false,method:'POST',signal,
        headers:{'Content-Type':'application/json'}},res=>{
        let text='';
        res.setEncoding('utf8');
        res.on('data',part=>{
          text+=part;
          if(text.length>6*1024*1024)res.destroy(Error('响应过大'));
        });
        res.on('error',reject);
        res.once('end',()=>{
          try{
            if(res.statusCode!==200)throw Error('文件服务拒绝请求');
            resolve(JSON.parse(text));
          }catch(error){reject(error);}
        });
      });
      req.once('error',reject);
      req.setTimeout(8000,()=>req.destroy(Error('文件服务无响应')));
      req.end(JSON.stringify({method,input}));
    });
  }
  const invoke=method=>(input,signal)=>call(method,input,signal);
  const reader={list:invoke('list'),read:invoke('read')};
  return {
    kind:'filesystem',
    filesystems:{
      work:{...reader,write:invoke('write'),rename:invoke('rename'),createDirectory:invoke('createDirectory'),delete:invoke('delete')},
      reference:reader,
    },
    async connect(signal){if(await call('ping',{},signal)!=='filebox')throw Error('服务类型不匹配');},
    async ping(){return {latencyMs:0,version:'filebox 1.0'};},
    async disconnect(){}
  };
};
