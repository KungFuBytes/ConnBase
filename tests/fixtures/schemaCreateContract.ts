import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { expect } from 'vitest';
import type { ConnectionRegistry } from '../../src/main/drivers/registry';
import { IoJobs } from '../../src/main/io/jobs';
import { TableTransfers } from '../../plugins/workbenches/data/src/main/io/transfer';
import { TransferBatches } from '../../plugins/workbenches/data/src/main/io/transferBatch';
import type { IoProgress, TransferBatchRequest, TransferItem, TransferRequest } from '../../src/shared/types/transfer';
import { SchemaDeployments } from '../../plugins/workbenches/data/src/main/ipc/schemaDeployment';
import type { DeploymentPlan, SchemaDeploymentRequest, SchemaPair } from '../../src/shared/types/schemaDeployment';

export async function checkSchemaCreate(registry: ConnectionRegistry, connectionId: string, database: string,
    targetId = connectionId, networkForeignTarget?: string) {
  const { config, tunnel } = registry.getSession(connectionId);
  const destination = registry.getSession(targetId);
  const pg = config.type === 'postgresql', sqlite = config.type === 'sqlite';
  if (config.env !== 'local' || config.readOnly || !config.connectorId || tunnel ||
      destination.config.env !== 'local' || destination.config.readOnly || destination.tunnel ||
      destination.config.type !== config.type || destination.config.connectorId !== config.connectorId ||
      (sqlite ? targetId === connectionId : targetId !== connectionId) ||
      (!sqlite && ((!pg && config.type !== 'mysql') || config.host !== '127.0.0.1' || config.database !== database))) {
    throw Error('Table creation checks require a writable isolated connection.');
  }
  const db = registry.getSqlAdapter(connectionId);
  const to = registry.getSqlAdapter(targetId);
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, send:()=>{} }) as unknown as WebContents;
  const host = new SchemaDeployments(registry, async () => false);
  const run = (request: SchemaDeploymentRequest) => host.run(owner, request, 1, () => {});
  const prefix = 'cb_make_' + randomUUID().replaceAll('-', '').slice(0, 16);
  const schema = prefix + '_stage';
  const composite = prefix + '_a_amount', single = prefix + '_z_tenant';
  const scope = { connectionId, database, ...(pg && { schema: 'public' }) };
  const pairs: SchemaPair[] = ['one','two'].map(key => ({
    mode: 'create',
    source: { ...scope, table: prefix + '_src_' + key },
    target: { connectionId: targetId, database, ...(pg && { schema }), table: prefix + '_dst_' + key },
  }));
  const bad = { ...scope, table: prefix + '_unsupported' };
  const name = (table: string) => (pg ? 'public.' : sqlite ? 'main.' : '') + table;
  const targetName = (table: string) => (pg ? schema + '.' : sqlite ? 'main.' : '') + table;
  const [src1, src2] = pairs.map(p => name(p.source.table));
  const [dst1, dst2] = pairs.map(p => targetName(p.target.table));
  const guardTable = targetName(prefix + '_guard');
  const priced:SchemaPair={mode:'create', source:{...scope,table:prefix+'_priced'},
    target:{...pairs[0].target,table:prefix+'_copy'}};
  const src3=name(priced.source.table), dst3=targetName(priced.target.table);
  // Deliberately put the later unique key first alphabetically.
  const unique=prefix+'_a_ux_sku',constraint=prefix+'_z_uq_batch';
  async function query(sql: string, adapter = db) {
    const result = await adapter.executeQuery(sql, database);
    expect(result.hasError, result.results[0]?.error).toBe(false);
    return result.results[0].rows;
  }
  const targetQuery = (sql: string) => query(sql, to);
  // Inspect the actual ordered keys in native catalogs, independently of the deployment plan.
  const indexParts = (table: string, namespace: string | undefined, adapter: typeof db) => query(pg
    ? "SELECT ix.relname AS idx, a.attname AS col FROM pg_catalog.pg_index i " +
      "JOIN pg_catalog.pg_class ix ON ix.oid=i.indexrelid " +
      "CROSS JOIN LATERAL generate_series(0,i.indnkeyatts-1) AS k(pos) " +
      "JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[k.pos] " +
      "WHERE i.indrelid='" + namespace + "." + table + "'::regclass AND NOT i.indisunique " +
      "AND i.indisvalid AND i.indpred IS NULL AND i.indexprs IS NULL ORDER BY ix.relname,k.pos"
    : sqlite
      ? "SELECT i.name AS idx,x.name AS col FROM main.pragma_index_list('" + table + "','main') i " +
        "JOIN main.pragma_index_xinfo(i.name,'main') x ON x.[key]=1 " +
        "WHERE i.origin='c' AND i.[unique]=0 AND i.partial=0 AND x.[desc]=0 ORDER BY i.name,x.seqno"
      : "SELECT INDEX_NAME AS idx,COLUMN_NAME AS col FROM information_schema.STATISTICS " +
        "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='" + table + "' AND NON_UNIQUE=1 " +
        "AND SUB_PART IS NULL AND COLLATION='A' ORDER BY INDEX_NAME,SEQ_IN_INDEX", adapter);
  const expectedIndexes = [
    { idx: composite, col:'amount' }, { idx: composite, col:'tenant' }, { idx: single, col:'tenant' },
  ];
  // Verify absence independently of the driver's own missing-table proof.
  const targets = () => targetQuery((pg
    ? "SELECT relname AS obj FROM pg_catalog.pg_class WHERE relnamespace='" + schema + "'::regnamespace AND relname"
    : sqlite ? 'SELECT name AS obj FROM main.sqlite_schema WHERE name'
      : 'SELECT TABLE_NAME AS obj FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME') +
    " IN ('" + pairs.map(p => p.target.table).join("','") + "') ORDER BY obj");
  const preview = async () => {
    const response = await run({ action: 'preview', requestId: randomUUID(), pairs });
    if (response.kind !== 'preview') throw Error(JSON.stringify(response));
    const { plan } = response;
    expect(plan.tables).toHaveLength(2);
    for (const [i, table] of plan.tables.entries()) {
      expect(table).toMatchObject({ mode: 'create', sourceTable: pairs[i].source.table,
        targetTable: pairs[i].target.table, blocked: [] });
      expect(table.steps).toHaveLength(1);
      expect(table.steps[0]).toMatchObject({ kind: 'table', dependsOn: [] });
      const { sql } = table.steps[0];
      expect(sql).toMatch(/^CREATE TABLE /i);
      expect(sql).not.toMatch(/IF NOT EXISTS|SELECT|source-only/i);
      if (i === 0) {
        expect(sql).not.toContain(';');
      } else if (pg || sqlite) {
        const indexPrefix = pg ? '' : 'main.';
        const on = (pg ? '"' + schema + '".' : '') + '"' + table.targetTable + '"';
        expect(sql.split(';\n').slice(1)).toEqual([
          'CREATE INDEX ' + indexPrefix + '"' + composite + '" ON ' + on + ' ("amount", "tenant")',
          'CREATE INDEX ' + indexPrefix + '"' + single + '" ON ' + on + ' ("tenant")',
        ]);
      } else {
        expect(sql).not.toContain(';');
        expect(sql).toContain('KEY `' + composite + '` (`amount`, `tenant`), KEY `' + single + '` (`tenant`)');
      }
    }
    expect(await targets()).toEqual([]);
    return plan;
  };
  const apply = (plan: DeploymentPlan) => run({ action: 'apply', requestId: randomUUID(), token: plan.token,
    selected: plan.tables.map(t => t.steps[0].id), confirmTables: plan.tables.map(t => t.targetTable) });
  const createIndex = (index: string, table: string, fields: string) =>
    'CREATE INDEX ' + (sqlite ? 'main.' : '') + index + ' ON ' + (sqlite ? table.slice('main.'.length) : table) + ' (' + fields + ')';
  if (pg) await query('CREATE SCHEMA ' + schema);
  try {
    // Omit every clock column on both ends. Compare stored defaults and behavior
    // using engine-side values, without relying on the workstation's time zone.
    const timed:SchemaPair={mode:'create',source:{...scope,table:prefix+'_times'},
      target:{...pairs[0].target,table:prefix+'_times_copy'}};
    const original=name(timed.source.table),replica=targetName(timed.target.table);
    const columns=pg?
      'made timestamp(3) with time zone NOT NULL DEFAULT CURRENT_TIMESTAMP(3), '+
      'transaction_at timestamp with time zone DEFAULT now(), day_value date DEFAULT CURRENT_DATE, '+
      'local_at timestamp(4) without time zone DEFAULT LOCALTIMESTAMP(4), '+
      'clock_at time(2) without time zone DEFAULT LOCALTIME(2), '+
      'offset_at time(0) with time zone DEFAULT CURRENT_TIME(0), '+
      'start_at timestamp without time zone DEFAULT transaction_timestamp()':
      sqlite?"made TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, day_value DATE DEFAULT CURRENT_DATE, "+
        "clock_at TIME DEFAULT current_time, literal TEXT DEFAULT 'CURRENT_TIMESTAMP', "+
        "wrapped DATETIME DEFAULT (CURRENT_TIMESTAMP)":
      'made datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), '+
      'touched timestamp(6) NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), '+
      'logged timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP, '+
      'changed datetime NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP';
    const timePreview=()=>run({action:'preview',requestId:randomUUID(),pairs:[timed]});
    try {
      await query('CREATE TABLE '+original+' (id INTEGER PRIMARY KEY, flag INTEGER, '+columns+')');
      const timePlan=await timePreview();
      if(timePlan.kind!=='preview')throw Error(JSON.stringify(timePlan));
      expect(timePlan.plan.tables[0].clockColumns).toEqual({
        onInsert:pg?['made','transaction_at','day_value','local_at','clock_at','offset_at','start_at']:
          sqlite?['made','day_value','clock_at','wrapped']:['made','touched','logged'],
        onUpdate:pg||sqlite?[]:['touched','changed'],
      });
      const sql=timePlan.plan.tables[0].steps[0].sql;
      expect(sql).toContain(sqlite?'DEFAULT CURRENT_TIMESTAMP':'DEFAULT CURRENT_TIMESTAMP(3)');
      if(pg) {
        expect(sql).toContain('DEFAULT pg_catalog.now()');
        expect(sql).toContain('DEFAULT pg_catalog.transaction_timestamp()');
        expect(sql).toContain('DEFAULT CURRENT_TIME(0)');
      } else if(sqlite)expect(sql).toContain("DEFAULT 'CURRENT_TIMESTAMP'");
      else expect(sql).toContain('DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)');
      const outcome=await apply(timePlan.plan);
      expect(outcome).toMatchObject({kind:'report',report:{steps:[{status:'applied'}]}});
      expect(JSON.stringify(outcome)).not.toMatch(/DEFAULT|CURRENT_TIMESTAMP|now\(\)/i);
      expect(await targetQuery('SELECT * FROM '+replica)).toEqual([]);
      const describe=(table:string)=>pg?
        "SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS typ,pg_get_expr(d.adbin,d.adrelid) AS expr "+
        "FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum "+
        "WHERE a.attrelid='"+table+"'::regclass ORDER BY a.attnum":
        sqlite?"SELECT name,type,upper(dflt_value) AS expr FROM pragma_table_info('"+table.slice(5)+"') ORDER BY cid":
        "SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA FROM information_schema.COLUMNS "+
        "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='"+table+"' ORDER BY ORDINAL_POSITION";
      const defaults=await query(describe(original));
      expect(defaults.length).toBeGreaterThan(3);
      expect(await targetQuery(describe(replica))).toEqual(defaults);
      for(const [table,execute] of [[original,query],[replica,targetQuery]] as const){
        await execute('INSERT INTO '+table+' (id,flag) VALUES (1,1)');
        const check=pg?
          'made=transaction_at::timestamp(3) with time zone AND day_value=transaction_at::date '+
          'AND local_at=transaction_at::timestamp(4) AND start_at=transaction_at::timestamp '+
          'AND clock_at=transaction_at::time(2) AND offset_at=transaction_at::time(0) with time zone':
          sqlite?"made=day_value||' '||clock_at AND made=wrapped AND literal='CURRENT_TIMESTAMP' "+
            "AND abs(strftime('%s','now')-strftime('%s',made))<120":
          'changed IS NULL AND ABS(TIMESTAMPDIFF(MICROSECOND,made,touched))<=1000 '+
          'AND ABS(TIMESTAMPDIFF(SECOND,logged,NOW()))<120';
        expect(await execute('SELECT id FROM '+table+' WHERE '+check)).toEqual([{id:1}]);
        if(!pg&&!sqlite){
          await execute("UPDATE "+table+" SET touched='2001-01-01 00:00:00',changed=NULL WHERE id=1");
          await execute('UPDATE '+table+' SET flag=2 WHERE id=1');
          expect(await execute('SELECT id FROM '+table+' WHERE flag=2 AND ABS(TIMESTAMPDIFF(SECOND,touched,NOW()))<120 '+
            'AND ABS(TIMESTAMPDIFF(SECOND,changed,NOW()))<120')).toEqual([{id:1}]);
        }
      }
      await query('DROP TABLE '+original);
      await targetQuery('DROP TABLE '+replica);
      await query('CREATE TABLE '+original+' (id INTEGER PRIMARY KEY, made '+
        (pg?'timestamp with time zone DEFAULT clock_timestamp()':
          sqlite?"TEXT DEFAULT (datetime('now','localtime'))":'datetime DEFAULT (CURRENT_TIMESTAMP + INTERVAL 1 DAY)')+')');
      expect((await timePreview()).kind).toBe('error');
    } finally {
      await targetQuery('DROP TABLE IF EXISTS '+replica);
      await query('DROP TABLE IF EXISTS '+original);
    }
    await query('CREATE TABLE ' + src1 + ' (id INTEGER PRIMARY KEY, label TEXT)');
    await query("INSERT INTO " + src1 + " VALUES (71,'source-only')");
    await query('CREATE TABLE ' + src2 +
      ' (tenant INTEGER NOT NULL, seq INTEGER NOT NULL, amount INTEGER, note TEXT, PRIMARY KEY(seq,tenant))');
    await query("INSERT INTO " + src2 + " VALUES (6,71,35,'source-only')");
    // Declare in reverse name order, with the composite key opposite to the table column order.
    await query(createIndex(single, src2, 'tenant'));
    await query(createIndex(composite, src2, 'amount,tenant'));
    expect(await indexParts(pairs[1].source.table, pairs[1].source.schema, db)).toEqual(expectedIndexes);
    await query('CREATE TABLE ' + name(bad.table) + ' (id INTEGER PRIMARY KEY, flag INTEGER DEFAULT (1+2))');
    const invalid = await run({ action: 'preview', requestId: randomUUID(),
      pairs: [pairs[0], { ...pairs[1], source: bad }] });
    expect(invalid.kind).toBe('error');
    expect(await targets()).toEqual([]);

    if (pg || sqlite) {
      await targetQuery('CREATE TABLE ' + guardTable + ' (flag INTEGER)');
      const beforeCollision = await preview();
      const occupied = sqlite ? single.toUpperCase() : single;
      await targetQuery(createIndex(occupied, guardTable, 'flag'));
      expect((await run({action:'preview',requestId:randomUUID(),pairs})).kind).toBe('error');
      expect((await apply(beforeCollision)).kind).toBe('error');
      expect(await targets()).toEqual([]);
      await targetQuery('DROP INDEX ' + targetName(occupied));
    }
    if (pg) {
      // PostgreSQL might otherwise rename an implicit primary-key index and fail
      // only after an earlier table in the batch was created.
      const index=pairs[1].target.table+'_pkey';
      await targetQuery(createIndex(index, guardTable, 'flag'));
      expect((await run({action:'preview',requestId:randomUUID(),pairs})).kind).toBe('error');
      expect(await targets()).toEqual([]);
      await targetQuery('DROP INDEX ' + targetName(index));
    }

    // The last pair is now occupied. The first must not be created even on MySQL.
    const stale = await preview();
    await targetQuery('CREATE TABLE ' + dst2 + ' (marker INTEGER)');
    await targetQuery('INSERT INTO ' + dst2 + ' VALUES (93)');
    expect((await apply(stale)).kind).toBe('error');
    expect(await targets()).toEqual([{ obj: pairs[1].target.table }]);
    expect(await targetQuery('SELECT * FROM ' + dst2)).toEqual([{ marker: 93 }]);
    await targetQuery('DROP TABLE ' + dst2);
    expect((await apply(stale)).kind).toBe('error');
    expect(await targets()).toEqual([]);

    const approved = await preview();
    const result = await apply(approved);
    if (result.kind !== 'report') throw Error(JSON.stringify(result));
    expect(result.report.steps).toMatchObject(pairs.map(p => ({
      targetTable: p.target.table, kind: 'table', status: 'applied',
    })));
    expect(await query('SELECT * FROM ' + src1)).toEqual([{ id: 71, label: 'source-only' }]);
    expect(await query('SELECT * FROM ' + src2)).toEqual([{ tenant: 6, seq: 71, amount: 35, note: 'source-only' }]);
    for (const { source, target } of pairs) {
      expect(await targetQuery('SELECT * FROM ' + targetName(target.table))).toEqual([]);
      const original = await db.getTableStructure(database, source.table, source.schema);
      const created = await to.getTableStructure(database, target.table, target.schema);
      expect(created.columns).toEqual(original.columns);
      const expected = target.table === pairs[1].target.table ? expectedIndexes : [];
      expect(await indexParts(source.table,source.schema,db)).toEqual(expected);
      expect(await indexParts(target.table,target.schema,to)).toEqual(expected);
      if (target.table === pairs[1].target.table) {
        expect(created.indexes.find(index => index.primary)?.columns).toEqual(['seq','tenant']);
      }
    }

    // Restore the exact missing-name precondition so object collisions cannot mask a replay.
    await targetQuery('DROP TABLE ' + dst1);
    await targetQuery('DROP TABLE ' + dst2);
    expect((await apply(approved)).kind).toBe('error');
    expect(await targets()).toEqual([]);

    // Test behavior, not only catalog labels. A table constraint owns a different
    // object than a separately declared unique index on SQLite and PostgreSQL.
    const text=pg||sqlite?'TEXT':'VARCHAR(64)';
    const decimal=sqlite?'NUMERIC':pg?'NUMERIC(8,2)':'DECIMAL(8,2)';
    await query('CREATE TABLE '+src3+' (id INTEGER PRIMARY KEY, sku '+text+' NOT NULL, batch INTEGER NOT NULL, '+
      'region '+text+" NOT NULL DEFAULT '华东''s', remarks "+text+" DEFAULT '', credits INTEGER DEFAULT -7, "+
      'amount '+decimal+' NOT NULL DEFAULT -12.30'+(pg?', enabled BOOLEAN NOT NULL DEFAULT FALSE':'')+
      ', CONSTRAINT '+constraint+' UNIQUE (batch,region))');
    await query(createIndex(unique,src3,'sku,region').replace('CREATE INDEX','CREATE UNIQUE INDEX'));
    await query("INSERT INTO "+src3+" (id,sku,batch) VALUES (71,'source-only',17)");
    const checkPrice=()=>run({action:'preview',requestId:randomUUID(),pairs:[priced]});
    if(pg){
      const stalePrice=await checkPrice();
      if(stalePrice.kind!=='preview')throw Error('Failed to inspect PG unique constraints');
      await targetQuery(createIndex(constraint,guardTable,'flag'));
      expect((await apply(stalePrice.plan)).kind).toBe('error');
      expect((await checkPrice()).kind).toBe('error');
      await targetQuery('DROP INDEX '+targetName(constraint));
    }
    const copied=await checkPrice();
    if(copied.kind!=='preview')throw Error(JSON.stringify(copied));
    const ddl=copied.plan.tables[0].steps[0].sql;
    expect(ddl).toContain("DEFAULT '华东''s'");
    expect(ddl).toContain("DEFAULT ''");
    expect(ddl).toContain("DEFAULT -7");
    expect(ddl).toContain("DEFAULT -12.30");
    if(pg)expect(ddl).toContain('DEFAULT FALSE');
    if(pg||sqlite){
      expect(ddl).toContain('CONSTRAINT "' + constraint + '" UNIQUE ("batch", "region")');
      expect(ddl).toContain('CREATE UNIQUE INDEX '+(pg?'':'main.')+'"'+unique+'"');
    }else {
      for(const key of [constraint,unique])expect(ddl).toContain('UNIQUE KEY `'+key+'`');
      expect(ddl.indexOf(constraint)).toBeLessThan(ddl.indexOf(unique));
    }
    const outcome=await apply(copied.plan);
    expect(outcome).toMatchObject({kind:'report',report:{steps:[{status:'applied'}]}});
    expect(JSON.stringify(outcome)).not.toMatch(/华东|source-only|DEFAULT|_uq_batch|_ux_sku/);
    expect(await targetQuery('SELECT * FROM '+dst3)).toEqual([]);
    const observed=await to.getTableStructure(database,priced.target.table,priced.target.schema);
    const preserved=observed.indexes.filter(i=>i.unique&&!i.primary);
    expect(preserved).toHaveLength(2);
    expect(preserved.find(i=>i.name===unique)?.columns).toEqual(['sku','region']);
    expect(preserved.find(i=>i.name!==unique)?.columns).toEqual(['batch','region']);
    if(pg) {
      expect(await targetQuery("SELECT conname AS label FROM pg_constraint WHERE contype='u' AND conrelid='"+dst3+"'::regclass"))
        .toEqual([{label:constraint}]);
    } else if(sqlite) {
      expect(await targetQuery("SELECT origin FROM main.pragma_index_list('"+priced.target.table+"','main') "+
        "WHERE [unique]=1 AND origin<>'pk' ORDER BY origin")).toEqual([{origin:'c'},{origin:'u'}]);
    }
    const insert=(values:string)=>'INSERT INTO '+dst3+' (id,sku,batch) VALUES ('+values+')';
    await targetQuery(insert("1,'X',1"));
    const [row]=await targetQuery('SELECT * FROM '+dst3);
    expect(row.region).toBe("华东's");
    expect(row.remarks).toBe('');
    expect(Number(row.credits)).toBe(-7);
    expect(Number(row.amount)).toBe(-12.3);
    if(pg)expect(row.enabled).toBe(false);
    for(const duplicate of ["2,'X',2","3,'Y',1"]){
      expect((await to.executeQuery(insert(duplicate),database)).hasError).toBe(true);
    }
    await targetQuery(insert("4,'Y',2"));
    expect(await targetQuery('SELECT id FROM '+dst3+' ORDER BY id')).toEqual([{id:1},{id:4}]);
    expect(await query('SELECT id,sku FROM '+src3)).toEqual([{id:71,sku:'source-only'}]);
    if(!pg){
      // Two different rows match. An alphabetical rebuild could update the wrong row.
      const update=sqlite?' ON CONFLICT DO UPDATE SET credits=91':' ON DUPLICATE KEY UPDATE credits=91';
      await query("INSERT INTO "+src3+" (id,sku,batch) VALUES (1,'X',1),(4,'Y',2)");
      await query("INSERT INTO "+src3+" (id,sku,batch) VALUES (5,'X',2)"+update);
      await targetQuery(insert("5,'X',2")+update);
      const affected=await query("SELECT id FROM "+src3+" WHERE credits=91");
      expect(affected).toHaveLength(1);
      expect(await targetQuery("SELECT id FROM "+dst3+" WHERE credits=91")).toEqual(affected);
    }

    // Declare the child first. A same-named source table must never be the
    // implicit fallback for the renamed (or missing) parent.
    const fkDatabase=pg||sqlite?database:'fk_target';
    const fkConnection=sqlite?targetId:networkForeignTarget!;
    const destination=registry.getSession(fkConnection);
    if(!sqlite && (fkConnection===connectionId||destination.tunnel||destination.config.type!==config.type||destination.config.env!=='local'||
        destination.config.host!=='127.0.0.1'||destination.config.port!==config.port||destination.config.database!==fkDatabase||
        destination.config.readOnly||destination.config.connectorId!==config.connectorId))throw Error('Expected disposable FK target');
    const fkAdapter=registry.getSqlAdapter(fkConnection);
    const family:SchemaPair[]=['child','parent','tree'].map(key=>({
      mode:'create',source:{...scope,table:prefix+'_from_'+key},
      target:{...pairs[0].target,connectionId:fkConnection,database:fkDatabase,table:prefix+'_to_'+key},
    }));
    const [child,parent,tree]=family.map(p=>name(p.source.table));
    const [newChild,newParent,newTree]=family.map(p=>targetName(p.target.table));
    const parentName=family[1].target.table;
    const reference=pg||sqlite?'"'+(pg?schema:'main')+'"."'+parentName+'"':'`'+fkDatabase+'`.`'+parentName+'`';
    const local=(table:string)=>sqlite?table.slice(5):table;
    const execute=async (sql:string,ok=true)=>{
      const result=await fkAdapter.executeQuery(sql,fkDatabase);
      expect(result.hasError,ok?result.results[0]?.error:undefined).toBe(!ok);
      return result.results[0].rows;
    };
    const tryFamily=(items=family)=>run({action:'preview',requestId:randomUUID(),pairs:items});
    const io=new IoJobs();
    const createdBatches=new TransferBatches(registry,undefined,
      (sender,token,items)=>host.createdTransfer(sender,()=>1,token,items));
    const transferCreated=(req:TransferBatchRequest)=>io.run(owner,req.requestId,
      job=>createdBatches.run(owner,req,job,()=>{}));
    const mapped=({source,target}:SchemaPair,columns:string[]):TransferItem=>({
      source,target,mode:'append',mapping:columns.map(field=>({source:field,target:field})),
    });
    const fromReceipt=(reportToken:string,items:TransferItem[])=>transferCreated({
      action:'preview-created',requestId:randomUUID(),reportToken,items,
    });
    const acquire=async()=>{
      const preview=await tryFamily();
      if(preview.kind!=='preview')throw Error(JSON.stringify(preview));
      return preview.plan;
    };
    try {
      await query('CREATE TABLE '+parent+' (code INTEGER NOT NULL, tenant INTEGER NOT NULL, PRIMARY KEY (tenant,code))');
      await query('CREATE TABLE '+child+' (id INTEGER PRIMARY KEY, code INTEGER NOT NULL, tenant INTEGER NOT NULL, '+
        'CONSTRAINT '+prefix+'_fk_child FOREIGN KEY (tenant,code) REFERENCES '+local(parent)+' (tenant,code) ON DELETE CASCADE ON UPDATE RESTRICT)');
      await query('CREATE TABLE '+tree+' (id INTEGER PRIMARY KEY, root_id INTEGER, CONSTRAINT '+prefix+
        '_fk_tree FOREIGN KEY (root_id) REFERENCES '+local(tree)+' (id) ON DELETE SET NULL ON UPDATE CASCADE)');
      await query('INSERT INTO '+parent+' VALUES (27,5)');
      await query('INSERT INTO '+child+' VALUES (1,27,5),(2,27,5)');
      expect((await tryFamily([family[0]])).kind).toBe('error');
      if(pg){
        // Creating a table also creates a composite array type. A later
        // table would reuse that type name even in a brand-new schema.
        const collision=structuredClone(family.slice(0,2));
        collision[0].target.table='_'+collision[1].target.table;
        const before=await tryFamily(collision);
        if(before.kind!=='preview')throw Error(JSON.stringify(before));
        const stopped=await apply(before.plan);
        expect(stopped.kind).toBe('error');
        expect(JSON.stringify(stopped)).toContain('数组类型');
        expect(await execute("SELECT to_regclass('"+newParent+"') AS existing")).toEqual([{existing:null}]);
      }
      const denied=await acquire();
      const order=[family[1],family[0],family[2]].map(p=>p.target.table);
      expect(denied.tables.map(t=>t.targetTable)).toEqual(order);
      const [p,c,root]=denied.tables.map(t=>t.steps[0]);
      expect(c.dependsOn).toEqual([p.id]);
      expect(root.dependsOn).toEqual([]);
      expect(c.sql).toContain(order[0]);
      expect(c.sql).toContain('ON DELETE CASCADE ON UPDATE RESTRICT');
      expect(c.sql).not.toContain(family[1].source.table);
      expect(root.sql).toContain('ON DELETE SET NULL ON UPDATE CASCADE');
      expect((await run({action:'apply',requestId:randomUUID(),token:denied.token,
        selected:[c.id],confirmTables:[order[1]]})).kind).toBe('error');
      const fresh=await acquire();
      const done=await apply(fresh);
      expect(done).toMatchObject({kind:'report',report:{steps:order.map(targetTable=>({targetTable,status:'applied'}))}});
      expect(JSON.stringify(done)).not.toMatch(/_fk_child|_from_|_fk_tree|CASCADE/);
      for(const table of [newParent,newChild,newTree])expect(await execute('SELECT * FROM '+table)).toEqual([]);
      if(done.kind!=='report')throw Error('Expected a creation receipt');
      const parentItem=mapped(family[1],['code','tenant']);
      {
        const receipt=done.report.reportToken;
        const both=[parentItem,mapped(family[0],['id','code','tenant'])];
        const parentRows=[{code:27,tenant:5}],childRows=[{id:1,code:27,tenant:5},{id:2,code:27,tenant:5}];
        // Narrow to one, then change the selection. The empty self-referencing
        // table must stay outside the batch and both previews stay read-only.
        const parentPreview={sourceTable:parentItem.source.table,targetTable:order[0],
          total:1,verifiedReferences:0,dependsOn:[],externalParents:[],sample:parentRows};
        expect(await fromReceipt(receipt,[parentItem])).toMatchObject({
          kind:'preview',preview:{tables:[parentPreview]},
        });
        const all=await fromReceipt(receipt,both);
        if(all.kind!=='preview')throw Error(JSON.stringify(all));
        expect(all.preview.tables).toMatchObject([parentPreview,{
          sourceTable:both[1].source.table,targetTable:order[1],total:2,
          dependsOn:[order[0]],externalParents:[],verifiedReferences:2,sample:childRows,
        }]);
        expect(all.preview.token).not.toBe(receipt);
        for(const table of [newParent,newChild,newTree])expect(await execute('SELECT * FROM '+table)).toEqual([]);
        const filled=await transferCreated({action:'apply',requestId:randomUUID(),token:all.preview.token,
          confirmTables:order.slice(0,2)});
        expect(filled).toMatchObject({kind:'report',report:{checks:both.map((item,i)=>({
          targetTable:item.target.table,status:'committed',mode:'append',scope:'table',verifiedRows:i+1,
        }))}});
        expect(await execute('SELECT * FROM '+newParent)).toEqual(parentRows);
        expect(await execute('SELECT * FROM '+newChild+' ORDER BY id')).toEqual(childRows);
        expect(await execute('SELECT * FROM '+newTree)).toEqual([]);
        expect(await query('SELECT * FROM '+parent)).toEqual(parentRows);
        expect(await query('SELECT * FROM '+child+' ORDER BY id')).toEqual(childRows);
        await execute('DELETE FROM '+newParent+' WHERE tenant=5');
        for(const table of [newParent,newChild])expect(await execute('SELECT * FROM '+table)).toEqual([]);
        // Empty again: a primary-key conflict cannot hide receipt replay.
        expect(await fromReceipt(receipt,both)).toMatchObject({kind:'error'});
      }
      // Distinguish a reversed composite reference, an absent FK, and the wrong action.
      await execute('INSERT INTO '+newParent+' VALUES (27,5)');
      await execute('INSERT INTO '+newChild+' VALUES (2,5,27)',false);
      await execute('INSERT INTO '+newChild+' VALUES (3,27,5)');
      await execute('UPDATE '+newParent+' SET code=33 WHERE tenant=5',false);
      expect(await execute('SELECT code FROM '+newParent)).toEqual([{code:27}]);
      expect(await execute('SELECT id FROM '+newChild)).toEqual([{id:3}]);
      await execute('DELETE FROM '+newParent+' WHERE tenant=5');
      expect(await execute('SELECT * FROM '+newChild)).toEqual([]);
      // InnoDB rejects a cascading update back into the same table. Compare
      // native behavior on both sides, including SET NULL after deletion.
      const cascade=pg||sqlite;
      await query('INSERT INTO '+tree+' VALUES (1,NULL),(2,1)');
      const original=await db.executeQuery('UPDATE '+tree+' SET id=3 WHERE id=1',database);
      expect(original.hasError).toBe(!cascade);
      await execute('INSERT INTO '+newTree+' VALUES (1,NULL),(2,1)');
      await execute('UPDATE '+newTree+' SET id=3 WHERE id=1',cascade);
      const id=cascade?3:1;
      const observed=await query('SELECT root_id FROM '+tree+' WHERE id=2');
      expect(observed).toEqual([{root_id:id}]);
      expect(await execute('SELECT root_id FROM '+newTree+' WHERE id=2')).toEqual(observed);
      await execute('DELETE FROM '+newTree+' WHERE id='+id);
      expect(await execute('SELECT * FROM '+newTree)).toEqual([{id:2,root_id:null}]);
      // Select the filtered child first. Approval follows the renamed target
      // dependency, but the filter, samples and receipt must stay with the child.
      {
        const jobs=new IoJobs(),batches=new TransferBatches(registry);
        let stopAtCommit=false;
        const sender=Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:(_topic:string,event:IoProgress)=>{
          if(stopAtCommit && event.phase==='commit')jobs.cancel(sender,event.requestId);
        }}) as unknown as WebContents;
        const transfer=(req:TransferBatchRequest)=>jobs.run(sender,req.requestId,job=>batches.run(sender,req,job,()=>{}));
        const items:TransferItem[]=family.slice(0,2).map(({source,target},i)=>({
          source,target,mode:'append' as const,
          mapping:(i?['code','tenant']:['id','code','tenant']).map(field=>({source:field,target:field})),
          ...(!i && {filter:{whereClause:'id = 1',totalRows:1,sortDirection:'ASC' as const}}),
        }));
        const [toChild,toParent]=items.map(i=>i.target.table);
        const review=()=>transfer({action:'preview',requestId:randomUUID(),items});
        const approve=(token:string,confirmTables:string[])=>transfer({action:'apply',requestId:randomUUID(),token,confirmTables});
        const parentRows=[{code:27,tenant:5}],childRows=[{id:1,code:27,tenant:5}];
        const parentCheck={sourceTable:items[1].source.table,targetTable:toParent,scope:'table',status:'committed',verifiedRows:1};
        const childCheck={sourceTable:items[0].source.table,targetTable:toChild,scope:'matching',status:'committed',verifiedRows:1};
        try {
          // Read leaves first across a 128-row stream boundary. Two roots
          // arrive in the source and the third exists only at the destination.
          await execute('DELETE FROM '+newTree+' WHERE id=2');
          const self=mapped(family[2],['id','root_id']);
          const chain={...self,source:{...self.source,table:prefix+'_from_chain'}};
          const skip={...chain,mode:'skip' as const,target:{...chain.target,table:prefix+'_to_chain'}};
          const fromChain=name(chain.source.table),toChain=targetName(skip.target.table);
          const rows=Array.from({length:134},(_,i)=>{
            const id=i+1;
            return {id,root_id:id===131||id===133?null:id===134?500:id+1};
          });
          const root={id:500,root_id:null},existing={id:2,root_id:null};
          const sample=rows.slice(0,5);
          const singles=new TableTransfers(registry);
          const direct=(req:TransferRequest)=>jobs.run(sender,req.requestId,job=>singles.run(sender,req,job));
          const previewSkip=()=>direct({...skip,action:'preview',requestId:randomUUID()});
          const applySkip=(token:string)=>direct({action:'apply',requestId:randomUUID(),token,confirmTable:skip.target.table});
          const previewChain=()=>transfer({action:'preview',requestId:randomUUID(),items:[items[1],chain]});
          const approveChain=(token:string)=>approve(token,[toParent,chain.target.table]);
          const read=(table:string)=>execute('SELECT * FROM '+table+' ORDER BY id');
          try {
            await query('CREATE TABLE '+fromChain+' (id INTEGER PRIMARY KEY, root_id INTEGER)');
            await query('INSERT INTO '+fromChain+' VALUES '+rows.map(r=>'('+r.id+','+(r.root_id??'NULL')+')').join(','));
            // Use a non-cascading destination for merge-capable connectors.
            await execute('CREATE TABLE '+toChain+' (id INTEGER PRIMARY KEY, root_id INTEGER, '+
              'FOREIGN KEY (root_id) REFERENCES '+local(toChain)+' (id))');
            await execute('INSERT INTO '+toChain+' VALUES (2,NULL)');
            await expect(previewSkip()).rejects.toThrow(/父键/);
            expect(await previewChain()).toMatchObject({kind:'error',message:expect.stringMatching(/父键/)});
            for(const table of [newTree,toChain])await execute('INSERT INTO '+table+' VALUES (500,NULL)');
            await query('UPDATE '+fromChain+' SET root_id=130 WHERE id=131');
            await expect(previewSkip()).rejects.toThrow(/循环/);
            expect(await previewChain()).toMatchObject({kind:'error',message:expect.stringMatching(/循环/)});
            expect(await read(newTree)).toEqual([root]);
            expect(await read(toChain)).toEqual([existing,root]);
            await query('UPDATE '+fromChain+' SET root_id=NULL WHERE id=131');

            // A vanished external root must stop even the unrelated first table.
            const stale=await previewChain();
            if(stale.kind!=='preview')throw Error(JSON.stringify(stale));
            await execute('DELETE FROM '+newTree+' WHERE id=500');
            expect(await approveChain(stale.preview.token)).toMatchObject({kind:'error',beforeWrite:true});
            for(const table of [newParent,newTree])expect(await execute('SELECT * FROM '+table)).toEqual([]);
            await execute('INSERT INTO '+newTree+' VALUES (500,NULL)');
            const batch=await previewChain();
            if(batch.kind!=='preview')throw Error(JSON.stringify(batch));
            expect(batch.preview.tables).toMatchObject([
              {targetTable:toParent,selfReference:false,verifiedReferences:0},
              {targetTable:chain.target.table,selfReference:true,verifiedReferences:132,dependsOn:[],externalParents:[],
                total:134,counts:{insert:134},sample},
            ]);
            expect(await approveChain(batch.preview.token)).toMatchObject({kind:'report',report:{checks:[
              parentCheck,{targetTable:chain.target.table,status:'committed',verifiedRows:134},
            ]}});
            expect(await read(newTree)).toEqual([...rows,root]);
            expect(await execute('SELECT * FROM '+newParent)).toEqual(parentRows);
            await execute('DELETE FROM '+newParent+' WHERE tenant=5');

            // Change a row beyond the sample to another valid parent. Applying
            // the old single-table review must leave both seed rows untouched.
            const old=(await previewSkip()).preview!;
            await query('UPDATE '+fromChain+' SET root_id=133 WHERE id=134');
            await expect(applySkip(old.token)).rejects.toThrow();
            expect(await read(toChain)).toEqual([existing,root]);
            await query('UPDATE '+fromChain+' SET root_id=500 WHERE id=134');
            const plan=(await previewSkip()).preview!;
            expect(plan).toMatchObject({selfReference:true,verifiedReferences:131,total:134,
              counts:{insert:133,skip:1},sample});
            expect(plan.decisions.map(d=>d.action)).toEqual(['insert','skip','insert','insert','insert']);
            expect(plan.decisions[1].before).toEqual(existing);
            expect(await applySkip(plan.token)).toMatchObject({success:true,rowCount:133});
            expect(await read(toChain)).toEqual([...rows.map(r=>r.id===2?existing:r),root]);
            expect(await query('SELECT * FROM '+fromChain+' ORDER BY id')).toEqual(rows);
          }finally{
            await execute('DROP TABLE IF EXISTS '+toChain);
            await query('DROP TABLE IF EXISTS '+fromChain);
          }
          await execute('DELETE FROM '+newTree+' WHERE id>0');
          expect(await read(newTree)).toEqual([]);

          // The target's unselected descendants participate in cycle checks.
          // Keep an unmapped field and an unrelated row through both merges.
          const staged={...self,source:{...self.source,table:prefix+'_from_nodes'},
            target:{...self.target,table:prefix+'_to_nodes'}};
          const fromNodes=name(staged.source.table),toNodes=targetName(staged.target.table);
          const previewNodes=(mode:'update'|'upsert')=>direct({...staged,mode,action:'preview',requestId:randomUUID()});
          const applyNodes=(token:string)=>direct({action:'apply',requestId:randomUUID(),token,confirmTable:staged.target.table});
          const firstNode={id:1,root_id:null,keep_note:'one'},secondNode={id:2,root_id:1,keep_note:'two'};
          const untouched={id:9,root_id:null,keep_note:'other'};
          try {
            await execute('CREATE TABLE '+toNodes+' (id INTEGER PRIMARY KEY, root_id INTEGER, keep_note VARCHAR(24), '+
              'FOREIGN KEY (root_id) REFERENCES '+local(toNodes)+' (id))');
            await execute("INSERT INTO "+toNodes+" VALUES (1,NULL,'one'),(2,1,'two'),(9,NULL,'other')");
            if(sqlite){
              // SQLite can match a text parameter to an integer primary key.
              // Treating those as separate graph nodes would hide the cycle.
              await query('CREATE TABLE '+fromNodes+' (id TEXT PRIMARY KEY NOT NULL, root_id INTEGER)');
              await query("INSERT INTO "+fromNodes+" VALUES ('1',2)");
              expect(await query('SELECT * FROM '+fromNodes)).toEqual([{id:'1',root_id:2}]);
              await expect(previewNodes('update')).rejects.toThrow(/类型|循环/);
              await query('DROP TABLE '+fromNodes);
            }
            await query('CREATE TABLE '+fromNodes+' (id INTEGER PRIMARY KEY, root_id INTEGER)');
            await query('INSERT INTO '+fromNodes+' VALUES (1,2)');
            await expect(previewNodes('update')).rejects.toThrow(/循环/);
            expect(await read(toNodes)).toEqual([firstNode,secondNode,untouched]);

            // Re-root at 2. The absent row 4 must not be inserted by update.
            await query('INSERT INTO '+fromNodes+' VALUES (2,NULL),(4,2)');
            const update=(await previewNodes('update')).preview!;
            expect(update).toMatchObject({selfReference:true,verifiedReferences:1,total:3,
              counts:{update:2,skip:1},sample:[{id:1,root_id:2},{id:2,root_id:null},{id:4,root_id:2}]});
            expect(await applyNodes(update.token)).toMatchObject({success:true,rowCount:2});
            const newRoot={...secondNode,root_id:null};
            expect(await read(toNodes)).toEqual([{...firstNode,root_id:2},newRoot,untouched]);

            // The immediate FK requires inserting 4, then 3, before updating
            // 1. The preview and before-images still follow source PK order.
            await query('INSERT INTO '+fromNodes+' VALUES (3,4)');
            await query('UPDATE '+fromNodes+' SET root_id=3 WHERE id=1');
            const upsert=(await previewNodes('upsert')).preview!;
            expect(upsert).toMatchObject({selfReference:true,verifiedReferences:3,total:4,
              counts:{update:1,insert:2,unchanged:1},sample:[
                {id:1,root_id:3},{id:2,root_id:null},{id:3,root_id:4},{id:4,root_id:2},
              ]});
            expect(upsert.decisions.map(d=>d.action)).toEqual(['update','unchanged','insert','insert']);
            expect(upsert.decisions[0].before).toEqual({id:1,root_id:2});
            expect(await applyNodes(upsert.token)).toMatchObject({success:true,rowCount:3});
            expect(await read(toNodes)).toEqual([{...firstNode,root_id:3},newRoot,
              {id:3,root_id:4,keep_note:null},{id:4,root_id:2,keep_note:null},untouched]);
          }finally{
            await execute('DROP TABLE IF EXISTS '+toNodes);
            await query('DROP TABLE IF EXISTS '+fromNodes);
          }

          // A and B reference each other in the catalog. Only a reference to
          // a key supplied by this batch requires waiting for the other table.
          const mutual=['a','b'].map(key=>({...self,source:{...self.source,table:prefix+'_from_pair_'+key},
            target:{...self.target,table:prefix+'_to_pair_'+key}}));
          const [fromA,fromB]=mutual.map(item=>name(item.source.table));
          const [a,b]=mutual.map(item=>item.target.table);
          const [toA,toB]=[a,b].map(targetName);
          const pairFk=prefix+'_pair_fk';
          const pairPreview=()=>transfer({action:'preview',requestId:randomUUID(),items:mutual});
          const commitPair=async(token:string,order:string[])=>{
            expect(await approve(token,order)).toMatchObject({kind:'report',report:{checks:
              order.map(targetTable=>({targetTable,status:'committed',verifiedRows:1}))}});
          };
          let linked=false;
          try {
            for(const table of [fromA,fromB])await query('CREATE TABLE '+table+' (id INTEGER PRIMARY KEY, root_id INTEGER)');
            await execute('CREATE TABLE '+toA+' (id INTEGER PRIMARY KEY, root_id INTEGER'+
              (sqlite?' REFERENCES '+local(toB)+' (id)':'')+')');
            await execute('CREATE TABLE '+toB+' (id INTEGER PRIMARY KEY, root_id INTEGER, '+
              'FOREIGN KEY (root_id) REFERENCES '+local(toA)+' (id))');
            if(!sqlite)await execute('ALTER TABLE '+toA+' ADD CONSTRAINT '+pairFk+
              ' FOREIGN KEY (root_id) REFERENCES '+toB+' (id)');
            linked=true;
            await query('INSERT INTO '+fromA+' VALUES (11,21)');
            await query('INSERT INTO '+fromB+' VALUES (21,11)');
            expect(await pairPreview()).toMatchObject({kind:'error',message:expect.stringMatching(/循环/)});
            for(const table of [toA,toB])expect(await read(table)).toEqual([]);

            // Breaking one link makes B ready first, despite selecting A first.
            await query('UPDATE '+fromB+' SET root_id=NULL WHERE id=21');
            const reverse=await pairPreview();
            if(reverse.kind!=='preview')throw Error(JSON.stringify(reverse));
            expect(reverse.preview.tables).toMatchObject([
              {targetTable:b,dependsOn:[],satisfiedParents:[a],externalParents:[],verifiedReferences:0},
              {targetTable:a,dependsOn:[b],satisfiedParents:[],externalParents:[],verifiedReferences:1},
            ]);
            await expect(approve(reverse.preview.token,[a,b])).rejects.toThrow(/顺序/);
            await commitPair(reverse.preview.token,[b,a]);
            const aRow={id:11,root_id:21},bRow={id:21,root_id:null};
            expect(await read(toA)).toEqual([aRow]);
            expect(await read(toB)).toEqual([bRow]);

            // Both referenced keys now exist outside the incoming rows.
            // Neither table has to wait, and the original order is stable.
            await query('UPDATE '+fromA+' SET id=12 WHERE id=11');
            await query('UPDATE '+fromB+' SET id=22,root_id=11 WHERE id=21');
            const ready=await pairPreview();
            if(ready.kind!=='preview')throw Error(JSON.stringify(ready));
            expect(ready.preview.tables).toMatchObject([
              {targetTable:a,dependsOn:[],satisfiedParents:[b],externalParents:[],verifiedReferences:1},
              {targetTable:b,dependsOn:[],satisfiedParents:[a],externalParents:[],verifiedReferences:1},
            ]);
            await commitPair(ready.preview.token,[a,b]);
            expect(await read(toA)).toEqual([aRow,{id:12,root_id:21}]);
            expect(await read(toB)).toEqual([bRow,{id:22,root_id:11}]);
          }finally{
            if(linked){
              if(sqlite)await execute('UPDATE '+toA+' SET root_id=NULL WHERE root_id IS NOT NULL');
              else await execute('ALTER TABLE '+toA+' DROP '+(pg?'CONSTRAINT ':'FOREIGN KEY ')+pairFk);
            }
            for(const table of [toB,toA])await execute('DROP TABLE IF EXISTS '+table);
            for(const table of [fromA,fromB])await query('DROP TABLE IF EXISTS '+table);
          }
          // Both components appear in the selected parents, but in different
          // rows. Neither source FK validity nor column-wise membership suffices.
          await query('INSERT INTO '+parent+' VALUES (28,5),(27,6)');
          const {filter:_,...allChild}=items[0];
          const subset=()=>transfer({action:'preview',requestId:randomUUID(),items:[
            {...items[1],filter:{whereClause:'code = 28 OR tenant = 6',totalRows:2,sortDirection:'ASC'}},allChild,
          ]});
          const orphan=await subset();
          expect(orphan).toMatchObject({kind:'error',message:expect.stringContaining('父键')});
          expect(JSON.stringify(orphan)).not.toMatch(/\b(?:27|5)\b/);
          for(const table of [newParent,newChild])expect(await execute('SELECT * FROM '+table)).toEqual([]);

          // The omitted pair can instead come from the destination. Both
          // children reference it, so count two checks even with a single key.
          await execute('INSERT INTO '+newParent+' VALUES (27,5)');
          const mixed=await subset();
          if(mixed.kind!=='preview')throw Error(JSON.stringify(mixed));
          expect(mixed.preview.tables).toMatchObject([
            {targetTable:toParent,total:2,verifiedReferences:0},
            {targetTable:toChild,total:2,dependsOn:[toParent],verifiedReferences:2},
          ]);
          expect(await approve(mixed.preview.token,[toParent,toChild])).toMatchObject({kind:'report',report:{checks:[
            {...parentCheck,scope:'matching',verifiedRows:2},{...childCheck,scope:'table',verifiedRows:2},
          ]}});
          expect(await execute('SELECT * FROM '+newParent+' ORDER BY tenant,code')).toEqual([
            ...parentRows,{code:28,tenant:5},{code:27,tenant:6},
          ]);
          expect(await execute('SELECT * FROM '+newChild+' ORDER BY id')).toEqual([...childRows,{id:2,code:27,tenant:5}]);
          await execute('DELETE FROM '+newParent+' WHERE code=28 OR tenant=6');
          await query('DELETE FROM '+parent+' WHERE code=28 OR tenant=6');
          await execute('DELETE FROM '+newChild+' WHERE tenant=5');
          // The tree has a source-only FK. Its independent destination would
          // commit first if the external parent were rechecked table by table.
          const free={...self,target:{...self.target,table:prefix+'_free'}};
          const freeTable=targetName(free.target.table);
          const optional=mapped({mode:'create',source:{...scope,table:prefix+'_from_optional'},
            target:{...family[0].target,table:prefix+'_to_optional'}},['id','code','tenant']);
          const fromOptional=name(optional.source.table),toOptional=targetName(optional.target.table);
          try {
            await execute('CREATE TABLE '+freeTable+' (id INTEGER PRIMARY KEY, root_id INTEGER)');
            const outside=()=>transfer({action:'preview',requestId:randomUUID(),items:[free,allChild]});
            const ready=await outside();
            if(ready.kind!=='preview')throw Error(JSON.stringify(ready));
            expect(ready.preview.tables).toMatchObject([
              {targetTable:free.target.table,externalParents:[],verifiedReferences:0,counts:{insert:2}},
              {targetTable:toChild,externalParents:[reference],verifiedReferences:2,counts:{insert:2}},
            ]);
            await execute('DELETE FROM '+newParent+' WHERE tenant=5');
            const stale=()=>approve(ready.preview.token,[free.target.table,toChild]);
            expect(await stale()).toMatchObject({kind:'error',beforeWrite:true});
            await expect(stale()).rejects.toThrow(/失效/);
            expect(await outside()).toMatchObject({kind:'error',message:expect.stringContaining('父键')});
            for(const table of [freeTable,newChild,newParent])expect(await execute('SELECT * FROM '+table)).toEqual([]);
            if(pg){
              // A plain SELECT sees inherited rows, but REFERENCES only
              // accepts keys physically present in this unpartitioned parent.
              const inherited=targetName(prefix+'_inherited');
              try {
                await execute('CREATE TABLE '+inherited+' () INHERITS ('+newParent+')');
                await execute('INSERT INTO '+inherited+' VALUES (27,5)');
                expect(await execute('SELECT * FROM '+newParent)).toEqual(parentRows);
                expect(await execute('SELECT * FROM ONLY '+newParent)).toEqual([]);
                await execute('INSERT INTO '+newChild+' VALUES (1,27,5)',false);
                expect(await outside()).toMatchObject({kind:'error',message:expect.stringMatching(/父键/)});
                for(const table of [freeTable,newChild])expect(await execute('SELECT * FROM '+table)).toEqual([]);
              }finally{
                await execute('DROP TABLE IF EXISTS '+inherited);
              }
            }

            // The source has no constraint. A skipped row may carry a dangling
            // value, and a partial NULL satisfies the target's MATCH SIMPLE FK.
            await execute('INSERT INTO '+newParent+' VALUES (27,5)');
            if(sqlite) {
              // Parent DDL declares code before tenant, but its PK is (tenant,code).
              // REFERENCES may omit that list and use a different ASCII case.
              const target={...allChild.target,table:prefix+'_implicit'};
              const implicit=targetName(target.table);
              const inspect=()=>transfer({action:'preview',requestId:randomUUID(),items:[free,{...allChild,target}]});
              try {
                await execute('CREATE TABLE '+implicit+' (id INTEGER PRIMARY KEY, code INTEGER, tenant INTEGER, '+
                  'FOREIGN KEY (tenant,code) REFERENCES '+local(newParent).toUpperCase()+')');
                expect(await inspect()).toMatchObject({kind:'preview',preview:{tables:[
                  {verifiedReferences:0},{targetTable:target.table,verifiedReferences:2},
                ]}});
                await execute('DROP TABLE '+implicit);
                await execute('CREATE TABLE '+implicit+' (id INTEGER PRIMARY KEY, code INTEGER, tenant INTEGER, '+
                  'FOREIGN KEY (code,tenant) REFERENCES '+local(newParent)+')');
                expect(await inspect()).toMatchObject({kind:'error',message:expect.stringContaining('父键')});
                expect(await execute('SELECT * FROM '+implicit)).toEqual([]);
              } finally {await execute('DROP TABLE IF EXISTS '+implicit);}
            }
            await query('CREATE TABLE '+fromOptional+' (id INTEGER PRIMARY KEY, code INTEGER, tenant INTEGER)');
            await execute('CREATE TABLE '+toOptional+' (id INTEGER PRIMARY KEY, code INTEGER, tenant INTEGER, '+
              'FOREIGN KEY (tenant,code) REFERENCES '+local(newParent)+' (tenant,code))');
            await query('INSERT INTO '+fromOptional+' VALUES (1,79132451,5),(2,NULL,5),(3,27,5),(4,27,5)');
            await execute('INSERT INTO '+toOptional+' VALUES (1,27,5),(3,27,5),(4,NULL,5)');
            const merge=(mode:'skip'|'update')=>transfer({action:'preview',requestId:randomUUID(),
              items:[free,{...optional,mode}]});
            expect(await merge('skip')).toMatchObject({kind:'preview',preview:{tables:[
              {targetTable:free.target.table,verifiedReferences:0},
              {targetTable:optional.target.table,verifiedReferences:0,counts:{insert:1,skip:3}},
            ]}});
            const invalid=await merge('update');
            expect(invalid).toMatchObject({kind:'error',message:expect.stringContaining('父键')});
            expect(JSON.stringify(invalid)).not.toContain('79132451');
            await query('UPDATE '+fromOptional+' SET code=27 WHERE id=1');
            if(pg){
              const generated={...optional.target,table:prefix+'_generated'};
              const full={...optional.target,table:prefix+'_full'};
              const generatedTable=targetName(generated.table),fullTable=targetName(full.table);
              const inspect=(item:TransferItem)=>transfer({action:'preview',requestId:randomUUID(),items:[free,item]});
              try {
                // The mapped source key is valid. Omitting tenant causes the
                // destination to generate a different, non-null key on INSERT.
                await execute('CREATE TABLE '+generatedTable+' (id INTEGER PRIMARY KEY, code INTEGER, '+
                  'tenant INTEGER GENERATED ALWAYS AS (code + 1) STORED, '+
                  'FOREIGN KEY (tenant,code) REFERENCES '+newParent+' (tenant,code))');
                await execute('INSERT INTO '+generatedTable+' (id,code) VALUES (1,27)',false);
                const mapping=allChild.mapping.map(m=>m.target==='tenant'?{...m,target:null}:m);
                expect(await inspect({...allChild,target:generated,mapping}))
                  .toMatchObject({kind:'error',message:expect.stringMatching(/父键/)});

                // All complete tuples match. Only the second optional row
                // contains a partial NULL, which MATCH FULL rejects.
                await execute('CREATE TABLE '+fullTable+' (id INTEGER PRIMARY KEY, code INTEGER, tenant INTEGER, '+
                  'FOREIGN KEY (tenant,code) REFERENCES '+newParent+' (tenant,code) MATCH FULL)');
                await execute('INSERT INTO '+fullTable+' VALUES (2,NULL,5)',false);
                expect(await inspect({...allChild,target:full})).toMatchObject({kind:'preview',preview:{tables:[
                  {targetTable:free.target.table,verifiedReferences:0},{targetTable:full.table,verifiedReferences:2},
                ]}});
                expect(await inspect({...optional,target:full}))
                  .toMatchObject({kind:'error',message:expect.stringMatching(/父键/)});
                for(const table of [freeTable,generatedTable,fullTable])expect(await execute('SELECT * FROM '+table)).toEqual([]);
              }finally{
                await execute('DROP TABLE IF EXISTS '+generatedTable);
                await execute('DROP TABLE IF EXISTS '+fullTable);
              }
            }
            const update=await merge('update');
            if(update.kind!=='preview')throw Error(JSON.stringify(update));
            expect(update.preview.tables).toMatchObject([
              {targetTable:free.target.table,verifiedReferences:0},
              {targetTable:optional.target.table,verifiedReferences:1,counts:{update:1,skip:1,unchanged:2}},
            ]);
            expect(await approve(update.preview.token,[free.target.table,optional.target.table]))
              .toMatchObject({kind:'report',report:{checks:[
                {status:'committed',verifiedRows:2},{status:'committed',verifiedRows:1},
              ]}});
            expect(await execute('SELECT * FROM '+toOptional+' WHERE id=4')).toEqual([{id:4,code:27,tenant:5}]);
          }finally{
            await execute('DROP TABLE IF EXISTS '+freeTable);
            await execute('DROP TABLE IF EXISTS '+toOptional);
            await query('DROP TABLE IF EXISTS '+fromOptional);
          }
          await execute('DELETE FROM '+newParent+' WHERE tenant=5');
          const check=await review();
          if(check.kind!=='preview')throw Error(JSON.stringify(check));
          expect(check.preview.tables).toMatchObject([
            {sourceTable:items[1].source.table,targetTable:toParent,dependsOn:[],externalParents:[],
              total:1,verifiedReferences:0,counts:{insert:1},sample:parentRows},
            {sourceTable:items[0].source.table,targetTable:toChild,dependsOn:[toParent],externalParents:[],
              total:1,verifiedReferences:1,counts:{insert:1},sample:childRows},
          ]);
          await expect(approve(check.preview.token,[toChild,toParent])).rejects.toThrow(/确认/);
          for(const table of [newParent,newChild])expect(await execute('SELECT * FROM '+table)).toEqual([]);
          const fill=await approve(check.preview.token,[toParent,toChild]);
          expect(fill).toMatchObject({kind:'report',report:{checks:[parentCheck,childCheck]}});
          expect(await execute('SELECT * FROM '+newParent)).toEqual(parentRows);
          expect(await execute('SELECT * FROM '+newChild)).toEqual(childRows);

          // Repeat with a stop during the first commit. The retry must treat
          // the populated parent as external and never append it a second time.
          await execute('DELETE FROM '+newParent+' WHERE tenant=5');
          expect(await execute('SELECT * FROM '+newChild)).toEqual([]);
          const second=await review();
          if(second.kind!=='preview')throw Error(JSON.stringify(second));
          stopAtCommit=true;
          const stopped=await approve(second.preview.token,[toParent,toChild]);
          stopAtCommit=false;
          if(stopped.kind!=='report')throw Error(JSON.stringify(stopped));
          expect(stopped.report.checks).toMatchObject([parentCheck,{...childCheck,status:'not-run',verifiedRows:null}]);
          expect(await execute('SELECT * FROM '+newParent)).toEqual(parentRows);
          expect(await execute('SELECT * FROM '+newChild)).toEqual([]);
          const retry=await transfer({action:'retry',requestId:randomUUID(),reportToken:stopped.report.reportToken});
          if(retry.kind!=='preview')throw Error(JSON.stringify(retry));
          expect(retry.preview.tables).toMatchObject([{
            sourceTable:items[0].source.table,targetTable:toChild,dependsOn:[],externalParents:[reference],
            total:1,verifiedReferences:1,counts:{insert:1},sample:childRows,
          }]);
          expect(await approve(retry.preview.token,[toChild])).toMatchObject({kind:'report',report:{checks:[childCheck]}});
          expect(await execute('SELECT * FROM '+newParent)).toEqual(parentRows);
          expect(await execute('SELECT * FROM '+newChild)).toEqual(childRows);
        }finally{sender.emit('destroyed');}
      }
      expect(await query('SELECT * FROM '+child+' ORDER BY id')).toEqual([{id:1,code:27,tenant:5},{id:2,code:27,tenant:5}]);
      expect(await query('SELECT * FROM '+parent)).toEqual([{code:27,tenant:5}]);

      // A second deployment shares a populated parent. The first new FK must
      // not invalidate its sibling, and an old review must not survive ALTER.
      const additional:SchemaPair[]=['a','b'].map(id=>({mode:'create',
        source:{...scope,table:prefix+'_extra_'+id},
        target:{...family[0].target,table:prefix+'_resumed_'+id}}));
      const bound:SchemaPair={...family[1],mode:'reference'};
      const childNames=additional.map(p=>p.target.table);
      const resume=async()=>{
        const result=await tryFamily([...additional,bound]);
        if(result.kind!=='preview')throw Error(JSON.stringify(result));
        expect(result.plan.tables).toMatchObject([
          ...childNames.map(targetTable=>({targetTable,existingParents:[bound.target.table],steps:[{dependsOn:[]}]})),
          {mode:'reference',targetTable:bound.target.table,steps:[],blocked:[]},
        ]);
        return {action:'apply' as const,token:result.plan.token,requestId:randomUUID(),
          selected:result.plan.tables.slice(0,2).map(t=>t.steps[0].id),confirmTables:childNames};
      };
      try {
        for(const [i,pair] of additional.entries()){
          await query('CREATE TABLE '+name(pair.source.table)+' (id INTEGER PRIMARY KEY, tenant INTEGER NOT NULL, code INTEGER NOT NULL, '+
            'CONSTRAINT '+prefix+'_extra_fk_'+i+' FOREIGN KEY (tenant,code) REFERENCES '+local(parent)+' (tenant,code) ON DELETE RESTRICT)');
          await query('INSERT INTO '+name(pair.source.table)+' VALUES (12,5,27)');
        }
        expect((await tryFamily(additional)).kind).toBe('error');
        const old=await resume();
        await execute('ALTER TABLE '+newParent+' ADD COLUMN other INTEGER');
        expect((await run(old)).kind).toBe('error');
        const next=await resume();
        const outcome=await run(next);
        expect(outcome).toMatchObject({kind:'report',report:{steps:childNames.map(targetTable=>({
          targetTable,existingParents:[bound.target.table],status:'applied',
        }))}});
        expect((await run(next)).kind).toBe('error');
        if(outcome.kind!=='report')throw Error('Expected a creation receipt');
        const items=additional.map(pair=>mapped(pair,['id','tenant','code']));
        const receipt=outcome.report.reportToken;
        expect(await fromReceipt(receipt,[parentItem])).toMatchObject({kind:'error'});
        const onlyChild=await fromReceipt(receipt,[items[1]]);
        if(onlyChild.kind!=='preview')throw Error(JSON.stringify(onlyChild));
        expect(onlyChild.preview.tables).toMatchObject([{
          sourceTable:items[1].source.table,targetTable:childNames[1],total:1,
          dependsOn:[],externalParents:[reference],verifiedReferences:1,sample:[{id:12,tenant:5,code:27}],
        }]);
        expect(await execute('SELECT * FROM '+newParent)).toEqual([{code:27,tenant:5,other:null}]);
        for(const id of childNames){
          const table=targetName(id);
          expect(await execute('SELECT * FROM '+table)).toEqual([]);
          await execute('INSERT INTO '+table+' VALUES (11,27,5)',false);
          await execute('INSERT INTO '+table+' VALUES (11,5,27)');
          expect(await execute('SELECT * FROM '+table)).toEqual([{id:11,tenant:5,code:27}]);
        }
        await execute('DELETE FROM '+newParent+' WHERE tenant=5',false);
        expect(await execute('SELECT * FROM '+newParent)).toEqual([{code:27,tenant:5,other:null}]);
        expect(await execute('SELECT * FROM '+newChild)).toEqual([{id:1,code:27,tenant:5}]);

        // Recreate only the last disposable target without its FK, preserving
        // the columns, primary key and existing row. Neither table may receive
        // new rows under the old approval, even though the first is unchanged.
        const jobs=new IoJobs(), batches=new TransferBatches(registry);
        const transfer=(req:TransferBatchRequest)=>jobs.run(owner,req.requestId,job=>batches.run(owner,req,job,()=>{}));
        const review=()=>transfer({action:'preview',requestId:randomUUID(),items});
        const approved=await review();
        if(approved.kind!=='preview')throw Error(JSON.stringify(approved));
        expect(approved.preview.tables).toMatchObject(childNames.map(targetTable=>({
          targetTable,dependsOn:[],externalParents:[reference],verifiedReferences:1,counts:{insert:1},
        })));
        const last=targetName(childNames[1]);
        const inspect=()=>fkAdapter.getTableStructure(fkDatabase,childNames[1],items[1].target.schema);
        const before=await inspect();
        expect(before.foreignKeys).toHaveLength(2);
        await execute('DROP TABLE '+last);
        await execute('CREATE TABLE '+last+' (id INTEGER PRIMARY KEY, tenant INTEGER NOT NULL, code INTEGER NOT NULL)');
        await execute('INSERT INTO '+last+' VALUES (11,5,27)');
        expect(await inspect()).toMatchObject({columns:before.columns,foreignKeys:[]});
        const submit=()=>transfer({action:'apply',requestId:randomUUID(),token:approved.preview.token,confirmTables:childNames});
        expect(await submit()).toMatchObject({kind:'error',beforeWrite:true});
        await expect(submit()).rejects.toThrow(/失效/);
        for(const table of childNames){
          expect(await execute('SELECT * FROM '+targetName(table))).toEqual([{id:11,tenant:5,code:27}]);
        }
        // Both source FKs are still present. Only the remaining target FK matters.
        expect(await review()).toMatchObject({kind:'preview',preview:{tables:[
          {targetTable:childNames[0],dependsOn:[],externalParents:[reference],verifiedReferences:1},
          {targetTable:childNames[1],dependsOn:[],externalParents:[],verifiedReferences:0},
        ]}});
      }finally{
        for(const pair of additional){
          await execute('DROP TABLE IF EXISTS '+targetName(pair.target.table));
          await query('DROP TABLE IF EXISTS '+name(pair.source.table));
        }
      }
    }finally{
      for(const t of [newChild,newTree,newParent])await execute('DROP TABLE IF EXISTS '+t);
      for(const t of [child,tree,parent])await query('DROP TABLE IF EXISTS '+t);
    }
  } finally {
    owner.emit('destroyed');
    for (const table of [dst1, dst2, dst3, ...(pg || sqlite ? [guardTable] : [])]) {
      await targetQuery('DROP TABLE IF EXISTS ' + table);
    }
    if (pg) await targetQuery('DROP SCHEMA ' + schema);
    for (const table of [src1, src2, src3, name(bad.table)]) {
      await query('DROP TABLE IF EXISTS ' + table);
    }
  }
}
