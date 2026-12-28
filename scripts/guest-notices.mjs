import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function guestNotices(root,out) {
  const packages = ['quickjs-emscripten-core','@jitl/quickjs-singlefile-cjs-release-sync'];
  const contents=await Promise.all(packages.map(async name => {
    const license=await readFile(join(root,'node_modules',name,'LICENSE'),'utf8');
    return name+'\n'+license;
  }));
  await writeFile(join(out,'QuickJS-LICENSE.txt'),contents.join('\n\n'));
}
