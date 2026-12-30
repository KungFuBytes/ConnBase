import { splitSqlStatements } from './sqlUtils';

/** Positions are CodeMirror offsets, including CR/LF and whitespace in the original document. */
export function sqlAtCursor(source: string, from: number, to = from): string {
  if (from !== to) return source.slice(from, to).trim();
  let offset = 0;
  for (const text of splitSqlStatements(source)) {
    const start = source.indexOf(text, offset);
    const end = start + text.length;
    const semicolon = source.slice(end).match(/^\s*;/)?.[0];
    offset = end + (semicolon?.length ?? 0);
    if (from > offset || (semicolon && from === offset && /\S/.test(source[from] ?? ''))) continue;
    if (from < start && /[\r\n;]/.test(source.slice(from, start))) return '';
    if (from < start && source.slice(0, from).split('\n').at(-1)?.trim()) return '';
    return hasSql(text) ? text : '';
  }
  return '';
}

export function hasSql(text: string): boolean {
  return !!text.replace(/^(?:\s+|--[^\r\n]*|\/\*(?![!+]|M!)[\s\S]*?\*\/)+/i, '');
}
