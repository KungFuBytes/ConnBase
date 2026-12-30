import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { expect, vi } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { LargeComparisons } from '../../plugins/workbenches/data/src/main/io/comparisonReports';
import { IoJobs } from '../../src/main/io/jobs';
import type { ComparisonMapping, LargeComparisonRequest } from '../../src/shared/types/rowComparison';
import { conversionFor } from '../../src/shared/utils/comparisonConversion';
import { ComparisonError } from '../../src/shared/utils/comparisonRows';

export async function checkMappedComparison(registry: ConnectionRegistry, connectionId: string, database: string,
    restricted?: string, section: 'all' | 'complete' | 'partial' | 'conversion' | 'temporal' | 'keys' = 'all') {
  const { config, tunnel } = registry.getSession(connectionId);
  if (config.env !== 'local' || config.readOnly || !config.connectorId || tunnel ||
      (config.type !== 'sqlite' && (!['mysql','postgresql'].includes(config.type) ||
        config.host !== '127.0.0.1' || config.database !== database))) throw Error('Expected an isolated database.');
  const db = registry.getSqlAdapter(connectionId);
  const query = async (sql: string) => {
    const result = await db.executeQuery(sql, database);
    expect(result.hasError, result.results[0]?.error).toBe(false);
    return result.results[0].rows;
  };
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, send() {} }) as unknown as WebContents;
  const jobs = new IoJobs();
  const service = new LargeComparisons(registry, async () => undefined);
  const run = (req: LargeComparisonRequest) =>
    jobs.run(owner, req.requestId, job => service.run(owner, req, job, () => {}));
  const prefix = 'cb_map_' + randomUUID().replaceAll('-', '');
  const left = { connectionId, database, table: prefix + '_a', ...(config.type === 'postgresql' && { schema: 'public' }) };
  const right = { ...left, table: prefix + '_b' };
  const a = left.table, b = right.table;
  const drop = async () => {
    await query('DROP TABLE IF EXISTS ' + b);
    await query('DROP TABLE IF EXISTS ' + a);
  };
  const map = async (key: 'primary' | 'unique', pairs: string[][]) => {
    const info = await run({ action: 'mapping', requestId: randomUUID(), left, right });
    if (info.kind !== 'mapping') throw Error('Missing mapping columns');
    expect(info.stamp).toBeTruthy();
    const included = (column: typeof info.left[number]) => key === 'primary' || !column.primaryKey;
    expect(info.left.filter(included).map(c => c.name)).toEqual(pairs.map(([name]) => name));
    expect(info.right.filter(included).map(c => c.name).sort()).toEqual(pairs.map(([,name]) => name).sort());
    return { kind: 'pairs' as const, key, stamp: info.stamp, pairs: pairs.map(([left,right]) => ({ left,right })) };
  };
  const page = async (token: string) => {
    const view = await run({ action: 'page', requestId: randomUUID(), token, page: 1, filter: 'differences', query: '' });
    if (view.kind !== 'page') throw Error('Missing mapped rows');
    return view;
  };
  const preview = (token: string, selected: string[], fields: string[]) =>
    run({ action: 'syncPreview', requestId: randomUUID(), token, selected, fields });
  const apply = (token: string, approval: string) => (confirmTable = b) =>
    run({ action: 'syncApply', requestId: randomUUID(), token, approval, confirmTable });
  const target = () => query('SELECT * FROM ' + b + ' ORDER BY 1');
  const rejected = async (submit: ReturnType<typeof apply>, name = b) => {
    const before = await target();
    await expect(submit(name)).rejects.toThrow(ComparisonError);
    expect(await target()).toEqual(before);
  };

  const text = config.type === 'sqlite' ? 'TEXT' : 'VARCHAR(40)';
  async function convertedKeys() {
    const readMapping=async(key:'primary'|'unique')=>{
      const info=await run({action:'mapping',requestId:randomUUID(),left,right});
      if(info.kind!=='mapping')throw Error('Missing key declarations');
      const fields=(side:typeof info.left)=>side.filter(c=>key==='primary'||!c.primaryKey);
      const other=fields(info.right);
      const pairs=fields(info.left).map((source,i)=>{
        const dest=other[i];
        const conversion=conversionFor(info.engine,source,dest);
        return {left:source.name,right:dest.name,...(conversion && {conversion})};
      });
      return {kind:'pairs' as const,key,pairs,stamp:info.stamp};
    };
    await query('CREATE TABLE '+a+' (region INT NOT NULL,sku INT NOT NULL,cost INT,PRIMARY KEY(region,sku))');
    await query('CREATE TABLE '+b+' (tenant INT NOT NULL,code '+text+' NOT NULL,price INT,PRIMARY KEY(tenant,code))');
    await query('INSERT INTO '+a+' VALUES(1,7,23),(1,8,42),(2,7,6)');
    await query("INSERT INTO "+b+" VALUES(1,'7',19),(1,'9',20),(2,'7',6)");
    const compare=async()=>{
      const mapping=await readMapping('primary');
      expect(mapping.pairs[1].conversion?.kind).toBe('integerToText');
      const result=await run({action:'compare',requestId:randomUUID(),left,right,mapping,match:{kind:'primary'},ignored:[]});
      if(result.kind!=='report')throw Error('Expected key conversion report');
      return result;
    };
    const report=await compare();
    expect(report.counts).toEqual({left:1,right:1,changed:1,same:1});
    const data=await page(report.token);
    const update=data.rows.findIndex(r=>r.status==='changed');
    const insert=data.rows.findIndex(r=>r.status==='left');
    expect(data.rows[update]).toMatchObject({key:{region:1,sku:7},left:{sku:7},right:{sku:'7'},different:['cost']});
    const plan=await preview(report.token,[data.rowIds[insert]!,data.rowIds[update]!],['cost']);
    if(plan.kind!=='syncPreview')throw Error('Missing converted key preview');
    expect(plan.rows[0]).toMatchObject({action:'insert',converted:{sku:'8'}});
    expect(plan.rows[1]).toEqual({action:'update',id:data.rowIds[update],fields:['cost']});
    expect(await apply(report.token,plan.approval)()).toMatchObject({kind:'synced',insert:1,update:1});
    expect(await query('SELECT * FROM '+b+' ORDER BY tenant,code')).toEqual([
      {tenant:1,code:'7',price:23},{tenant:1,code:'8',price:42},{tenant:1,code:'9',price:20},{tenant:2,code:'7',price:6},
    ]);
    const planDelete=async()=>{
      const next=await compare();
      expect(next.counts).toEqual({same:3,right:1,left:0,changed:0});
      const extra=await page(next.token);
      expect(next.deletion?.disabled).toBeUndefined();
      expect(extra.deleteIds?.[0]).toBeTruthy();
      const removal=await run({action:'deletePreview',requestId:randomUUID(),token:next.token,selected:[extra.deleteIds![0]!]});
      if(removal.kind!=='deletePreview')throw Error('Missing delete review');
      return ()=>run({action:'deleteApply',requestId:randomUUID(),token:next.token,approval:removal.approval,
        confirmRows:1,confirmTable:b});
    };
    const stale=await planDelete();
    await query('INSERT INTO '+a+' VALUES (1,9,70)');
    await expect(stale()).rejects.toThrow(/左方已存在/);
    expect(await query("SELECT price FROM "+b+" WHERE code='9'")).toEqual([{price:20}]);
    await query('DELETE FROM '+a+' WHERE region=1 AND sku=9');
    expect(await (await planDelete())()).toEqual({kind:'deleted',deleted:1});
    expect((await compare()).counts).toEqual({same:3,right:0,left:0,changed:0});
    await query("INSERT INTO "+b+" VALUES (1,'007',77)");
    await expect(compare()).rejects.toThrow(/前导零/);
    await drop();

    // Independent internal IDs and a compound unique index. Updates must
    // locate by the existing right primary key, never the converted SKU.
    await query('CREATE TABLE '+a+' (id INT PRIMARY KEY,region INT NOT NULL,sku '+text+' NOT NULL,cost INT)');
    await query('CREATE TABLE '+b+' (target_id INT PRIMARY KEY,tenant INT NOT NULL,code INT NOT NULL,price INT)');
    await query('CREATE UNIQUE INDEX '+a+'_u ON '+a+' (region,sku)');
    await query('CREATE UNIQUE INDEX '+b+'_u ON '+b+' (code,tenant)');
    await query("INSERT INTO "+a+" VALUES (11,1,'7',23),(12,1,'8',15),(13,2,'7',6)");
    await query("INSERT INTO "+b+" VALUES (501,1,7,20),(502,1,9,7),(503,2,7,6)");
    const compareUnique=async()=>{
      const business=await readMapping('unique');
      const listed=await run({action:'keys',requestId:randomUUID(),left,right,mapping:business});
      if(listed.kind!=='keys')throw Error('Missing unique keys');
      expect(listed.options).toEqual([{fields:['region','sku'],leftIndex:a+'_u',rightIndex:b+'_u'}]);
      return run({action:'compare',requestId:randomUUID(),left,right,mapping:business,
        match:{kind:'unique',...listed.options[0],stamp:listed.stamp},ignored:[]});
    };
    const unique=await compareUnique();
    if(unique.kind!=='report')throw Error('Missing unique comparison');
    expect(unique.counts).toEqual({left:1,right:1,same:1,changed:1});
    const result=await page(unique.token);
    expect(JSON.stringify(result.rows)).not.toContain('target_id');
    const changed=result.rows.findIndex(r=>r.status==='changed');
    expect(result.rows[changed]).toMatchObject({key:{region:1,sku:'7'},left:{sku:'7'},right:{sku:7}});
    const updateOnly=await preview(unique.token,[result.rowIds[changed]!],['cost']);
    if(updateOnly.kind!=='syncPreview')throw Error('Missing update');
    await apply(unique.token,updateOnly.approval)();
    expect(await query('SELECT target_id,price FROM '+b+' ORDER BY target_id')).toEqual([
      {target_id:501,price:23},{target_id:502,price:7},{target_id:503,price:6},
    ]);
    await query("UPDATE "+a+" SET sku='0007' WHERE id=11");
    await expect(compareUnique()).rejects.toThrow(/前导零/);
    if (config.type==='sqlite') {
      await drop();
      await query('CREATE TABLE '+a+' (region TEXT NOT NULL,sku INTEGER NOT NULL,cost INT,PRIMARY KEY(region,sku))');
      await query('CREATE TABLE '+b+' (tenant TEXT COLLATE NOCASE NOT NULL,code TEXT NOT NULL,price INT,PRIMARY KEY(tenant,code))');
      await query("INSERT INTO "+a+" VALUES ('Shop',7,14)");
      await query("INSERT INTO "+b+" VALUES ('shop','7',12)");
      await expect(compare()).rejects.toThrow(/排序规则/);
      expect(await target()).toEqual([{tenant:'shop',code:'7',price:12}]);
    }
  }
  async function convertedMappings() {
    const sqlite = config.type === 'sqlite';
    const integer = config.type === 'postgresql' ? 'SMALLINT' : 'INT';
    const wide = sqlite ? 'INTEGER' : 'BIGINT';
    const decimal = config.type === 'postgresql' ? 'NUMERIC' : 'DECIMAL';
    const title = config.type === 'mysql' ? 'TEXT CHARACTER SET ascii' : 'TEXT';
    const large = sqlite ? '4567' : '9007199254740993';
    const price = (value: string) => sqlite ? '' : ',' + value;
    await query('CREATE TABLE ' + a + ' (source_id INT PRIMARY KEY, quantity ' + integer +
      ', caption VARCHAR(8), code_text VARCHAR(22), rank_num INT, tag VARCHAR(8)' +
      price('amount ' + decimal + '(8,2)') + ')');
    await query('CREATE TABLE ' + b + ' (target_id INT PRIMARY KEY, stock ' + wide +
      ', title ' + title + ', code_number ' + wide + ', rank_text VARCHAR(16), marker VARCHAR(8)' +
      price('total_price ' + decimal + '(11,4)') + ')');
    await query("INSERT INTO " + a + " VALUES (1,-32768,'账单🧾','" + large + "',-7,'keep'" + price('-12345.60') +
      "),(2,32767,NULL,NULL,0,'new'" + price('999999.99') + "),(3,12,'','23',10,'same'" + price('1.20') + ')');
    await query("INSERT INTO " + b + " VALUES (1,7,'old',2,'-7','keep'" + price('0') +
      "),(3,12,'',23,'10','same'" + price('1.2000') + ')');
    const fields = ['quantity','caption','code_text','rank_num','tag',...(sqlite ? [] : ['amount'])];
    const sourceNames = ['source_id',...fields];
    const targetNames = ['target_id','stock','title','code_number','rank_text','marker',
      ...(sqlite ? [] : ['total_price'])];
    const compare = async (reverse = false) => {
      // Use the signed connector's actual catalog, including PostgreSQL's
      // "character varying" and the SQLite column declarations.
      const endpoints = reverse ? { left:right, right:left } : {left,right};
      const info = await run({ action:'mapping', requestId:randomUUID(), ...endpoints });
      if (info.kind !== 'mapping') throw Error('Missing conversion columns');
      expect(info.engine).toBe(config.type);
      expect(info.left.map(c => c.name)).toEqual(reverse ? targetNames : sourceNames);
      expect(info.right.map(c => c.name)).toEqual(reverse ? sourceNames : targetNames);
      const expectedKinds = [undefined,'integer','text',reverse ? 'integerToText' : 'textToInteger',
        reverse ? 'textToInteger' : 'integerToText',undefined,...(sqlite ? [] : ['decimal'])];
      const pairs = info.left.map((column,i) => {
        const target = info.right[i];
        const conversion = conversionFor(info.engine,column,target);
        expect(conversion?.kind, column.name).toBe(expectedKinds[i]);
        return {left:column.name,right:target.name,...(conversion && {conversion})};
      });
      const mapping = {kind:'pairs' as const,key:'primary' as const,stamp:info.stamp,pairs};
      const report = await run({action:'compare',requestId:randomUUID(),...endpoints,mapping,
        match:{kind:'primary'},ignored:[]});
      if (report.kind !== 'report') throw Error('Missing converted comparison');
      expect(report.sync.disabled).toBeFalsy();
      expect(report.mapping).toEqual(mapping);
      return report;
    };
    const changed = ['quantity','caption','code_text',...(sqlite ? [] : ['amount'])];
    const plan = async () => {
      const {token,counts} = await compare();
      expect(counts).toEqual({left:1,right:0,changed:1,same:1});
      const view = await page(token);
      expect(view.rows).toMatchObject([
        {key:{source_id:2},status:'left'},
        {key:{source_id:1},status:'changed',different:changed},
      ]);
      expect(view.rowIds.every(id=>!!id)).toBe(true);
      const ids = view.rowIds.map(id => id!);
      const review = await preview(token,ids,fields);
      if (review.kind !== 'syncPreview') throw Error('Missing converted preview');
      expect(review.rows).toStrictEqual([
        {id:ids[0],action:'insert',fields:['source_id',...fields],ignoredValues:{},
          converted:{quantity:32767,caption:null,code_text:null,rank_num:'0',
            ...(!sqlite && {amount:'999999.9900'})}},
        {id:ids[1],action:'update',fields:changed,
          converted:{quantity:-32768,caption:'账单🧾',code_text:sqlite ? 4567 : large,
            ...(!sqlite && {amount:'-12345.6000'})}},
      ]);
      return {submit:apply(token,review.approval),expiresAt:review.expiresAt};
    };

    if (config.type === 'mysql') {
      const asciiRows = await target();
      await expect(compare()).rejects.toThrow(/字符集/);
      expect(await target()).toEqual(asciiRows);
      await query('ALTER TABLE ' + b + ' MODIFY COLUMN title TEXT CHARACTER SET utf8mb4');
    }
    // Neither stale side can authorize even the other row's INSERT.
    const original = await target();
    const expired = await plan();
    expect(expired.expiresAt).toBeGreaterThan(Date.now());
    const clock = vi.spyOn(Date,'now').mockReturnValue(expired.expiresAt);
    try {
      await expect(expired.submit()).rejects.toThrow(/确认已失效/);
    } finally { clock.mockRestore(); }
    expect(await target()).toEqual(original);
    const staleSource = await plan();
    await query("UPDATE " + a + " SET code_text='001' WHERE source_id=1");
    await rejected(staleSource.submit);
    await expect(compare()).rejects.toThrow(/前导零/);
    const overflow = sqlite ? '9007199254740992' : '9223372036854775808';
    await query("UPDATE " + a + " SET code_text='" + overflow + "' WHERE source_id=1");
    await expect(compare()).rejects.toThrow(/转换/);
    expect(await target()).toEqual(original);
    await query("UPDATE " + a + " SET code_text='" + large + "' WHERE source_id=1");
    const staleTarget = await plan();
    await query('UPDATE ' + b + ' SET stock=8 WHERE target_id=1');
    await rejected(staleTarget.submit);

    const source = () => query('SELECT * FROM ' + a + ' ORDER BY source_id');
    const before = await source();
    const accepted = await plan();
    expect(await accepted.submit()).toEqual({kind:'synced',insert:1,update:1});
    await rejected(accepted.submit);
    expect(await source()).toEqual(before);
    // int8 comes back as decimal text on PostgreSQL and can be a number
    // elsewhere. Compare decimal spellings without rounding through Number.
    const rows = (await target()).map(r => ({...r,stock:String(r.stock),
      code_number:r.code_number === null ? null : String(r.code_number)}));
    expect(rows).toEqual([
      {target_id:1,stock:'-32768',title:'账单🧾',code_number:large,rank_text:'-7',marker:'keep',
        ...(!sqlite && {total_price:'-12345.6000'})},
      {target_id:2,stock:'32767',title:null,code_number:null,rank_text:'0',marker:'new',
        ...(!sqlite && {total_price:'999999.9900'})},
      {target_id:3,stock:'12',title:'',code_number:'23',rank_text:'10',marker:'same',
        ...(!sqlite && {total_price:'1.2000'})},
    ]);
    for (const reverse of [false,true]) {
      const fresh = await compare(reverse);
      expect(fresh.counts).toEqual({left:0,right:0,changed:0,same:3});
      await run({action:'release',requestId:randomUUID(),token:fresh.token});
    }
    // In the other direction, the engine must not truncate text or round
    // decimal places to fit the original declaration, even on a non-strict server.
    await query("UPDATE " + b + " SET title='12345678🧾' WHERE target_id=1");
    await expect(compare(true)).rejects.toThrow(/转换.*长度/);
    if (!sqlite) {
      await query("UPDATE " + b + " SET title='账单🧾', total_price=12.3401 WHERE target_id=1");
      await expect(compare(true)).rejects.toThrow(/转换.*舍入/);
    }
    expect(await source()).toEqual(before);
  }

  async function temporalMappings() {
    if (config.type !== 'mysql' && config.type !== 'postgresql') throw Error('Expected a network database');
    const pg = config.type === 'postgresql';
    const dateTime = (p: number) => pg ? 'timestamp(' + p + ') without time zone' : 'datetime(' + p + ')';
    const time = (p: number) => 'time(' + p + ')' + (pg ? ' without time zone' : '');
    const fields = ['started_at', 'ended_at', 'start_time', 'end_time', 'exact_at'];
    const from = [dateTime(3), dateTime(6), time(3), time(6), dateTime(5)];
    const to = [dateTime(6), dateTime(3), time(6), time(3), dateTime(6)];
    const create = (table: string, types: string[]) => query('CREATE TABLE ' + table +
      ' (id INT PRIMARY KEY, ' + fields.map((name, i) => name + ' ' + types[i]).join(', ') + ')');
    await create(a, from);
    await create(b, to);
    const duration = pg ? '23:45:56.123' : '-123:45:56.123';
    await query("INSERT INTO " + a + " VALUES (1,'2024-02-29 00:00:00.120','2025-12-31 23:59:59.123000'," +
      "'07:08:09.003','04:05:06.200000','2025-01-02 03:04:05.98765')," +
      "(2,'2025-01-01 00:00:00.000',NULL,'" + duration + "','00:00:00.000000',NULL)");
    // Three target values differ by only a microsecond. JS Date would lose these differences.
    await query("INSERT INTO " + b + " VALUES (1,'2024-02-29 00:00:00.120001','2025-12-31 23:59:59.555'," +
      "'07:08:09.003001','04:05:06.111','2025-01-02 03:04:05.987651')");
    const read = (table: string) => query('SELECT id, ' + fields.map(name => pg ? name + '::text AS ' + name : name)
      .join(', ') + ' FROM ' + table + ' ORDER BY id');
    const original = await read(b);
    const match = { kind: 'primary' as const };
    await expect(run({ action: 'fields', requestId: randomUUID(), left, right, match, mapping: { kind: 'names' } }))
      .rejects.toThrow(/除主键外没有名称和类型相同的列/);
    const compare = async () => {
      const info = await run({ action: 'mapping', requestId: randomUUID(), left, right });
      if (info.kind !== 'mapping') throw Error('Missing temporal mapping');
      expect(info.left.slice(1).map(c => c.type.toLowerCase())).toEqual(from);
      expect(info.right.slice(1).map(c => c.type.toLowerCase())).toEqual(to);
      expect(conversionFor(info.engine, info.left[1], info.right[3])).toBeUndefined();
      const pairs = info.left.map((column, i) => {
        const dest = info.right[i];
        if (!i) return { left: column.name, right: dest.name };
        const conversion = conversionFor(info.engine, column, dest);
        expect(conversion).toEqual({ engine: config.type, kind: 'temporal', from: column.type, to: dest.type });
        return { left: column.name, right: dest.name, conversion };
      });
      const mapping = { kind: 'pairs' as const, key: 'primary' as const, stamp: info.stamp, pairs };
      const report = await run({ action: 'compare', requestId: randomUUID(), left, right, match, mapping, ignored: [] });
      if (report.kind !== 'report') throw Error('Missing temporal comparison');
      expect(report.sync.disabled).toBeFalsy();
      return report;
    };
    await query("UPDATE " + a + " SET ended_at='2025-12-31 23:59:59.123001' WHERE id=1");
    await expect(compare()).rejects.toThrow(/ended_at.*舍入/);
    await query("UPDATE " + a + " SET ended_at='2025-12-31 23:59:59.123000', end_time='04:05:06.200999' WHERE id=1");
    await expect(compare()).rejects.toThrow(/end_time.*舍入/);
    await query("UPDATE " + a + " SET end_time='04:05:06.200000' WHERE id=1");
    const source = await read(a);
    const { token, counts } = await compare();
    expect(counts).toEqual({ left: 1, changed: 1, right: 0, same: 0 });
    const view = await page(token);
    expect(view.rows).toMatchObject([
      { key: { id: 2 }, status: 'left' },
      { key: { id: 1 }, status: 'changed', different: fields },
    ]);
    const ids = view.rowIds.map(id => id!);
    const plan = await preview(token, ids, fields);
    if (plan.kind !== 'syncPreview') throw Error('Missing temporal preview');
    // PostgreSQL omits trailing zeros, MySQL includes the full declared scale.
    const updated = {
      started_at: '2024-02-29 00:00:00.' + (pg ? '12' : '120000'), ended_at: '2025-12-31 23:59:59.123',
      start_time: pg ? '07:08:09.003' : '07:08:09.003000', end_time: pg ? '04:05:06.2' : '04:05:06.200',
      exact_at: '2025-01-02 03:04:05.' + (pg ? '98765' : '987650'),
    };
    const inserted = {
      started_at: '2025-01-01 00:00:00' + (pg ? '' : '.000000'), ended_at: null,
      start_time: duration + (pg ? '' : '000'), end_time: pg ? '00:00:00' : '00:00:00.000', exact_at: null,
    };
    expect(plan.rows).toStrictEqual([
      { id: ids[0], action: 'insert', fields: ['id', ...fields], ignoredValues: {}, converted: inserted },
      { id: ids[1], action: 'update', fields, converted: updated },
    ]);
    expect(await read(b)).toEqual(original);
    expect(await apply(token, plan.approval)()).toEqual({ kind: 'synced', insert: 1, update: 1 });
    expect(await read(a)).toEqual(source);
    expect(await read(b)).toEqual([{ id: 1, ...updated }, { id: 2, ...inserted }]);
    const fresh = await compare();
    expect(fresh.counts).toEqual({ left: 0, changed: 0, right: 0, same: 2 });
    await run({ action: 'release', requestId: randomUUID(), token: fresh.token });
    // A precision-only schema change may leave every PG text value, column
    // name and table OID intact. Neither a saved mapping nor approval survives.
    await query("UPDATE " + a + " SET end_time='04:05:06.222000' WHERE id=1");
    const stale = await compare();
    const pending = await preview(stale.token, (await page(stale.token)).rowIds.map(id=>id!), ['end_time']);
    if (pending.kind !== 'syncPreview') throw Error('Missing precision change preview');
    await query('ALTER TABLE ' + b + (pg ? ' ALTER COLUMN end_time TYPE ' : ' MODIFY COLUMN end_time ') + time(4));
    const preserved = await read(b);
    await expect(apply(stale.token, pending.approval)()).rejects.toThrow(/重新对比|已变化/);
    await expect(run({ action: 'fields', requestId: randomUUID(), left, right, match, mapping: stale.mapping }))
      .rejects.toThrow(/列定义已变化/);
    expect(await read(b)).toEqual(preserved);
  }

  async function completeMappings() {
    // Both familiar names exist in the target, with opposite meanings. The PK order also changes.
    await query('CREATE TABLE ' + a + '(tenant INT NOT NULL,item_id INT NOT NULL,amount INT,label VARCHAR(40),' +
      'note VARCHAR(40),PRIMARY KEY(tenant,item_id))');
    const createTarget = () => query('CREATE TABLE ' + b +
      '(label INT,remark VARCHAR(40),entry_id INT NOT NULL,amount VARCHAR(40),shop_id INT NOT NULL,PRIMARY KEY(entry_id,shop_id))');
    await createTarget();
    await query("INSERT INTO " + a + " VALUES(7,1,120,'new','private'),(7,2,340,'added','insert memo')");
    await query("INSERT INTO " + b + " VALUES(10,'keep',1,'old',7)");
    const mapPrimary = () => map('primary', [['tenant','shop_id'],['item_id','entry_id'],
      ['amount','label'],['label','amount'],['note','remark']]);
    let mapping = await mapPrimary();
    const match = { kind: 'primary' as const };
    if (config.type==='mysql') {
      if (!restricted) throw Error('Expected a second account without PROCESS');
      const pair = {left:{...left,connectionId:restricted},right:{...right,connectionId:restricted}};
      const info = await run({action:'mapping',requestId:randomUUID(),...pair});
      if (info.kind!=='mapping') throw Error('Expected a read-only mapping');
      const report = await run({action:'compare',requestId:randomUUID(),...pair,
        match,mapping:{...mapping,stamp:info.stamp},ignored:[]});
      if(report.kind!=='report') throw Error('Missing restricted report');
      expect(report.sync.disabled).toMatch(/无法核实映射表/);
      const view=await page(report.token);
      expect(view.rows).toHaveLength(2);
      expect(view.rowIds).toEqual([null,null]);
      await expect(preview(report.token,['forged'],['amount'])).rejects.toThrow(/只允许查看和导出/);
      await run({action:'release',token:report.token,requestId:randomUUID()});
    }
    const compare = (m: ComparisonMapping) => run({ action: 'compare', requestId: randomUUID(), left, right,
      mapping: m, match, ignored: ['note'] });
    await expect(compare({ ...mapping, stamp: 'stale' })).rejects.toThrow(ComparisonError);
    await expect(compare({ ...mapping, pairs: [...mapping.pairs].reverse() })).rejects.toThrow(ComparisonError);
    expect(await run({ action: 'fields', requestId: randomUUID(), left, right, mapping, match }))
      .toEqual({ kind: 'fields', fields: ['amount','label','note'] });
    const primaryPlan = async () => {
      const report = await compare(mapping);
      if (report.kind !== 'report') throw Error('Missing primary report');
      expect(report).toMatchObject({ mapping, keys: ['tenant','item_id'], fields: ['amount','label'], ignored: ['note'],
        counts: { left: 1, right: 0, changed: 1, same: 0 } });
      const { token } = report;
      const view = await page(token);
      expect(view.rows[1]).toMatchObject({ key: { tenant: 7, item_id: 1 }, different: ['amount','label'],
        right: { tenant: 7, item_id: 1, amount: 10, label: 'old' } });
      expect(JSON.stringify(view.rows)).not.toMatch(/private|insert memo|keep/);
      const ids = view.rowIds.map(id => id!);
      await expect(preview(token, ids, ['remark'])).rejects.toThrow(ComparisonError);
      const plan = await preview(token, ids, ['amount','label']);
      if (plan.kind !== 'syncPreview') throw Error('Missing primary preview');
      expect(plan.rows).toStrictEqual([
        { id: ids[0], action: 'insert', fields: ['tenant','item_id','amount','label','note'],
          ignoredValues: { note: 'insert memo' } },
        { id: ids[1], action: 'update', fields: ['amount','label'] },
      ]);
      return apply(token, plan.approval);
    };
    const replaced = await primaryPlan();
    await query('DROP TABLE ' + b);
    await createTarget();
    await query("INSERT INTO " + b + " VALUES(10,'keep',1,'old',7)");
    await rejected(replaced);
    await expect(compare(mapping)).rejects.toThrow(/映射/);
    mapping = await mapPrimary();
    await rejected(await primaryPlan(), a);
    const stale = await primaryPlan();
    await query("UPDATE " + b + " SET remark='edited elsewhere'");
    await rejected(stale);
    expect(await target()).toEqual([{ label: 10, remark: 'edited elsewhere', entry_id: 1, amount: 'old', shop_id: 7 }]);
    expect(await (await primaryPlan())()).toEqual({ kind: 'synced', insert: 1, update: 1 });
    expect(await target()).toEqual([
      { label: 120, remark: 'edited elsewhere', entry_id: 1, amount: 'new', shop_id: 7 },
      { label: 340, remark: 'insert memo', entry_id: 2, amount: 'added', shop_id: 7 },
    ]);
    await drop();

    // The two private primary keys collide by name with ordinary columns on opposite sides.
    await query('CREATE TABLE ' + a + '(local_id INT PRIMARY KEY,tenant INT NOT NULL,sku ' + text +
      ' NOT NULL,cost INT,target_id INT,note VARCHAR(40))');
    await query('CREATE TABLE ' + b + '(target_id INT PRIMARY KEY,item ' + text +
      ' NOT NULL,local_id INT,remark VARCHAR(40),unit_price INT,owner_id INT NOT NULL)');
    await query('CREATE UNIQUE INDEX ' + a + '_ux ON ' + a + '(tenant,sku)');
    await query('CREATE UNIQUE INDEX ' + b + '_ux ON ' + b + '(item,owner_id)');
    await query("INSERT INTO " + a + " VALUES(811,5,'001',700,77,'hidden'),(812,6,'001',300,30,'missing')");
    await query("INSERT INTO " + b + " VALUES(921,'001',33,'retain',400,5),(922,'002',44,'leave',500,5)");
    const mapBusiness = () => map('unique', [['tenant','owner_id'],['sku','item'],['cost','unit_price'],
      ['target_id','local_id'],['note','remark']]);
    const businessPlan = async () => {
      const business = await mapBusiness();
      const keys = await run({ action: 'keys', requestId: randomUUID(), left, right, mapping: business });
      if (keys.kind !== 'keys') throw Error('Missing mapped unique index');
      expect(keys.options).toEqual([{ leftIndex: a + '_ux', rightIndex: b + '_ux', fields: ['tenant','sku'] }]);
      const unique = { kind: 'unique' as const, ...keys.options[0], stamp: keys.stamp };
      const report = await run({ action: 'compare', requestId: randomUUID(), left, right, mapping: business,
        match: unique, ignored: ['note'] });
      if (report.kind !== 'report') throw Error('Missing unique report');
      expect(report).toMatchObject({ mapping: business, keys: ['tenant','sku'], fields: ['cost','target_id'],
        counts: { left: 1, right: 1, changed: 1, same: 0 } });
      const { token } = report;
      const view = await page(token);
      expect(view.rowIds.slice(0,2)).toEqual([null,null]);
      expect(view.rows[1].key).toEqual({ tenant: 5, sku: '002' });
      expect(view.rows[2].right).toEqual({ tenant: 5, sku: '001', cost: 400, target_id: 33 });
      expect(JSON.stringify(view.rows)).not.toMatch(/811|812|921|922|hidden|retain/);
      const id = view.rowIds[2]!;
      await expect(preview(token, [id], ['unit_price'])).rejects.toThrow(ComparisonError);
      const plan = await preview(token, [id], ['cost','target_id']);
      if (plan.kind !== 'syncPreview') throw Error('Missing business preview');
      expect(plan.rows).toStrictEqual([{ id, action: 'update', fields: ['cost','target_id'] }]);
      return apply(token, plan.approval);
    };
    const moved = await businessPlan();
    await query("UPDATE " + a + " SET note='changed' WHERE local_id=811");
    await rejected(moved);
    const rebound = await businessPlan();
    await query('UPDATE ' + b + ' SET target_id=923 WHERE target_id=921');
    await rejected(rebound);
    const ddl = await businessPlan();
    await query('CREATE INDEX ' + a + '_ix ON ' + a + '(cost)');
    await rejected(ddl);
    await query('DROP INDEX ' + a + '_ix' + (config.type === 'mysql' ? ' ON ' + a : ''));
    expect(await (await businessPlan())()).toEqual({ kind: 'synced', insert: 0, update: 1 });
    expect(await target()).toEqual([
      { target_id: 922, item: '002', local_id: 44, remark: 'leave', unit_price: 500, owner_id: 5 },
      { target_id: 923, item: '001', local_id: 77, remark: 'retain', unit_price: 700, owner_id: 5 },
    ]);
  }

  try {
    if (section === 'temporal') return await temporalMappings();
    if (section === 'keys') return await convertedKeys();
    if (section === 'conversion') return await convertedMappings();
    if (section !== 'partial') await completeMappings();
    if (section === 'complete') return;
    if (section === 'all') await drop();
    // A required target-only column shares a name with a mapped source column.
    // Both tables also have private values between the mapped fields.
    await query('CREATE TABLE ' + a + '(local_id INT PRIMARY KEY,tenant INT NOT NULL,internal_note VARCHAR(40),' +
      'sku ' + text + ' NOT NULL, cost INT, label VARCHAR(40), source_ref VARCHAR(40))');
    await query('CREATE TABLE ' + b + '(target_id INT PRIMARY KEY,cost VARCHAR(40) NOT NULL,item ' + text +
      ' NOT NULL, caption VARCHAR(40), approval_code VARCHAR(40) NOT NULL, unit_price INT, owner_id INT NOT NULL)');
    await query('CREATE UNIQUE INDEX ' + a + '_ux ON ' + a + '(tenant,sku)');
    await query('CREATE UNIQUE INDEX ' + b + '_ux ON ' + b + '(item,owner_id)');
    await query("INSERT INTO " + a + " VALUES(811,7,'private-c','001',200,'missing','private-ref-c')," +
      "(812,6,'private-b','001',300,'same','private-ref-b'),(813,5,'private-a','001',700,'sale','private-ref-a')");
    await query("INSERT INTO " + b + " VALUES(921,'private-x','001','old','private-code-x',400,5)," +
      "(922,'private-y','001','same','private-code-y',300,6),(923,'private-z','002','only','private-code-z',500,5)");
    const info = await run({ action: 'mapping', requestId: randomUUID(), left, right });
    if (info.kind !== 'mapping') throw Error('Missing partial mapping columns');
    const partial = {
      kind: 'partial' as const, key: 'unique' as const, stamp: info.stamp,
      pairs: [{ left: 'tenant', right: 'owner_id' }, { left: 'sku', right: 'item' },
        { left: 'cost', right: 'unit_price' }, { left: 'label', right: 'caption' }],
      omitted: { left: ['internal_note', 'source_ref'], right: ['cost', 'approval_code'] },
    };
    const indexes = await run({ action: 'keys', requestId: randomUUID(), left, right, mapping: partial });
    if (indexes.kind !== 'keys') throw Error('Missing partial unique index');
    expect(indexes.options).toEqual([{ leftIndex: a + '_ux', rightIndex: b + '_ux', fields: ['tenant', 'sku'] }]);
    const key = { kind: 'unique' as const, ...indexes.options[0], stamp: indexes.stamp };
    const comparePartial = (mapping: ComparisonMapping) => run({ action: 'compare', requestId: randomUUID(),
      left, right, mapping, match: key, ignored: [] });
    await expect(comparePartial({ ...partial, omitted: { ...partial.omitted, right: ['cost'] } }))
      .rejects.toThrow(ComparisonError);
    await expect(comparePartial({ ...partial, pairs: partial.pairs.slice(1),
      omitted: { left: ['tenant', ...partial.omitted.left], right: [...partial.omitted.right, 'owner_id'] } }))
      .rejects.toThrow(ComparisonError);
    await expect(comparePartial({ ...partial, pairs: partial.pairs.slice(0, 2),
      omitted: { left: ['internal_note', 'cost', 'label', 'source_ref'],
        right: ['cost', 'caption', 'approval_code', 'unit_price'] } }))
      .rejects.toThrow(ComparisonError);
    expect(await run({ action: 'fields', requestId: randomUUID(), left, right, mapping: partial, match: key }))
      .toEqual({ kind: 'fields', fields: ['cost', 'label'] });
    await expect(run({ action: 'compare', requestId: randomUUID(), left, right, mapping: partial, match: key,
      ignored: ['cost','label'] })).rejects.toThrow(ComparisonError);
    const partialPlan = async () => {
      const report = await comparePartial(partial);
      if (report.kind !== 'report') throw Error('Missing partial report');
      expect(report).toMatchObject({ mapping: partial, keys: ['tenant', 'sku'], fields: ['cost', 'label'], ignored: [],
        leftRows: 3, rightRows: 3, counts: { left: 1, right: 1, changed: 1, same: 1 } });
      const { token } = report;
      const view = await page(token);
      expect(view.rowIds).toEqual([null, null, expect.any(String)]);
      expect(view.rows.map(r => [r.status, r.key])).toEqual([
        ['left', { tenant: 7, sku: '001' }], ['right', { tenant: 5, sku: '002' }], ['changed', { tenant: 5, sku: '001' }],
      ]);
      expect(view.rows[2].left).toEqual({ tenant: 5, sku: '001', cost: 700, label: 'sale' });
      expect(view.rows[2].right).toEqual({ tenant: 5, sku: '001', cost: 400, label: 'old' });
      const hidden = await run({ action: 'page', requestId: randomUUID(), token, page: 1,
        filter: 'differences', query: 'private-' });
      expect(hidden).toEqual({ kind: 'page', page: 1, rows: [], rowIds: [], matched: 0 });
      const id = view.rowIds[2]!;
      await expect(preview(token, [id], ['internal_note'])).rejects.toThrow(ComparisonError);
      await expect(preview(token, [id], ['approval_code'])).rejects.toThrow(ComparisonError);
      const plan = await preview(token, [id], ['cost']);
      if (plan.kind !== 'syncPreview') throw Error('Missing partial preview');
      expect(plan).toMatchObject({ insert: 0, update: 1, fields: ['cost'] });
      expect(plan.rows).toStrictEqual([{ id, action: 'update', fields: ['cost'] }]);
      expect(JSON.stringify([report, view, plan])).not.toContain('private-');
      return apply(token, plan.approval);
    };
    // The selected non-key field is unchanged in these races. Recheck the
    // other mapped values on both sides before allowing any write.
    const changedSource = await partialPlan();
    await query("UPDATE " + a + " SET label='moved' WHERE local_id=813");
    await rejected(changedSource);
    await query("UPDATE " + a + " SET label='sale' WHERE local_id=813");
    const movedSource = await partialPlan();
    await query('UPDATE ' + a + ' SET tenant=8 WHERE local_id=813');
    await rejected(movedSource);
    await query('UPDATE ' + a + ' SET tenant=5 WHERE local_id=813');
    const changedTarget = await partialPlan();
    await query("UPDATE " + b + " SET caption='edited' WHERE target_id=921");
    await rejected(changedTarget);
    await query("UPDATE " + b + " SET caption='old' WHERE target_id=921");
    const changedPrice = await partialPlan();
    await query('UPDATE ' + b + ' SET unit_price=450 WHERE target_id=921');
    await rejected(changedPrice);
    expect((await target())[0].unit_price).toBe(450);
    await query('UPDATE ' + b + ' SET unit_price=400 WHERE target_id=921');
    // Unmapped changes remain independently editable without overwriting
    // the required target value or treating a source-only note as a conflict.
    const updateOnlyPrice = await partialPlan();
    await query("UPDATE " + a + " SET internal_note='private-new' WHERE local_id=813");
    await query("UPDATE " + b + " SET approval_code='private-reapproved' WHERE target_id=921");
    const source = () => query('SELECT * FROM ' + a + ' ORDER BY local_id');
    const original = await source();
    const before = await target();
    expect(await updateOnlyPrice()).toEqual({ kind: 'synced', insert: 0, update: 1 });
    expect(before[0].approval_code).toBe('private-reapproved');
    expect(await source()).toEqual(original);
    expect(await target()).toEqual([{ ...before[0], unit_price: 700 }, before[1], before[2]]);
    await query('UPDATE ' + b + ' SET unit_price=400 WHERE target_id=921');
    // A committed SQLite merge may publish a new schema generation. Reinspect
    // both catalogs before starting an independent structural-drift test.
    const fresh = await run({ action: 'mapping', requestId: randomUUID(), left, right });
    if (fresh.kind !== 'mapping') throw Error('Missing mapping after update');
    expect([fresh.left,fresh.right]).toEqual([info.left,info.right]);
    partial.stamp=fresh.stamp;
    const renewed = await run({ action: 'keys', requestId: randomUUID(), left, right, mapping: partial });
    if (renewed.kind !== 'keys') throw Error('Missing indexes after update');
    expect(renewed.options).toEqual(indexes.options);
    key.stamp=renewed.stamp;
    const changedSchema = await partialPlan();
    await query('ALTER TABLE ' + b + ' ADD COLUMN another_private INT');
    await rejected(changedSchema);
    await expect(comparePartial(partial)).rejects.toThrow(ComparisonError);
  } finally {
    owner.emit('destroyed');
    await drop();
  }
}
