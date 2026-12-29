import { isBuiltin } from 'node:module';
import { compileFunction } from 'node:vm';
import type { DriverModule } from '../../../sdk/driver';

// Only the already verified snapshot may enter here. Like the desktop itself, a signed
// driver has Node privileges. Builtin-only resolution prevents accidental host dependencies,
// it is not a sandbox. Untrusted extensions always use the separate guest runtimes.
function evaluateDriver(source:Buffer){
  const module = { exports: {} as Partial<DriverModule> };
  function builtin(name: string) {
    if (!isBuiltin(name)) throw new Error('驱动未打包所需依赖');
    return process.getBuiltinModule(name);
  }
  const text = new TextDecoder('utf-8', {fatal:true}).decode(source);
  const execute = compileFunction(text, ['require','module','exports','__filename','__dirname'], {filename:'driver.cjs'});
  execute(builtin, module, module.exports, 'driver.cjs', '.');
  return module.exports;
}

export function loadDriver(source:Buffer,independent=false):DriverModule{
  const driver=evaluateDriver(source);
  if (typeof driver.createAdapter !== 'function') throw new Error('缺少连接器入口 createAdapter');
  if (independent ? typeof driver.createFilesystem!=='function' : driver.createFilesystem!==undefined)
    throw Error('文件服务入口与签名清单不一致。');
  return driver as DriverModule;
}

export function loadFilesystem(source:Buffer,standalone:boolean){
  const driver=evaluateDriver(source);
  if(typeof driver.createFilesystem!=='function' ||
      (standalone?driver.createAdapter!==undefined:typeof driver.createAdapter!=='function'))
    throw Error('文件服务入口与签名清单不一致。');
  return driver.createFilesystem;
}
