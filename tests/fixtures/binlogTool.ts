import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { LocalToolStore } from '../../src/main/tools/localTools';

/** Use the real CBP and install flow even when testing only a connector's range reader. */
export async function installBinlogTool() {
  const dir = mkdtempSync(join(tmpdir(), 'connbase-test-binlog-'));
  onTestFinished(() => rmSync(dir, {recursive:true, force:true}));
  const tools = new LocalToolStore(dir);
  const path = 'examples/optional/binlog.cbp';
  const preview = await tools.preview(path);
  const [analyzer] = tools.install(preview.token);
  return {tools, analyzer};
}
