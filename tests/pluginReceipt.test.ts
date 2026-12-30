import {it,expect} from 'vitest';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {LocalToolStore} from '../src/main/tools/localTools';
import {driverPath} from './fixtures/workbenchContract';

it.each(['ssh','json','binlog'])('checks the installed %s bytes on demand without activating the plugin',async name=>{
  const dir=mkdtempSync(join(tmpdir(),'cb-receipt-'));
  try {
    const store=new LocalToolStore(dir);
    const file=driverPath(name);
    const sha256=createHash('sha256').update(readFileSync(file)).digest('hex');
    const preview=await store.preview(file);
    expect(preview.packageHash).toBe(sha256);
    const [item]=store.install(preview.token);
    store.setEnabled(item.id,false);
    const receipt=store.verifyPackage(item.id,item.version);
    expect(receipt).toMatchObject({sha256,signed:!!item.connector});
    expect(store.list()[0].enabled).toBe(false);
    expect(()=>store.verifyPackage(item.id,'0.0.1')).toThrow(/版本/);
    const path=join(dir,readdirSync(dir).find(f=>f.endsWith('.cbp'))!);
    writeFileSync(path,'tampered fixture');
    expect(()=>store.verifyPackage(item.id,item.version)).toThrow(/校验|签名/);
    expect(readFileSync(path,'utf8')).toBe('tampered fixture');
  } finally {rmSync(dir,{recursive:true,force:true});}
});
