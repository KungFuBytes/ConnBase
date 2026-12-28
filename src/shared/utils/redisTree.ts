import type { RedisKeyEntry, RedisKeyTreeNode } from '../types/nosql';

/**
 * Organizes flat Redis keys (e.g. `app:user:1001`, `app:user:1002`, `cache:home`)
 * into a hierarchical folder tree based on separator (`:`).
 */
export function buildRedisKeyTree(
  keys: RedisKeyEntry[],
  separator = ':'
): RedisKeyTreeNode[] {
  const rootMap = new Map<string, RedisKeyTreeNode>();

  for (const entry of keys) {
    const parts = separator ? entry.key.split(separator) : [entry.key];
    let currentMap = rootMap;
    let prefix = '';

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      prefix = prefix ? `${prefix}${separator}${part}` : part;

      if (isLast) {
        const leafId = `leaf::${entry.key}`;
        currentMap.set(leafId, {
          id: leafId,
          label: part || entry.key,
          fullKey: entry.key,
          isLeaf: true,
          keyType: entry.type,
          ttl: entry.ttl,
          count: 1,
          children: [],
        });
      } else {
        const folderId = `folder::${prefix}`;
        let folder = currentMap.get(folderId);
        if (!folder) {
          folder = {
            id: folderId,
            label: part || '(empty)',
            isLeaf: false,
            count: 0,
            children: [],
          };
          currentMap.set(folderId, folder);
        }
        folder.count += 1;

        // Index children by id on a hidden helper map
        const childMap = getOrCreateChildMap(folder);
        currentMap = childMap;
      }
    }
  }

  return finalizeTree(rootMap);
}

const childMapStore = new WeakMap<RedisKeyTreeNode, Map<string, RedisKeyTreeNode>>();

function getOrCreateChildMap(node: RedisKeyTreeNode): Map<string, RedisKeyTreeNode> {
  let map = childMapStore.get(node);
  if (!map) {
    map = new Map<string, RedisKeyTreeNode>();
    childMapStore.set(node, map);
  }
  return map;
}

function finalizeTree(map: Map<string, RedisKeyTreeNode>): RedisKeyTreeNode[] {
  const nodes: RedisKeyTreeNode[] = [];
  for (const node of map.values()) {
    const childMap = childMapStore.get(node);
    if (childMap) {
      node.children = finalizeTree(childMap);
    }
    nodes.push(node);
  }
  // Folders first (alphabetical), then leaves (alphabetical)
  nodes.sort((a, b) => {
    if (a.isLeaf !== b.isLeaf) return a.isLeaf ? 1 : -1;
    return a.label.localeCompare(b.label);
  });
  return nodes;
}

/**
 * Splits a Redis CLI command line into tokens, supporting single and double quoted arguments.
 */
export function tokenizeRedisCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && i + 1 < input.length) {
        current += input[i + 1];
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}
