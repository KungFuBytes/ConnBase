import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ids = {mysql:'drivers.mysql', binlog:'tools.binlog'};

export function binlogArchive(name) {
  assert.ok(Object.hasOwn(ids,name));
  return fileURLToPath(new URL('../examples/optional/'+name+'.cbp', import.meta.url));
}

/** Keep the real picker preview, permission prompt, archive verification and installation. */
export async function installBinlogPackage(app, page, name) {
  const id = ids[name];
  const before = await page.evaluate(() => window.nexusApi.tools.list());
  assert.ok(!before.some(item => item.id === id));
  await app.evaluate(({dialog},path) => {
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[path]});
  },binlogArchive(name));
  await page.getByRole('button',{name:'导入本地插件',exact:true}).click();
  const preview = page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  if (name === 'mysql') await preview.getByText('签名驱动',{exact:true}).waitFor();
  const confirm = preview.getByRole('button',{name:'确认安装',exact:true});
  assert.ok(await confirm.isDisabled());
  await preview.getByRole('checkbox').check();
  await confirm.click();
  await preview.waitFor({state:'hidden'});
  const installed = await page.evaluate(() => window.nexusApi.tools.list());
  assert.deepEqual(installed.map(item => item.id).sort(), [...before.map(item => item.id), id].sort());
  const item = installed.find(item => item.id === id);
  assert.ok(item.enabled);
  if (name === 'mysql') {
    assert.equal(item.connector.driver,'mysql');
    assert.ok(item.connector.profile.capabilities.includes('mysql.binlog.read'));
    return {connectorId:item.id, connectorSource:'local', type:item.connector.driver};
  }
  assert.equal(item.script,'mysql-binlog');
  assert.match(item.scriptHash,/^[a-f0-9]{64}$/);
}
