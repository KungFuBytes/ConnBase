import { describe, expect, it } from 'vitest';
import type { ComparisonEngine } from '../src/shared/types/rowComparison';
import { ComparisonError } from '../src/shared/utils/comparisonRows';
import { temporalConverter } from '../src/shared/utils/comparisonTemporal';

const pgTime = 'time without time zone';
const pgStamp = 'timestamp without time zone';
function converter(engine: ComparisonEngine, from: string, to = from) {
  const convert = temporalConverter(engine, from, to);
  if (!convert) throw Error('缺少时间转换规则');
  return convert;
}

function rejects(convert: (value: unknown) => string, ...values: unknown[]) {
  for (const value of values) {
    expect(() => convert(value)).toThrow(ComparisonError);
    expect(() => convert(value)).toThrow(/无损|精度/);
  }
}

describe('按数据库声明无损转换时间精度', () => {
  it('只允许同引擎同族的完整声明，不推断时区或未知精度', () => {
    for (const name of ['date', 'timestamp', 'timestamp(6)', 'datetime(7)', 'time(-1)', 'time(06)',
      'time( 1 )', 'time(1.0)', 'time()', 'time(2) unsigned', pgTime, pgStamp]) {
      expect(temporalConverter('mysql', name, name)).toBeUndefined();
    }
    for (const name of ['time', 'timestamp(6)', 'timestamp with time zone', 'time(3) with time zone',
      'timestamp(7) without time zone', 'timetz', 'timestamptz', 'datetime', 'date', pgStamp + '[]']) {
      expect(temporalConverter('postgresql', name, name)).toBeUndefined();
    }
    expect(temporalConverter('mysql', 'datetime(6)', 'time(6)')).toBeUndefined();
    expect(temporalConverter('postgresql', pgTime, pgStamp)).toBeUndefined();
    expect(temporalConverter('sqlite', 'time', 'time')).toBeUndefined();
    expect(temporalConverter('mysql', 'time', 'time(7)')).toBeUndefined();
    expect(temporalConverter('postgresql', 'time with time zone', pgTime)).toBeUndefined();
  });

  it('MySQL 无显式精度时为整秒，扩大时补零，缩小时只移除零', () => {
    const stamp = '2000-02-29 23:59:59';
    expect(converter('mysql', ' DATETIME ', 'DATETIME(6)')(stamp)).toBe(stamp + '.000000');
    expect(converter('mysql', 'datetime(2)', 'datetime(5)')(stamp + '.07')).toBe(stamp + '.07000');
    const trim = converter('mysql', 'datetime(6)', 'datetime(3)');
    expect(trim(stamp + '.123000')).toBe(stamp + '.123');
    rejects(trim, stamp + '.123001', stamp + '.999999', stamp + '.123', stamp, stamp + '.1230000');
    expect(converter('mysql', 'time(3)', 'time')('12:34:56.000')).toBe('12:34:56');
    rejects(converter('mysql', 'time'), '12:34:56.0');
  });

  it('MySQL TIME 支持负时长和跨天时长，绝对上限不能带非零小数', () => {
    const expand = converter('mysql', 'time(3)', 'time(6)');
    for (const time of ['-00:00:00.001', '-31:30:23.402', '24:01:00.000', '100:00:00.007',
      '-838:59:59.000', '838:59:59.000', '838:59:58.999']) {
      expect(expand(time)).toBe(time + '000');
    }
    rejects(expand, '839:00:00.000', '-839:00:00.000', '-838:59:59.001', '838:59:59.001',
      '-00:00:00.000', '+12:00:00.000', '002:00:00.000', '1:02:03.000', '01:60:00.000', '01:01:60.000');
  });

  it('PostgreSQL 默认最多六位，消去尾零，不补零、不舍入', () => {
    const stamp = '2024-02-29 00:00:01';
    const trim = converter('postgresql', pgStamp, 'TIMESTAMP(3) WITHOUT TIME ZONE');
    expect(trim(stamp + '.100000')).toBe(stamp + '.1');
    expect(trim(stamp + '.02000')).toBe(stamp + '.02');
    expect(trim(stamp + '.0')).toBe(stamp);
    expect(trim(stamp)).toBe(stamp);
    rejects(trim, stamp + '.1234', stamp + '.000001', stamp + '.0000000');
    expect(converter('postgresql', pgStamp)(stamp + '.000001')).toBe(stamp + '.000001');
    const expand = converter('postgresql', 'time(2) without time zone', pgTime);
    expect(expand('01:02:03.2')).toBe('01:02:03.2');
    rejects(expand, '01:02:03.200', '01:02:03.001');
    const seconds = converter('postgresql', pgTime, 'time(0) without time zone');
    expect(seconds('01:02:03.000')).toBe('01:02:03');
    rejects(seconds, '01:02:03.001');
  });

  it('PostgreSQL 时间允许恰好一天，不允许日期时间的越界小时', () => {
    const time = converter('postgresql', pgTime);
    expect(time('24:00:00.000000')).toBe('24:00:00');
    rejects(time, '24:00:00.000001', '24:00:01', '24:01:00', '25:00:00', '-01:00:00', '01:02:60',
      '2024-03-02 01:00:00', '01:00:00+08', '01:00:00Z', '01:00:00.');
  });

  it('按公历核实闰日及月份天数，拒绝特殊值、时区、隐式格式和非文本', () => {
    const mysql = converter('mysql', 'datetime');
    const pg = converter('postgresql', pgStamp);
    expect(mysql('1000-01-01 00:00:00')).toBe('1000-01-01 00:00:00');
    rejects(mysql, '0999-12-31 23:59:59');
    const last = converter('mysql', 'datetime(6)');
    expect(last('9999-12-31 23:59:59.499999')).toBe('9999-12-31 23:59:59.499999');
    rejects(last, '9999-12-31 23:59:59.500000');
    expect(pg('0001-01-01 00:00:00')).toBe('0001-01-01 00:00:00');
    for (const convert of [mysql, pg]) {
      for (const day of ['2000-02-29', '2024-02-29', '1900-02-28', '9999-12-31']) {
        expect(convert(day + ' 12:34:56')).toBe(day + ' 12:34:56');
      }
      for (const day of ['1900-02-29', '2100-02-29', '2024-02-30', '2023-04-31', '0000-01-01',
        '2024-00-01', '2024-13-01', '2024-01-00', '0000-00-00']) rejects(convert, day + ' 12:34:56');
      rejects(convert, '2024-01-01 24:00:00', '2024-01-01 01:60:00', '2024-01-01 01:00:60',
        '2024-01-01T00:00:00', '2024-01-01 00:00:00Z', '2024-01-01 00:00:00+08:00',
        '2024-01-01 00:00:00 BC', '2024-01-01 00:00:00\n', ' 2024-01-01 00:00:00', '01/01/2024',
        '2024-01-01', 'infinity', '-infinity', 'now', 'epoch', '', null, undefined, 0, {}, true);
      expect(() => convert('sensitive-source-value')).toThrow(/^(?!.*sensitive-source-value).*无损/);
    }
  });
});
