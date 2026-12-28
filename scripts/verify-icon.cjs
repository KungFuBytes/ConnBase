// node scripts/verify-icon.cjs path/to/ConnBase.exe
const {createRequire} = require('node:module');
const {createHash} = require('node:crypto');
const {dirname,resolve,join} = require('node:path');
const {readFileSync} = require('node:fs');
const assert = require('node:assert/strict');
const builder = createRequire(require.resolve('electron-builder'));
const deps = createRequire(builder.resolve('app-builder-lib'));
const resedit = deps('resedit');
const asar = deps('@electron/asar');
const exe = resolve(process.argv[2]);
const app = join(dirname(exe),'resources','app.asar');
const entries = resedit.NtExecutableResource.from(resedit.NtExecutable.from(readFileSync(exe))).entries;
const group = resedit.Resource.IconGroupEntry.fromEntries(entries).find(item=>item.id===1);
const original = readFileSync('assets/brand/ConnBase.ico');
const sizes = [16,20,24,32,40,48,64,96,128,256];
assert.equal(original.readUInt16LE(4),sizes.length);
assert.equal(group.icons.length,sizes.length);
for (const [index,size] of sizes.entries()) {
  const entry=6+index*16;
  const offset=original.readUInt32LE(entry+12);
  const src=original.subarray(offset,offset+original.readUInt32LE(entry+8));
  assert.equal(src.readUInt32BE(16),size);
  assert.equal(src.readUInt32BE(20),size);
  const match=group.icons.find(icon=>(icon.width||256)===size && (icon.height||256)===size);
  assert.ok(match,'missing '+size+'px');
  const icon=entries.find(e=>e.type===3 && e.id===match.iconID && e.lang===group.lang);
  assert.ok(Buffer.from(icon.bin).equals(src),'icon mismatch '+size+'px');
}
const integrity=entries.find(e=>e.type==='INTEGRITY'&&e.id==='ELECTRONASAR');
const expected=JSON.parse(Buffer.from(integrity.bin).toString('utf8'))[0].value;
assert.equal(createHash('sha256').update(asar.getRawHeader(app).headerString).digest('hex'),expected);
assert.ok(asar.extractFile(app,'dist/connbase.png').equals(readFileSync('public/connbase.png')));
console.log('PASS embedded Windows icon ('+sizes.join(', ')+'px), app.asar integrity and window icon');
