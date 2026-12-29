import { readFileSync } from 'node:fs';
import {driverPath} from './workbenchContract';
import { parseCbpBytes } from '../../src/main/tools/localToolPackage';
import { inspectToolPackage } from '../../src/main/tools/localTools';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import type { LocalTool } from '../../src/shared/types/localTools';

export function signedDriver(driver: string) {
  const content = readFileSync(driverPath(driver));
  return { item:inspectToolPackage(content), source:()=>parseCbpBytes(content).code! };
}

// All connection tests exercise real signed packages. SSH is an independent dependency.
export function mysqlFixtureCapabilities() {
  const names = signedDriver('mysql').item.connector!.profile.capabilities.filter(name=>name.startsWith('sql.'));
  return Object.fromEntries(names.map(name=>[name, ['sql.manual-transaction','sql.stream-rows','sql.verified-append','sql.verified-merge','sql.verified-delete','sql.verified-replace','sql.verified-batch','sql.schema-cycle','sql.bound-query','sql.schema-session','sql.schema-create','sql.catalog-search','sql.routines'].includes(name)
    ? async()=>{ throw Error('Unexpected call to '+name); } : true]));
}

export function attachTestDriver(registry:ConnectionRegistry, driver:'sqlite'|'mysql', tunnel=false) {
  const selected=signedDriver(driver);
  const installed=tunnel ? [selected,signedDriver('ssh')] : [selected];
  registry.plugins.attach({
    list:()=>installed.map(d=>d.item),
    driverSource:(item:LocalTool)=>installed.find(d=>d.item.id===item.id)!.source(),
  });
  return {connectorId:selected.item.id,connectorSource:'local'};

}
