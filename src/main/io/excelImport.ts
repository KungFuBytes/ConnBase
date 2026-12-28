import { unzipSync } from 'fflate';
import { readSheet } from 'read-excel-file/universal-single-thread';
import type { ImportPreview } from '../../shared/types/workspace';

export const maxWorkbookBytes = 8 * 1024 * 1024;
const maxInflated = 32 * 1024 * 1024;
const maxRows = 10001; // includes the header
const maxColumns = 128;

function inspectWorksheet(xml: string) {
  if (/<(?:\w+:)?f(?=[\s/>])|\bt\s*=\s*["'](?:str|e)["']/.test(xml)) {
    throw new Error('工作表包含公式或错误值，请粘贴为值后重新核对。');
  }
  if (/<(?:\w+:)?mergeCell\b/.test(xml)) throw new Error('请先取消合并单元格。');
  // Bound sparse coordinates before a parser can allocate the rectangular grid.
  let rows = 0, cells = 0;
  for (const [tag, type] of xml.matchAll(/<(?:\w+:)?(row|c)\b[^>]*>/g)) {
    const address = tag.match(/\sr\s*=\s*["']([^"']+)["']/)?.[1];
    if (type === 'row') {
      cells = 0;
      if (++rows > maxRows || (address !== undefined && (!/^\d+$/.test(address) || Number(address) > maxRows))) {
        throw new Error('Excel 最多支持 10,000 条数据。');
      }
    } else {
      const ref = address?.match(/^([A-Z]{1,3})(\d+)$/);
      const column = ref?.[1].split('').reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
      if (++cells > maxColumns || (address !== undefined && (!ref || column! > maxColumns || Number(ref[2]) > maxRows))) {
        throw new Error('Excel 最多支持 10,000 条数据和 128 列。');
      }
    }
  }
}

function inspectArchive(bytes: Buffer) {
  if (bytes.length > maxWorkbookBytes) throw new Error('Excel 文件不能超过 8 MiB。');
  let expanded = 0;
  const paths = new Set<string>();
  const files = unzipSync(bytes, {
    filter(file) {
      expanded += file.originalSize;
      if (paths.size >= 512 || expanded > maxInflated || paths.has(file.name) ||
          file.name.includes('..') || file.name.includes('\\') || file.name.startsWith('/')) {
        throw new Error('Excel 文件结构异常或解压后超过 32 MiB。');
      }
      paths.add(file.name);
      return /\.xml$/i.test(file.name);
    },
  });
  let sheets = 0;
  for (const data of Object.values(files)) {
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(data);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Excel 不支持外部实体。');
    if (/<(?:\w+:)?worksheet\b/.test(xml)) {
      sheets++;
      inspectWorksheet(xml);
    }
  }
  if (sheets !== 1) throw new Error('请提供只包含一张工作表的 XLSX 文件。');
}

export async function parseExcelRows(bytes: Buffer): Promise<ImportPreview['sample']> {
  inspectArchive(bytes);
  const cells = await readSheet(bytes, {
    detailed: true, trim: false, parseNumber: literal => ({ literal }),
  });
  if (!cells.length || cells.length > maxRows) throw new Error('Excel 需要表头，最多支持 10,000 条数据。');
  const rows = cells.map((row, i) => row.map(cell => {
    if (cell?.formula !== undefined) throw new Error(`Excel 第 ${i + 1} 行含公式，请粘贴为值。`);
    const value = cell?.value;
    if (value instanceof Date) return value.toISOString().replace(/T00:00:00\.000Z$/, '');
    if (value && typeof value === 'object') {
      const { literal } = value;
      const digits = literal.split(/[eE]/)[0].replace(/[-+.]/g, '').replace(/^0+/, '');
      if (digits.length > 15 || !Number.isFinite(Number(literal)) ||
          (Number.isInteger(Number(literal)) && !Number.isSafeInteger(Number(literal))) ||
          /00+/.test((cell.format ?? '').split('.')[0])) {
        throw new Error(`Excel 第 ${i + 1} 行数字精度或显示格式不可靠，请将编号和高精度金额改为文本。`);
      }
      return literal;
    }
    return value ?? '';
  }));
  const [header, ...records] = rows;
  if (!header.length || header.length > maxColumns || header.some(v => typeof v !== 'string' || !v.trim()) ||
      new Set(header).size !== header.length) throw new Error('Excel 表头不能为空或重复，最多支持 128 列。');
  return records.map((values, i) => ({
    position: i + 2,
    values: Object.fromEntries(header.map((name, j) => [name, values[j] ?? ''])),
  }));
}
