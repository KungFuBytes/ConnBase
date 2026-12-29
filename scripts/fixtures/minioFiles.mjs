// Optional real object store for verify-virtual-files-ui. No credentials are written to a plugin or evidence.
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdir,readFile} from 'node:fs/promises';
import {get} from 'node:https';
import {createServer} from 'node:net';
import {join} from 'node:path';

const script=`
import boto3,os,sys,json,hashlib
from botocore.config import Config
e=os.environ
s=boto3.client('s3',endpoint_url=e['QA_ENDPOINT'],region_name='us-east-1',verify=e['QA_CA'],
    aws_access_key_id=e['QA_USER'],aws_secret_access_key=e['QA_SECRET'],
    config=Config(signature_version='s3v4',proxies={},retries={'max_attempts':0},s3={'addressing_style':'path'}))
obj={'Bucket':'private-test','Key':'one/test.bin'}
action=sys.argv[1]
if action=='init':
    s.create_bucket(Bucket=obj['Bucket'])
    print(json.dumps({op:s.generate_presigned_url(op.lower()+'_object',Params=obj,ExpiresIn=300)
        for op in ['HEAD','GET','PUT']}))
elif action=='replace':
    s.put_object(**obj,Body=b'other-client')
elif action=='digest':
    response=s.get_object(**obj)
    result=hashlib.sha256()
    for part in response['Body'].iter_chunks(chunk_size=65536):
        result.update(part)
    print(result.hexdigest())
else:
    raise ValueError()
`;

export async function startObjectStore(work){
  const bin=process.env.CONNBASE_TEST_MINIO,python=process.env.CONNBASE_TEST_BOTO;
  if(!bin||!python)throw Error('Set both CONNBASE_TEST_MINIO and CONNBASE_TEST_BOTO');
  const certs=join(work,'certs'),cert=join(certs,'public.crt');
  await mkdir(certs);
  execFileSync(process.env.CONNBASE_TEST_OPENSSL||'openssl',[
    'req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','private.key','-out','public.crt',
  ],{cwd:certs,stdio:'pipe',timeout:15000,windowsHide:true});
  const ca=await readFile(cert,'utf8');
  const socket=createServer().listen(0,'127.0.0.1');
  await once(socket,'listening');
  const address='127.0.0.1:'+socket.address().port,endpoint='https://'+address;
  await new Promise(done=>socket.close(done));
  const id=randomUUID().replaceAll('-','').slice(0,20),secret=randomUUID();
  const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    !/^(AWS_|MINIO_|NEXUS_|CONNBASE_|NODE_|DEEPSEEK_)/i.test(key)));
  const server=spawn(bin,['server','--quiet','--address',address,'--certs-dir',certs,join(work,'objects')],{
    cwd:work,windowsHide:true,stdio:'ignore',env:{...clean,MINIO_BROWSER:'off',MINIO_UPDATE:'off',
      MINIO_ROOT_USER:id,MINIO_ROOT_PASSWORD:secret,MINIO_SITE_REGION:'us-east-1'}
  });
  const close=async()=>{
    if(!server.pid||server.exitCode!==null||server.signalCode!==null)return;
    const ended=once(server,'exit');
    server.kill();
    await ended;
  };
  function inspect(action){
    try{
      return execFileSync(python,['-c',script,action],{cwd:work,windowsHide:true,timeout:20000,encoding:'utf8',stdio:'pipe',
        env:{...clean,AWS_EC2_METADATA_DISABLED:'true',QA_CA:cert,QA_ENDPOINT:endpoint,QA_USER:id,QA_SECRET:secret}}).trim();
    }catch{throw Error('MinIO verification failed during '+action);}
  }
  try{
    await once(server,'spawn');
    for(let i=0;i<120;i++){
      if(server.exitCode!==null)break;
      const ok=await new Promise(done=>{
        const req=get(endpoint+'/minio/health/ready',{agent:false,ca,signal:AbortSignal.timeout(1500)},res=>{
          res.resume();done(res.statusCode===200);
        });
        req.on('error',()=>done(false));
      });
      if(ok)return {session:JSON.stringify({ca,urls:JSON.parse(inspect('init'))}),inspect,close};
      await new Promise(done=>setTimeout(done,200));
    }
    throw Error('Isolated MinIO did not start');
  }catch(error){await close();throw error;}
}
