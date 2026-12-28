import { readFileSync } from 'node:fs';
import { parseCbpBytes } from '../../src/main/tools/localToolPackage';
import { inspectToolPackage } from '../../src/main/tools/localTools';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import type { LocalTool } from '../../src/shared/types/localTools';

export function signedDriver(driver: string) {
  const content = readFileSync('examples/optional/'+driver+'.cbp');
  return { item:inspectToolPackage(content), source:()=>parseCbpBytes(content).code! };
}

// All connection tests exercise real signed packages. SSH is an independent dependency.
export function attachTestDriver(registry:ConnectionRegistry, driver:'sqlite'|'mysql', tunnel=false) {
  const selected=signedDriver(driver);
  const installed=tunnel ? [selected,signedDriver('ssh')] : [selected];
  registry.plugins.attach({
    list:()=>installed.map(d=>d.item),
    driverSource:(item:LocalTool)=>installed.find(d=>d.item.id===item.id)!.source(),
  });
  return {connectorId:selected.item.id,connectorSource:'local'};

}
