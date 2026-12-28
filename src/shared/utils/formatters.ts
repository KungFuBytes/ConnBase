export function formatDuration(ms: number): string {
  if (ms < 1) return '<1 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes === null || Number.isNaN(bytes)) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatCellValue(value: unknown): { text: string; isNull: boolean; isJson: boolean } {
  if (value === null || value === undefined) {
    return { text: 'NULL', isNull: true, isJson: false };
  }
  if (typeof value === 'boolean') {
    return { text: value ? 'true' : 'false', isNull: false, isJson: false };
  }
  if (value instanceof Date) {
    return { text: value.toISOString(), isNull: false, isJson: false };
  }
  if (typeof value === 'object') {
    try {
      return { text: JSON.stringify(value), isNull: false, isJson: true };
    } catch {
      return { text: String(value), isNull: false, isJson: false };
    }
  }
  return { text: String(value), isNull: false, isJson: false };
}

export function tryPrettyJson(input: string): { valid: boolean; formatted: string; error?: string } {
  try {
    const parsed = JSON.parse(input);
    return { valid: true, formatted: JSON.stringify(parsed, null, 2) };
  } catch (err) {
    return {
      valid: false,
      formatted: input,
      error: err instanceof Error ? err.message : 'Invalid JSON',
    };
  }
}

export function formatTtl(ttl: number): string {
  if (ttl === -1) return '永不过期';
  if (ttl === -2) return '已过期';
  if (ttl < 60) return `${ttl}s`;
  if (ttl < 3600) return `${Math.floor(ttl / 60)}m ${ttl % 60}s`;
  if (ttl < 86400) return `${Math.floor(ttl / 3600)}h ${Math.floor((ttl % 3600) / 60)}m`;
  return `${Math.floor(ttl / 86400)}d ${Math.floor((ttl % 86400) / 3600)}h`;
}

export function formatError(err: unknown): string {
  if (err instanceof Error || typeof err === 'string') {
    const message=typeof err==='string' ? err : err.message;
    return message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
  }
  try {
    return JSON.stringify(err);
  } catch {
    return 'Unknown error';
  }
}
