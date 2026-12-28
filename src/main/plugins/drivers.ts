import { isBuiltin } from 'node:module';
import { compileFunction } from 'node:vm';
import type { DriverModule } from '../../../sdk/driver';

// Only the already verified snapshot may enter here. Like the desktop itself, a signed
// driver has Node privileges. Builtin-only resolution prevents accidental host dependencies,
// it is not a sandbox. Untrusted extensions always use the separate guest runtimes.
export function loadDriver(source: Buffer): DriverModule {
  const module = { exports: {} as Partial<DriverModule> };
  function builtin(name: string) {
    if (!isBuiltin(name)) throw new Error('驱动未打包所需依赖');
    return process.getBuiltinModule(name);
  }
  const text = new TextDecoder('utf-8', {fatal:true}).decode(source);
  const execute = compileFunction(text, ['require','module','exports','__filename','__dirname'], {filename:'driver.cjs'});
  execute(builtin, module, module.exports, 'driver.cjs', '.');
  if (typeof module.exports.createAdapter !== 'function') throw new Error('缺少连接器入口 createAdapter');
  return module.exports as DriverModule;
}
