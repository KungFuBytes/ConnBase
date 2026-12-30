import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect } from 'vitest';
import { handleImportRequest } from '../../plugins/workbenches/data/src/main/io/importDataset';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';

export async function checkBusinessImport(registry: ConnectionRegistry, connectionId: string, database: string) {
  const db = registry.getSqlAdapter(connectionId);
  const dbType = registry.getSession(connectionId).config.type;
  if (dbType === 'sqlite') database = (await db.getSchemaTree()).databases[0].name;
  const table = 'price_probe';
  const query = async (sql: string) => {
    const reply = await db.executeQuery(sql, database);
    expect(reply.hasError, reply.results[0]?.error).toBe(false);
    return reply.results[0].rows;
  };
  const root = await mkdtemp(join(tmpdir(), 'cb-price-'));
  const file = join(root, '调价.csv');
  const pick = async () => file;
  const target = { connectionId, dbType, database, tableOrCollection: table, format: 'csv' as const,
    ...(dbType === 'postgresql' ? { schema: 'public' } : {}) };
  const match = { kind: 'unique', index: 'idx_sku' } as const;
  const preview = async () => {
    const result = await handleImportRequest({ ...target, action: 'preview', mode: 'update' }, registry, pick);
    expect(result.preview?.uniqueKeyError).toBeUndefined();
    return result.preview!;
  };
  const compare = async () => {
    const { token, mapping } = await preview();
    return (await handleImportRequest({ ...target, action: 'compare', token, match, mapping }, registry, pick)).review!;
  };
  try {
    await query('CREATE TABLE price_probe (id INT PRIMARY KEY,tenant VARCHAR(20) NOT NULL, sku VARCHAR(90) NOT NULL,' +
      ' price INT NOT NULL,note VARCHAR(32))');
    await query('CREATE UNIQUE INDEX idx_sku ON price_probe (tenant,sku)');
    await query('CREATE UNIQUE INDEX idx_note ON price_probe (note)');
    await query('CREATE INDEX idx_price ON price_probe (price)');
    await query(dbType === 'mysql' ? 'CREATE UNIQUE INDEX idx_other ON price_probe(sku(5),price)' :
      'CREATE UNIQUE INDEX idx_other ON price_probe(sku) WHERE price < 0');
    await query("INSERT INTO price_probe VALUES (1,'A','00''1',10,'first'),(2,'B','00''1',20,'second')");
    const csv = "tenant,sku,price,note\r\nA,00'1,50,extra\r\nB,00'1,30,skip\r\nA,009,40,\r\nA,010,21,\r\nA,010,22,\r\nA,,80,";
    await writeFile(file, csv);
    const { token, mapping, uniqueKeys } = await preview();
    expect(uniqueKeys).toEqual([{ index: 'idx_note', fields: ['note'] }, { index: 'idx_sku', fields: ['tenant','sku'] }]);
    const req = { ...target, action: 'compare' as const, token, match, mapping };
    uniqueKeys![0].index = 'idx_price';
    await expect(handleImportRequest({ ...req, match: { kind: 'unique', index: 'idx_price' } }, registry, pick))
      .rejects.toThrow(/匹配键/);
    await expect(handleImportRequest({ ...req, mapping: mapping.map((m,i) => i ? m : { ...m, target: null }) }, registry, pick))
      .rejects.toThrow(/完整业务键/);
    await expect(handleImportRequest({ ...req, mapping: mapping.map((m,i) => i === 1 ? { ...m, conversion: 'integer' } : m) },
      registry, pick)).rejects.toThrow(/编号/);
    const review = (await handleImportRequest(req, registry, pick)).review!;
    expect(review.rows.map(r => r.status)).toEqual(['changed','changed','unmatched','duplicate','duplicate','missing']);
    expect(review.rows[0].matchValues).toEqual({tenant:'A',sku:"00'1"});
    const selection = review.rows.slice(0, 2).map(row => ({ position: row.position, fields: ['price'] }));
    const update = { ...target, action: 'update' as const, token: review.token, selection };
    await expect(handleImportRequest({ ...update, selection: [{ ...selection[0], fields: ['sku'] }] }, registry, pick))
      .rejects.toThrow(/未审核/);
    await query("UPDATE price_probe SET id=3 WHERE id=1");
    const conflict = await handleImportRequest(update, registry, pick);
    expect(conflict.review?.rows[0].status).toEqual('conflict');
    expect(await query('SELECT price FROM price_probe ORDER BY id')).toEqual([{price:20},{price:10}]);
    await expect(handleImportRequest(update, registry, pick)).rejects.toThrow(/失效/);
    const race = { ...update, token: (await compare()).token };
    await expect(handleImportRequest(race, registry, pick, { check: () => {}, approve: async () => {
      await query("UPDATE price_probe SET sku='rebound' WHERE id=2");
    } })).rejects.toThrow(/重新核对/);
    expect(await query('SELECT price FROM price_probe ORDER BY id')).toEqual([{price:20},{price:10}]);
    await query("UPDATE price_probe SET sku='00''1' WHERE id=2");
    const fresh = await compare();
    fresh.rows[0].cells[0].proposed = 999;
    const request = { ...update, token: fresh.token };
    expect((await handleImportRequest(request, registry, pick)).importedCount).toBe(2);
    await expect(handleImportRequest(request, registry, pick)).rejects.toThrow(/失效/);
    expect(await query('SELECT id,price,note FROM price_probe ORDER BY id')).toEqual([
      {id:2,price:30,note:'second'},{id:3,price:50,note:'first'},
    ]);
    // A later batch can drift during confirmation. All earlier updates must roll back.
    const items = Array.from({length:130},(_,i)=>i+100);
    await query('INSERT INTO price_probe (id,tenant,sku,price) VALUES '+
      items.map(n=>"("+n+",'C','K"+n+"',10)").join(','));
    const bulk = 'tenant,sku,price\r\n'+items.map(n=>'C,K'+n+',12').join('\r\n');
    await writeFile(file,bulk);
    const many = await compare();
    expect(many.rows.filter(row=>row.status==='changed')).toHaveLength(130);
    const all = many.rows.map(row=>({position:row.position,fields:['price']}));
    const batch = {...update, token:many.token, selection:all};
    await expect(handleImportRequest(batch,registry,pick,{check:()=>{},approve:async()=>{
      await writeFile(file,bulk+'\r\n');
    }})).rejects.toThrow(/文件/);
    await writeFile(file,bulk);
    await expect(handleImportRequest(batch,registry,pick,{check:()=>{},approve:async()=>{
      await query('UPDATE price_probe SET price=99 WHERE id=229');
    }})).rejects.toThrow(/重新核对/);
    expect(await query('SELECT id,price FROM price_probe WHERE id>=100 AND price<>10')).toEqual([{id:229,price:99}]);
    const stale = await preview();
    await query('DROP INDEX idx_sku' + (dbType === 'mysql' ? ' ON price_probe' : ''));
    await expect(handleImportRequest({ ...req, token: stale.token }, registry, pick)).rejects.toThrow(/变化/);
  } finally {
    try { await query('DROP TABLE IF EXISTS price_probe'); }
    finally { await rm(root, {recursive:true,force:true}); }
  }
}
