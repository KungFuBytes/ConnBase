// Disposable in-memory fixture. No local file access. Do not store sensitive content here.
const {createServer}=require('node:http');
const {randomUUID}=require('node:crypto');

function createDemo(){
  const items=new Map();
  const stages=new Map();
  function drop(key){
    clearTimeout(stages.get(key)?.timer);
    stages.delete(key);
  }
  function add(uri,name,data,type='text/plain'){
    const entry={uri,name,kind:data===undefined?'directory':'file',modifiedAt:new Date().toISOString()};
    if(data!==undefined)Object.assign(entry,{size:data.length,contentType:type});
    items.set(uri,{entry,data,etag:randomUUID()});
    return {success:true,entry};
  }
  add('box://work/docs/','docs');
  add('box://work/docs/guide.txt','guide.txt',Buffer.from('删除非空目录必须明确选择递归删除。'));
  add('box://work/notes.txt','notes.txt',Buffer.from('第一版\r\n待办\r\n'));
  add('box://work/mark.png','mark.png',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'),'image/png');
  add('box://reference/guide.txt','guide.txt',Buffer.from('只读参考资料'));
  const fail={success:false};
  function handle({method,input:x}){
    if(method==='ping')return 'filebox';
    const {providerId,uri=x.sourceUri}=x;
    const root='box://'+providerId+'/';
    if(!['work','reference'].includes(providerId)||!uri.startsWith(root))return fail;
    const item=items.get(uri);
    if(method==='list'){
      if(uri!==root&&item?.entry.kind!=='directory')return fail;
      const all=Array.from(items.values(),v=>v.entry).filter(e=>e.uri.startsWith(uri)&&e.uri!==uri&&
        !e.uri.slice(uri.length).replace(/\/$/,'').includes('/'));
      const start=Number(x.cursor??0),end=start+Math.min(2,x.limit);
      return {entries:all.slice(start,end),...(end<all.length?{nextCursor:String(end)}:{})};
    }
    if(method==='download'&&item?.data){
      const {offset,maxBytes}=x;
      if(!Number.isSafeInteger(offset)||offset<0||offset>item.data.length||
        !Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>256*1024||
        ((offset>0||x.etag!==undefined)&&x.etag!==item.etag))return fail;
      return {offset,size:item.data.length,etag:item.etag,dataBase64:item.data.subarray(offset,offset+maxBytes).toString('base64')};
    }
    if(method==='read' && item?.data){
      return {dataBase64:item.data.subarray(0,x.maxBytes).toString('base64'),truncated:item.data.length>x.maxBytes,
        etag:item.etag,contentType:item.entry.contentType};
    }
    if(providerId!=='work'||uri===root)return fail;
    const directory=uri.endsWith('/'),target=method==='rename'?x.targetUri:uri;
    if(!target.startsWith(root)||target===root||directory!==target.endsWith('/'))return fail;
    const path=target.replace(/\/$/,''),parent=path.slice(0,path.lastIndexOf('/')+1);
    if(parent!==root && !items.has(parent))return fail;
    const name=decodeURIComponent(path.slice(parent.length));
    if(!name || /[\\/\x00-\x1f]/.test(name) || name==='.' || name==='..' ||
       items.has(directory?path:path+'/'))return fail;
    if(method==='upload'&&!directory){
      const key=x.transferId;
      if(typeof key!=='string'||!/^[0-9a-f-]{36}$/.test(key)||!x.connectionId)return fail;
      const stage=stages.get(key);
      if(stage&&(stage.uri!==uri||stage.connection!==x.connectionId))return fail;
      if(x.phase==='abort'){
        drop(key);
        return {aborted:true};
      }
      if(x.phase==='begin'){
        const condition=x.create===true&&x.overwrite===false&&!item||
          x.create===false&&x.overwrite===true&&item&&item.etag===x.etag;
        if(!condition||stage||stages.size>=4||!Number.isSafeInteger(x.size)||x.size<0||x.size>64*1024*1024)return fail;
        const timer=setTimeout(()=>drop(key),120000).unref();
        stages.set(key,{uri,connection:x.connectionId,size:x.size,start:item,timer,parts:[],offset:0});
        return {nextOffset:0};
      }
      if(!stage)return fail;
      if(x.phase==='chunk'){
        if(x.offset!==stage.offset||typeof x.dataBase64!=='string')return fail;
        const bytes=Buffer.from(x.dataBase64,'base64');
        if(!bytes.length||bytes.length>256*1024||bytes.toString('base64')!==x.dataBase64||
          stage.offset+bytes.length>stage.size)return fail;
        stage.parts.push(bytes);
        stage.offset+=bytes.length;
        stage.timer.refresh();
        return {nextOffset:stage.offset};
      }
      if(x.phase==='commit'){
        drop(key);
        if(stage.offset!==stage.size||stage.start!==item)return fail;
        return add(uri,name,Buffer.concat(stage.parts,stage.size),'application/octet-stream');
      }
      return fail;
    }
    if(method==='write'&&!directory){
      if((item?!x.overwrite:!x.create)||(x.etag!==undefined&&item?.etag!==x.etag))return fail;
      const data=Buffer.from(x.dataBase64,'base64');
      if(data.length>4*1024*1024)return fail;
      return add(uri,name,data);
    }
    if(method==='createDirectory'&&directory&&!item)return add(uri,name);
    if(!item)return fail;
    const affected=[...items.keys()].filter(p=>p===uri||(directory&&p.startsWith(uri)));
    if(method==='delete'&&(x.recursive||affected.length===1)){
      for(const p of affected)items.delete(p);
      return {success:true};
    }
    if(method==='rename'&&uri!==target&&(!directory||!target.startsWith(uri))&&(!items.has(target)||(x.overwrite&&!directory))){
      for(const p of affected){
        const v=items.get(p);
        items.delete(p);
        add(target+p.slice(uri.length),p===uri?name:v.entry.name,v.data,v.entry.contentType);
      }
      return {success:true,entry:items.get(target).entry};
    }
    return fail;
  }
  return createServer(async(req,res)=>{
    try{
      if(req.url!=='/files'||req.method!=='POST'||req.headers['content-type']!=='application/json'||
         req.headers.origin || !req.headers.host?.startsWith('127.0.0.1:'))throw Error();
      req.setEncoding('utf8');
      let payload='';
      for await(const data of req){
        payload+=data;
        if(payload.length>6*1024*1024)throw Error();
      }
      const result=handle(JSON.parse(payload));
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify(result));
    }catch{res.writeHead(400);res.end();}
  });
}
module.exports={createDemo};
if(require.main===module)createDemo().listen(8426,'127.0.0.1',()=>console.log('已启动临时文件服务 127.0.0.1:8426。退出时清除所有内容。'));
