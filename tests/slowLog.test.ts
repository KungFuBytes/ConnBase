import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import mysql from 'mysql2/promise';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readSlowLog, validateSlowLogRequest } from '../plugins/workbenches/data/src/main/tools/slowLog';

let dir: string, path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'connbase-slow-'));
  path = join(dir, 'private.log');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const mysqlEntry = (sql: string, seconds = '0.123456') => [
  '# Time: 2026-12-28T15:00:00.000000Z', '# User@Host: private[private] @ private [127.0.0.1]',
  '# Query_time: ' + seconds + '  Lock_time: 0.002000 Rows_sent: 3 Rows_examined: 12',
  'use private;', 'SET timestamp=1700000000;', sql,
].join('\r\n');
const from = Date.UTC(2026,11,28,15);
const range = {from, to:from+1000};
const timedMysql = (time: string, seconds: string) =>
  mysqlEntry("SELECT * FROM private WHERE n='private';",seconds).replace('2026-12-28T15:00:00.000000Z',time);

it('requires an explicit whole-file or bounded half-open window, never a path or SQL', async () => {
  const req = { requestId:'fixture-2',format:'mysql',window:null };
  expect(() => validateSlowLogRequest(req)).not.toThrow();
  expect(() => validateSlowLogRequest({requestId:req.requestId,format:req.format})).toThrow();
  for (const window of [{from:0,to:1800000},{from:253402300799998,to:253402300799999}]) {
    expect(() => validateSlowLogRequest({...req,window})).not.toThrow();
  }
  for (const patch of [{ path },{ sql:'SELECT 1' },{ format:'csv' },{ requestId:'' },{ requestId:path }]) {
    expect(() => validateSlowLogRequest({...req, ...patch})).toThrow();
  }
  for (const window of [
    undefined, false, [], [0,1], {from:0}, {from:0,to:1,path}, {from:'0',to:1}, {from:0.1,to:1}, {from:0,to:NaN},
    {from:0,to:Infinity}, {from:-1,to:1}, {from:1,to:1}, {from:1,to:0}, {from:0,to:1800001},
    {from:253402300799999,to:253402300800000}, Object.create({from:0,to:1}),
  ]) {
    expect(() => validateSlowLogRequest({...req,window})).toThrow(/范围/);
    await expect(readSlowLog(path,'mysql',window as never)).rejects.toThrow(/范围/);
  }
});

it('filters complete MySQL records before aggregating, keeping file order and precise half-open endpoints', async () => {
  const lines = [
    timedMysql('2026-12-28T14:59:59.999999Z','8'),
    timedMysql('2026-12-29T00:00:00.999999+09:00','1'),
    timedMysql('2026-12-28T15:00:00.000000Z','2'),
    timedMysql('2026-12-28T15:00:01Z','7'),
    timedMysql('2026-12-28T15:00:00','9'),
  ];
  await writeFile(path, lines.join('\n'));
  const window = {...range};
  const report = await readSlowLog(path,'mysql',window,()=>{window.from=0;});
  expect(report).toMatchObject({window:range,count:2,outsideWindow:2,unknownTime:1,totalMs:3000});
  expect(report.groups).toMatchObject([{
    count:2,firstLine:9,firstAt:from+999,slowestLine:15,slowestAt:from,maxMs:2000,totalMs:3000,
    sent:6,examined:24,lockMs:4,
  }]);
  const whole = await readSlowLog(path,'mysql',null);
  expect(whole).toMatchObject({window:null,count:5,outsideWindow:0,unknownTime:1,totalMs:27000});
  expect(whole.groups).toMatchObject([{count:5,firstLine:3,firstAt:from-1,slowestLine:27,slowestAt:null}]);
  expect(JSON.stringify(report)).not.toMatch(/private|1700000000|127\.0\.0\.1/);
});

it('does not reuse MySQL timestamps from damaged headers, other records, SQL or SET timestamp', async () => {
  const noTime = mysqlEntry('SELECT 7;').split('\r\n').slice(1).join('\n');
  const header = '# Time: 2026-12-28T15:00:00Z';
  const fake = "SELECT 'x;\n" + header + "\n# Query_time: 1 Lock_time: 0 Rows_sent: 0 Rows_examined: 1\ny';";
  await writeFile(path, [
    mysqlEntry(fake,'1'), noTime,
    header, 'unrelated', noTime,
    header, 'header, Version: test started with:', noTime.split('\n').slice(1).join('\n'),
    header, '# User@Host: private', noTime,
    header, '# Query_time: broken', noTime,
    header, '\0', noTime,
  ].join('\n'));
  expect(await readSlowLog(path,'mysql',range)).toMatchObject({
    count:1,unknownTime:6,outsideWindow:0,totalMs:1000,issues:{metrics:1,encoding:1},
  });
});

it('groups literal variants, drops names, comments and credentials, and keeps evidence lines and units', async () => {
  const bytes = [
    'private header',
    mysqlEntry("SELECT * FROM private.people WHERE name='private-1' AND age=12;"),
    mysqlEntry("select /* private */ * FROM private.people\nWHERE name='private-2' AND age=13;", '1.50'),
    mysqlEntry("SELECT * FROM private.other WHERE name='private-2' AND age=13;"),
    mysqlEntry("SELECT 'private';", 'invalid'),
    mysqlEntry("SELECT 'truncated"),
  ].join('\n');
  await writeFile(path, bytes);
  const report = await readSlowLog(path,'mysql',null);
  expect(report.count).toBe(3);
  expect(report.groups).toHaveLength(2);
  expect(report.groups[0]).toMatchObject({
    operation:'SELECT',count:2,firstLine:4,slowestLine:10,maxMs:1500,lockMs:4,sent:6,examined:24,
  });
  expect(report.groups[0].totalMs).toBeCloseTo(1623.456);
  expect(report.issues).toMatchObject({metrics:1,statement:1});
  expect(JSON.stringify(report)).not.toMatch(/private|people|other|1700000000|127\.0\.0\.1|age/);
  expect(await readFile(path,'utf8')).toBe(bytes);
});

it('uses only the PostgreSQL text prefix or the top-level JSON timestamp, with explicit UTC offsets', async () => {
  const message = "duration: 2 ms statement: SELECT 'private'";
  await writeFile(path, [
    '2026-12-28 15:00:00.12 UTC [81] LOG: '+message,
    '2026-12-28 09:30:00.999 -0530 [83] LOG: duration: 5 ms execute one: SELECT 1',
    '2026-12-28 23:00:00.000 +08 LOG: '+message,
    JSON.stringify({timestamp:'2026-12-28T14:59:59.999Z',message}),
    JSON.stringify({timestamp:'2026-12-28 15:00:00.043 UTC',message:"duration: 6 ms statement: SELECT 'private'"}),
    JSON.stringify({timestamp:'2026-12-29T00:00:01+09:00',message}),
    JSON.stringify({detail:{timestamp:'2026-12-28T15:00:00Z'},message}),
    'LOG: duration: 4 ms statement: SELECT 1 -- 2026-12-28 15:00:00 UTC',
    '\t2026-12-28 15:00:00 UTC LOG: '+message,
    '2026-12-28 15:00:00 UTC DETAIL: LOG: '+message,
    '2026-12-28 15:00:00 UTC LOG: duration: 2 ms',
  ].join('\n'));
  const result = await readSlowLog(path,'postgresql',range);
  expect(result).toMatchObject({
    count:4,totalMs:15,unknownTime:2,outsideWindow:2,timingOnlyMs:2,issues:{timing:1},
    groups:[{count:4,maxMs:6,firstLine:1,firstAt:from+120,slowestLine:5,slowestAt:from+43}],
  });
  expect(JSON.stringify(result)).not.toMatch(/private|timestamp|detail/);
});

it('refuses ambiguous time zones and invalid calendar dates without dropping valid whole-file statements', async () => {
  const times = [
    null, false, 0, {}, '2026-12-28','2026-12-28 15:00:00','2026-12-28 15:00:00 CST',
    '2026-02-29T15:00:00Z','2026-01-32T15:00:00Z','2026-13-01T15:00:00Z','2026-12-28T24:00:00Z',
    '2026-12-28T14:60:00Z','2026-12-28T14:59:60Z','2026-12-28T15:00:00+14:01','2026-12-28T15:00:00-0860',
    '2026-12-28T15:00:00Z extra','2026-12-28T15:00:00.1234567890Z',
    '1969-12-31T23:59:59Z','9999-12-31T23:59:59-01:00',
  ];
  const record = (timestamp:unknown) => JSON.stringify({timestamp,message:'duration: 1 ms statement: SELECT 1'});
  await writeFile(path,[...times.map(record),record('1970-01-01T00:00:00.000001Z'),
    record('2024-02-29T15:00:00Z')].join('\n'));
  expect(await readSlowLog(path,'postgresql',null)).toMatchObject({
    count:times.length+2,unknownTime:times.length,outsideWindow:0,groups:[{firstAt:null,slowestAt:null}],
  });
  expect(await readSlowLog(path,'postgresql',{from:0,to:1})).toMatchObject({
    count:1,unknownTime:times.length,outsideWindow:1,groups:[{firstAt:0,slowestAt:0}],
  });
});

it('reads PostgreSQL duration statements, prepared execution and JSON while excluding bind, parse and DETAIL', async () => {
  const lines = [
    '2026-12-28 UTC [72] private LOG:  duration: 12.003 ms  statement: SELECT $q$private$q$',
    '\tFROM private WHERE num = 1',
    'LOG: duration: 4.200 ms execute <unnamed>: SELECT $1 FROM private WHERE num = $2',
    'DETAIL: parameters: $1 = private',
    JSON.stringify({message:"duration: 15.1 ms  statement: SELECT 'private' FROM private WHERE num = 2", user:'private'}),
    'LOG: duration: 1.000 ms bind <unnamed>: SELECT $1',
    'LOG: duration: 2 ms parse <unnamed>: SELECT $1',
    'LOG: duration: 30 ms',
    'LOG: duration: NaN ms  statement: SELECT 1',
    '{"message":',
  ];
  await writeFile(path, lines.join('\n'));
  const report = await readSlowLog(path,'postgresql',null);
  expect(report.count).toBe(3);
  expect(report.groups).toHaveLength(1);
  expect(report.groups[0]).toMatchObject({count:3,slowestLine:5,firstLine:1,maxMs:15.1});
  expect(report.groups[0].lockMs).toBeUndefined();
  expect(report.issues).toMatchObject({timing:1,metrics:1,json:1});
  expect(report.timingOnlyMs).toBe(30);
  expect(JSON.stringify(report)).not.toMatch(/private|num|unnamed/);
});

it('keeps log-like text inside MySQL multiline literals, comments and quoted identifiers in the original record', async () => {
  const fake = '# Query_time: 500 Lock_time: 0 Rows_sent: 1 Rows_examined: 1';
  const records = [
    mysqlEntry("SELECT 'private;\n" + fake + "\nSELECT 1; -- ';", '1'),
    mysqlEntry("SELECT \"private;\n# Time: 2026-12-28\n# User@Host: private\n" + fake + "\nprivate\";", '2'),
    mysqlEntry("SELECT /* private;\n" + fake + "\n*/ 1;", '3'),
    mysqlEntry("SELECT 1\n" + fake + "\nFROM private;", '4'),
    mysqlEntry("SELECT `private;\n" + fake + "\ncolumn` FROM private;", '5'),
    mysqlEntry("SELECT ', Version: private started with:';", '6'),
    mysqlEntry("SELECT 2;", '7'),
  ];
  await writeFile(path,records.join('\n'));
  const result = await readSlowLog(path,'mysql',null);
  expect(result).toMatchObject({count:7,totalMs:28000,issues:{metrics:0,statement:0}});
  expect(result.groups.reduce((n,g)=>n+(g.sent??0),0)).toBe(21);
  expect(JSON.stringify(result)).not.toMatch(/private|column|Query_time/);
});

it('recognizes only the PostgreSQL message level and ignores duration-like parameters, SQL, and continuations', async () => {
  const prefix = '2026-03-11 11:32:22 UTC [159] ';
  const fake = 'LOG: duration: 50000 ms statement: SELECT 1 -- ';
  const lines = [
    prefix + 'LOG: duration: 2 ms execute <unnamed>: SELECT $1::text',
    prefix + "DETAIL: parameters: $1 = 'private " + fake + "'",
    '\t' + fake,
    prefix + "STATEMENT: SELECT 'private " + fake + "'",
    prefix + "LOG: statement: SELECT 'private " + fake + "'",
    prefix + 'ERROR: private ' + fake,
    JSON.stringify({error_severity:'WARNING',message:'duration: 50000 ms statement: SELECT 1'}),
    JSON.stringify({error_severity:'LOG',message:'duration: 7 ms statement: SELECT 1'}),
    prefix + 'LOG: duration: 3 ms statement: SELECT 1',
  ];
  await writeFile(path,lines.join('\n'));
  const result = await readSlowLog(path,'postgresql',null);
  expect(result).toMatchObject({count:3,totalMs:12,ignoredLines:6,issues:{statement:0}});
  expect(result.groups.map(g=>g.firstLine)).toEqual([8,1]);
  expect(JSON.stringify(result)).not.toMatch(/private|50000|parameters/);
});

it('discards a PostgreSQL statement if a tab continuation was damaged instead of grouping its prefix', async () => {
  const prefix = Buffer.from('LOG: duration: 100 ms statement: SELECT 1\n');
  const next = Buffer.from('LOG: duration: 4 ms statement: SELECT 1\n');
  await writeFile(path,Buffer.concat([prefix,Buffer.from([9,255,10]),next]));
  expect(await readSlowLog(path,'postgresql',null)).toMatchObject({count:1,totalMs:4,issues:{encoding:1}});
  expect(await readSlowLog(path,'postgresql',range)).toMatchObject({
    count:0,totalMs:0,unknownTime:1,outsideWindow:0,groups:[],issues:{encoding:1},
  });
});

it('enforces the file-wide fingerprint and counter limits even when all statements are excluded', async () => {
  await writeFile(path,Array.from({length:10001},(_,i) =>
    '2026-12-28 14:00:00 UTC LOG: duration: 1 ms statement: SELECT * FROM private_'+i).join('\n'));
  await expect(readSlowLog(path,'postgresql',range)).rejects.toThrow(/1 万种指纹/);
  const huge = mysqlEntry('SELECT 1;').replace('Rows_sent: 3','Rows_sent: 9007199254740991');
  await writeFile(path,huge+'\n'+huge);
  await expect(readSlowLog(path,'mysql',{from:0,to:1})).rejects.toThrow(/精确计数/);
},30000);

it('counts malformed UTF-8 and oversized lines without losing other valid records or disclosing bytes', async () => {
  const record = Buffer.from(mysqlEntry("SELECT 'private';") + '\n');
  await writeFile(path, Buffer.concat([record, Buffer.from([0xff,10]),Buffer.alloc(410000,65),Buffer.from('\n'),record]));
  const result = await readSlowLog(path,'mysql',null);
  expect(result.count).toBe(2);
  expect(result.issues).toMatchObject({encoding:1,large:1});
  expect(result.examples.map(e=>e.line)).toEqual([7,8]);
  await writeFile(path,'unknown');
  expect(await readSlowLog(path,'postgresql',null)).toMatchObject({count:0,ignoredLines:1});
  await writeFile(path,'# Time: unknown\n# User@Host: private\nSELECT 1;\n# Time: truncated');
  expect(await readSlowLog(path,'mysql',null)).toMatchObject({count:0,issues:{metrics:2}});
});

it('cancels between chunks, detects changes, rejects special paths and never reports a path', async () => {
  await writeFile(path,('unrelated\n'.repeat(30000) + mysqlEntry('SELECT 1;')));
  let cancelled = false;
  await expect(readSlowLog(path,'mysql',null,()=>{ if (cancelled) throw Error('stopped'); },()=>{cancelled=true;}))
    .rejects.toThrow('stopped');
  const {appendFileSync} = await import('node:fs');
  await expect(readSlowLog(path,'mysql',null,undefined,()=>appendFileSync(path,'\n'))).rejects.toThrow(/变化/);
  await expect(readSlowLog(dir,'mysql',null)).rejects.toThrow(/普通文件/);
  await expect(readSlowLog('\\\\unc\\private','mysql',null)).rejects.toThrow(/普通文件/);
  await expect(readSlowLog(path+'.missing','mysql',null)).rejects.not.toThrow(/private/);
});

it('streams a file over 32 MiB and keeps valid entries before and after an unbounded physical line', async () => {
  const {appendFile} = await import('node:fs/promises');
  const record = mysqlEntry("SELECT 'private';") + '\n';
  await writeFile(path, record);
  const block = Buffer.alloc(1024 * 1024, 0x78);
  for (let i = 0; i < 33; i++) await appendFile(path, block);
  await appendFile(path,'\n' + record);
  let read = 0;
  const result = await readSlowLog(path, 'mysql', null, undefined, n => { read = n; });
  expect(result.count).toBe(2);
  expect(result.issues.large).toBe(1);
  expect(read).toBe(result.size);
},30000);

it.skipIf(!process.env.CONNBASE_TEST_MYSQL_HOME)('groups statements from an isolated real MySQL slow log', async () => {
  const fixturePath = './fixtures/isolatedMysql.mjs';
  const {startIsolatedMysql} = await import(fixturePath);
  const instance = await startIsolatedMysql({slowLog:true});
  let connection: mysql.Connection | undefined;
  try {
    connection = await mysql.createConnection(instance.options);
    const from=Date.now()-1000;
    await connection.query("SELECT SLEEP(0.04), 'private-a' AS private_alias");
    await connection.query("SELECT SLEEP(0.05), 'private-b' AS private_alias");
    await connection.query("FLUSH SLOW LOGS");
    await copyFile(join(instance.dataDir,'slow-test.log'),path);
    const result = await readSlowLog(path,'mysql',null);
    const to=Date.now()+1000;
    const timed=await readSlowLog(path,'mysql',{from,to});
    const pair=timed.groups.find(g=>g.operation==='SELECT' && g.count===2 && g.totalMs>=80 && g.sent===2);
    expect(pair?.firstAt).toBeGreaterThanOrEqual(from);
    expect(pair?.slowestAt).toBeLessThan(to);
    expect(JSON.stringify(timed)).not.toMatch(/private|127\.0\.0\.1|cb_test|SLEEP/);
    const earlier=await readSlowLog(path,'mysql',{from:from-120000,to:from-60000});
    expect(earlier.count).toBe(0);
    expect(earlier.outsideWindow).toBeGreaterThanOrEqual(2);
    const sample = (await readFile(path,'utf8')).split(/^# Time:/m).filter(part => part.includes('private_alias'));
    expect(sample).toHaveLength(2);
    const examined = sample.reduce((sum, entry) => sum + Number(/Rows_examined:\s*(\d+)/.exec(entry)?.[1]), 0);
    expect(result.groups.some(group => group.operation === 'SELECT' && group.count === 2 &&
      group.totalMs >= 80 && group.sent === 2 && group.examined === examined && group.lockMs !== undefined)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/private|127\.0\.0\.1|cb_test|SLEEP/);
  } finally {
    await connection?.end().catch(()=>{});
    await instance.close();
  }
},120000);
