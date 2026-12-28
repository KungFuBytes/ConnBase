import { version as APP_VERSION } from '../../../package.json';
import { isToolVersion, supportsAppVersion } from './toolVersion';

export { APP_VERSION };

export function appVersionIssue(minAppVersion: string): string | undefined {
  if (!isToolVersion(minAppVersion)) return '插件清单中的 minAppVersion 必须符合 SemVer';
  if (!supportsAppVersion(minAppVersion, APP_VERSION)) {
    return '请升级客户端至 ConnBase ' + minAppVersion + ' 或更高版本，当前版本为 ' + APP_VERSION;
  }
}

export function requireAppVersion(minAppVersion: string) {
  const issue = appVersionIssue(minAppVersion);
  if (issue) throw new Error(issue);
}
