import {describe,expect,it} from 'vitest';
import {compileConversion,conversionFor,transferRule} from '../src/shared/utils/comparisonConversion';
import type {ComparisonEngine} from '../src/shared/types/rowComparison';

const col=(type:string)=>({name:'v',primaryKey:false,type});
describe('transfer and comparison use the same exact column conversions',()=>{
  it('matches the comparison rules and rejects the same lossy values',()=>{
    const cases:[ComparisonEngine,string,string,unknown,unknown][]=[
      ['mysql','bigint unsigned','varchar(32)','18446744073709551615','18446744073709551616'],
      ['sqlite','text','integer','41','0041'],
      ['postgresql','numeric(12,4)','numeric(10,2)','-2.3100','-2.3101'],
      ['postgresql','timestamp(6) without time zone','timestamp(3) without time zone','2025-05-18 12:00:00.001','2025-05-18 12:00:00.00101'],
      ['mysql','datetime(3)','datetime(6)','2025-05-18 12:00:00.123','2025-05-18 12:00:00.123001'],
      ['sqlite','text','varchar(2)','你😀','你😀a'],
    ];
    for (const [engine,from,to,valid,invalid] of cases) {
      const comparison=conversionFor(engine,col(from),col(to))!;
      const rule=transferRule(engine,engine,from,to)!;
      expect(rule.spec).toEqual(comparison);
      for(const value of [valid,null])expect(rule.convert(value)).toBe(compileConversion(comparison).left(value));
      expect(()=>rule.convert(invalid)).toThrow();
      expect(()=>compileConversion(comparison).left(invalid)).toThrow();
    }
  });
  it('uses each side’s own integer range, decimal scale, text capacity and engine',()=>{
    const pg=transferRule('mysql','postgresql','bigint unsigned','bigint')!;
    expect(pg.convert('9007199254740993')).toBe('9007199254740993');
    expect(()=>pg.convert('9223372036854775808')).toThrow(/范围/);
    expect(()=>transferRule('postgresql','sqlite','bigint','INTEGER')!.convert('9007199254740993')).toThrow(/精度/);
    expect(()=>transferRule('sqlite','mysql','int','int')!.convert(4294967296)).toThrow(/范围/);
    expect(transferRule('sqlite','mysql','int','varchar(5)')!.convert(42)).toBe('42');
    expect(transferRule('mysql','postgresql','decimal(22,4)','numeric(20,2)')!.convert('9007199254740993.0100')).toBe('9007199254740993.01');
    expect(()=>transferRule('postgresql','mysql','text','tinytext')!.convert('文'.repeat(100))).toThrow(/字节/);
    expect(()=>transferRule('mysql','mysql','double','int')).toThrow(/无损/);
    expect(()=>transferRule('postgresql','mysql','timestamp with time zone','datetime')).toThrow(/无损/);
    expect(transferRule('mysql','mysql','INT','int')).toBeUndefined();
  });
  it('preserves local date and clock components on MySQL and PostgreSQL without timezone or rounding',()=>{
    const mysql=transferRule('postgresql','mysql','timestamp(6) without time zone','datetime(3)')!;
    expect(mysql.convert('2020-02-29 00:01:02.1')).toBe('2020-02-29 00:01:02.100');
    expect(()=>mysql.convert('2020-02-29 00:01:02.123001')).toThrow(/舍入/);
    expect(()=>mysql.convert('0999-02-28 00:01:02')).toThrow();
    const pg=transferRule('mysql','postgresql','datetime(6)','timestamp without time zone')!;
    expect(pg.convert('2026-08-31 12:13:14.001000')).toBe('2026-08-31 12:13:14.001');
    const time=transferRule('mysql','postgresql','time(3)','time without time zone')!;
    expect(time.convert('23:59:59.100')).toBe('23:59:59.1');
    for(const value of ['-01:30:00.000','100:30:00.000','24:00:00.000'])expect(()=>time.convert(value)).toThrow();
    expect(()=>transferRule('postgresql','mysql','time without time zone','time')!.convert('24:00:00')).toThrow();
  });
});
