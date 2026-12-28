export const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)*))?(?:\+[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)*)?$/;

export function isToolVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 64) return false;
  const parts = VERSION.exec(value);
  return !!parts && !parts[4]?.split('.').some(s => /^0\d+$/.test(s));
}

/** 仅当两个版本都合法且 a 高于 b 时允许升级。忽略构建标识，数值不截断。 */
export function newer(a: string, b: string): boolean {
  if (!isToolVersion(a) || !isToolVersion(b)) return false;
  const x = VERSION.exec(a)!;
  const y = VERSION.exec(b)!;
  for (let i = 1; i <= 3; i++) {
    if (x[i] !== y[i]) return BigInt(x[i]) > BigInt(y[i]);
  }
  if (!x[4] || !y[4]) return !x[4] && !!y[4];
  const left = x[4].split('.');
  const right = y[4].split('.');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] === right[i]) continue;
    const numeric = /^\d+$/.test(left[i]);
    if (numeric !== /^\d+$/.test(right[i])) return !numeric;
    return numeric ? BigInt(left[i]) > BigInt(right[i]) : left[i] > right[i];
  }
  return left.length > right.length;
}

/** 客户端最低版本按 SemVer 优先级比较，构建元数据不影响兼容性。 */
export function supportsAppVersion(minAppVersion: string, appVersion: string): boolean {
  return isToolVersion(minAppVersion) && isToolVersion(appVersion) && !newer(minAppVersion, appVersion);
}
