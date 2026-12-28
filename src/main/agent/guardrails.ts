import type { SqlDialect } from '../../shared/utils/sqlUtils';

export {assertReadOnlySql} from '../../../sdk/readOnlySql';

export function enforceReadOnlyLimit(
  sql: string,
  dialect: SqlDialect,
  maxRows = 50
): string {
  const trimmed = sql.trim().replace(/;+\s*$/, '');
  if (!/^(SELECT|WITH)\b/i.test(trimmed)) return trimmed;
  if (/\b(LIMIT|FETCH\s+NEXT|TOP\s+\d+|ROWNUM)\b/i.test(trimmed)) {
    return trimmed;
  }
  if (dialect === 'mssql') {
    return trimmed.replace(/^SELECT\b/i, `SELECT TOP ${maxRows}`);
  }
  return `${trimmed} LIMIT ${maxRows}`;
}

const DANGEROUS_SHELL_PATTERNS = [
  /\b(rm|rmdir|mkfs|dd|shutdown|reboot|poweroff|halt|init|kill|killall|pkill|chmod|chown|mv|cp|tee|useradd|userdel|passwd|iptables|ufw|apt|yum|dnf|systemctl\s+(stop|restart|disable|start)|docker\s+(rm|rmi|stop|kill|restart|exec))\b/i,
  /[>]{1,2}/,
  /\bsed\s+-i\b/i,
  /`|\$\(/,
];

const SAFE_SHELL_HEAD =
  /^(ls|ll|cat|head|tail|grep|egrep|rg|df|du|free|uptime|ps|ss|netstat|uname|whoami|pwd|id|hostname|date|wc|stat|find|env|docker\s+(ps|logs|images|stats\s+--no-stream|inspect)|systemctl\s+status|journalctl|nginx\s+-t|ip\s+(addr|route|a))\b/i;

export function assertReadOnlyShellCommand(command: string): void {
  const trimmed = command.trim();
  if (!trimmed) throw new Error('命令为空。');
  for (const pat of DANGEROUS_SHELL_PATTERNS) {
    if (pat.test(trimmed)) {
      throw new Error(
        `命令包含写入或高危操作，已被只读护栏拦截。请改用 ssh_exec_write 工具提交人工审批。`
      );
    }
  }
  if (!SAFE_SHELL_HEAD.test(trimmed)) {
    throw new Error(
      `命令 "${trimmed.split(/\s+/)[0]}" 不在只读诊断白名单中，请改用 ssh_exec_write 工具并经人工审批执行。`
    );
  }
}

const SENSITIVE_COL_REGEX = /(password|passwd|pwd|secret|token|api_key|apikey|private_key|id_card|idcard|ssn|credit_card|cvv)/i;

export function sanitizeRowsForLlm(
  rows: Record<string, unknown>[],
  options: { maxRows?: number; maxCellChars?: number; schemaOnly?: boolean } = {}
): {
  totalReturned: number;
  truncated: boolean;
  rows: Record<string, unknown>[];
  privacyNotice?: string;
} {
  const maxRows = options.maxRows ?? 30;
  const maxCellChars = options.maxCellChars ?? 260;

  if (options.schemaOnly) {
    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    return {
      totalReturned: rows.length,
      truncated: true,
      rows: [],
      privacyNotice: `已启用 Schema-Only 隐私保护模式：本次查询命中 ${rows.length} 行，列为 [${columns.join(', ')}]，真实业务行数据未发送给模型。`,
    };
  }

  const sliced = rows.slice(0, maxRows).map((row) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      if (SENSITIVE_COL_REGEX.test(k) && v !== null && v !== undefined) {
        out[k] = '***[REDACTED]***';
        continue;
      }
      if (typeof v === 'string' && v.length > maxCellChars) {
        out[k] = `${v.slice(0, maxCellChars)}...(${v.length} chars)`;
      } else if (v !== null && typeof v === 'object') {
        const s = JSON.stringify(v);
        out[k] = s.length > maxCellChars ? `${s.slice(0, maxCellChars)}...` : v;
      } else {
        out[k] = v;
      }
    }
    return out;
  });

  return {
    totalReturned: rows.length,
    truncated: rows.length > maxRows,
    rows: sliced,
  };
}
