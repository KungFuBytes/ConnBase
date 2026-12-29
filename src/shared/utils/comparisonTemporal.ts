import type { ComparisonEngine } from '../types/rowComparison';
import { ComparisonError } from './comparisonRows';

function declaration(engine: ComparisonEngine, type: string) {
  if (typeof type !== 'string') return;
  const name = type.trim().toLowerCase();
  const match = engine === 'mysql' ? /^(datetime|time)(?:\(([0-6])\))?$/.exec(name)
    : engine === 'postgresql' ? /^(timestamp|time)(?:\(([0-6])\))? without time zone$/.exec(name)
    : undefined;
  if (!match) return;
  return { family: match[1], precision: Number(match[2] ?? (engine === 'mysql' ? 0 : 6)) };
}

function validDay(day: string, mysql: boolean) {
  const [year, month, date] = day.split('-').map(Number);
  if (year < (mysql ? 1000 : 1) || month < 1 || month > 12 || date < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return date <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

const invalid = (): never => { throw new ComparisonError('无法无损转换，日期或时间格式、范围无效。'); };

// Only parse adapter text. Calendar fields and fractions never pass through
// a timezone-aware instant or a millisecond representation.
export function temporalConverter(engine: ComparisonEngine, from: string, to: string, destination: ComparisonEngine=engine):
    ((value: unknown) => string) | undefined {
  const source = declaration(engine, from);
  const target = declaration(destination, to);
  if (!source || !target || (source.family==='time')!==(target.family==='time')) return;
  const mysql = engine === 'mysql';
  const toMysql = destination === 'mysql';
  const dated = source.family !== 'time';
  return value => {
    if (typeof value !== 'string') return invalid();
    const match = /^(?:(\d{4}-\d{2}-\d{2}) )?(-?)([1-9]?\d{2}):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?$/.exec(value);
    if (!match) return invalid();
    const [, day, sign, hours, minutes, seconds, fraction = ''] = match;
    if (dated !== !!day || (day && !validDay(day, mysql || toMysql))) return invalid();

    const hour = Number(hours);
    const subsecond = /[1-9]/.test(fraction);
    if (mysql && toMysql && !dated) {
      // MySQL TIME is a signed duration with an inclusive limit of 838:59:59.000000.
      if (hour > 838 || (hour === 838 && minutes === '59' && seconds === '59' && subsecond) ||
          (sign && !hour && minutes === '00' && seconds === '00' && !subsecond)) return invalid();
    } else {
      const endOfDay = !dated && !mysql && !toMysql && hour === 24 && minutes === '00' && seconds === '00' && !subsecond;
      if (sign || (hour > 23 && !endOfDay)) return invalid();
      if ((mysql || toMysql) && value.startsWith('9999-12-31 23:59:59.') && fraction[0] >= '5') return invalid();
    }

    // MySQL returns fixed-width fractions. PostgreSQL omits trailing zeroes.
    if ((mysql ? fraction.length !== source.precision : fraction.length > source.precision) ||
        /[1-9]/.test(fraction.slice(target.precision))) {
      throw new ComparisonError('无法无损转换，时间小数位与声明精度不符或需要舍入。');
    }
    const whole = value.split('.', 1)[0];
    const digits = toMysql ? fraction.slice(0, target.precision).padEnd(target.precision, '0')
      : fraction.replace(/0+$/, '');
    return digits ? whole + '.' + digits : whole;
  };
}
