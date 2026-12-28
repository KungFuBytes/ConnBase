// Run with "pnpm build:icon" when the square source artwork changes.
const {app, nativeImage} = require('electron');
const {mkdirSync, readFileSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const assert = require('node:assert/strict');

const root = join(__dirname, '..');
const brand = join(root, 'assets', 'brand');
const sizes = [16,20,24,32,40,48,64,96,128,256];
function build() {
  const source = nativeImage.createFromBuffer(readFileSync(join(brand, 'ConnBase.png')));
  const {width,height} = source.getSize();
  assert.ok(width === height && width >= 256, 'Expected a square master, at least 256px');
  const directory = Buffer.alloc(6 + 16 * sizes.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);
  let offset = directory.length;
  const frames = sizes.map((size, index) => {
    const png = source.resize({width:size,height:size,quality:'best'}).toPNG();
    assert.equal(png.readUInt32BE(16),size);
    assert.equal(png.readUInt32BE(20),size);
    const entry = 6 + 16 * index;
    directory[entry] = directory[entry+1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1,entry+4);
    directory.writeUInt16LE(32,entry+6);
    directory.writeUInt32LE(png.length,entry+8);
    directory.writeUInt32LE(offset,entry+12);
    offset += png.length;
    return png;
  });
  writeFileSync(join(brand,'ConnBase.ico'),Buffer.concat([directory,...frames]));
  mkdirSync(join(root,'public'),{recursive:true});
  writeFileSync(join(root,'public','connbase.png'),frames.at(-1));
  console.log('ConnBase.ico:', sizes.join(', '), 'px');
}
try { build(); app.exit(0); } catch (error) { console.error(error); app.exit(1); }
