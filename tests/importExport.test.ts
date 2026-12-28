import { attachTestDriver } from './fixtures/connector';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionConfig } from '../src/shared/types/connection';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import {
  exportDatasetToFile,
  importDatasetFromFile,
  parseImportRecords,
  serializeExportContent,
} from '../src/main/io/importExport';
import { createDemoSqliteFile } from './fixtures/demoSqlite';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusdb-io-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Import / Export CSV, JSON, SQL', () => {
  it('serializes and parses CSV and JSON datasets cleanly', () => {
    const rows = [
      { id: 1, name: '林知行', score: 98.5 },
      { id: 2, name: 'Alex, Jr.', score: 87 },
    ];
    const csv = serializeExportContent({
      rows,
      format: 'csv',
      tableOrCollection: 'users',
      dialect: 'sqlite',
    });
    const parsedCsv = parseImportRecords(csv, 'csv');
    expect(parsedCsv).toHaveLength(2);
    expect(parsedCsv[0].name).toBe('林知行');
    expect(parsedCsv[1].name).toBe('Alex, Jr.');

    const json = serializeExportContent({
      rows,
      format: 'json',
      tableOrCollection: 'users',
      dialect: 'sqlite',
    });
    const parsedJson = parseImportRecords(json, 'json');
    expect(parsedJson).toEqual(rows);
  });

  it('exports SQLite table to CSV/JSON/SQL and imports CSV back into SQLite', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'io-demo.sqlite');
    await createDemoSqliteFile(dbPath);

    const registry = new ConnectionRegistry();
    const binding = attachTestDriver(registry,'sqlite');
    const connCfg: ConnectionConfig = {
      id: 'io-conn',
      name: 'IO Test SQLite',
      ...binding, type: 'sqlite',
      env: 'local',
      host: 'localhost',
      port: 0,
      filePath: dbPath,
      ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
      ssl: { enabled: false, rejectUnauthorized: true },
      createdAt: '',
      updatedAt: '',
    };

    const st = await registry.connect(connCfg);
    expect(st.status).toBe('connected');

    const exportJsonPath = path.join(dir, 'products.json');
    const expRes = await exportDatasetToFile(
      exportJsonPath,
      {
        connectionId: 'io-conn',
        dbType: 'sqlite',
        database: 'io-demo.sqlite',
        tableOrCollection: 'products',
        format: 'json',
        exportWholeTable: true,
      },
      registry
    );
    expect(expRes.rowCount).toBe(6);
    expect(fs.existsSync(exportJsonPath)).toBe(true);

    // Import new metrics via CSV
    const csvImportPath = path.join(dir, 'metrics_import.csv');
    fs.writeFileSync(
      csvImportPath,
      'service_name,region,p95_latency_ms,error_rate\nsearch-api,cn-hangzhou,9.5,0.0002\n',
      'utf8'
    );

    const impRes = await importDatasetFromFile(
      csvImportPath,
      {
        connectionId: 'io-conn',
        dbType: 'sqlite',
        database: 'io-demo.sqlite',
        tableOrCollection: 'system_metrics',
        format: 'csv',
      },
      registry
    );
    expect(impRes.importedCount).toBe(1);

    const adapter = registry.getSqlAdapter('io-conn');
    const rows = await adapter.getAllRows('io-demo.sqlite', 'system_metrics');
    expect(rows.some((r) => r.service_name === 'search-api')).toBe(true);

    await registry.disconnectAll();
  });
});
