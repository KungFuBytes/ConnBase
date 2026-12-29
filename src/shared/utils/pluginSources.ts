/** Public repository home pages only. Keep the same ASCII grammar as the upload service. */
export interface PluginSources {
  githubUrl: string;
  giteeUrl: string;
}

export const sourceSites = [
  { key: 'githubUrl', name: 'GitHub', prefix: 'https://github.com/' },
  { key: 'giteeUrl', name: 'Gitee', prefix: 'https://gitee.com/' },
] as const;

export function isSourceUrl(value: unknown, site?: typeof sourceSites[number]): value is string {
  if (typeof value !== 'string' || value.length > 220) return false;
  const host = site ?? sourceSites.find(item => value.startsWith(item.prefix));
  if (!host || !value.startsWith(host.prefix)) return false;
  const parts = value.slice(host.prefix.length).split('/');
  return parts.length === 2 && parts.every(part => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(part) &&
    !part.includes('..') && !part.endsWith('.') && !/\.git$/i.test(part));
}

export function hasPluginSources(data: unknown): data is PluginSources {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const values = data as Partial<PluginSources>;
  return sourceSites.some(({ key }) => !!values[key]) &&
    sourceSites.every(site => Object.hasOwn(values, site.key) &&
      (values[site.key] === '' || isSourceUrl(values[site.key], site)));
}
