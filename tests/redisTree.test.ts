import { describe, expect, it } from 'vitest';
import { buildRedisKeyTree, tokenizeRedisCommand } from '../src/shared/utils/redisTree';

describe('redisTree & command tokenizer', () => {
  it('builds a hierarchical prefix tree with accurate counts', () => {
    const tree = buildRedisKeyTree(
      [
        { key: 'app:user:1001', type: 'hash', ttl: -1 },
        { key: 'app:user:1002', type: 'hash', ttl: 3600 },
        { key: 'app:config:theme', type: 'string', ttl: -1 },
        { key: 'standalone', type: 'string', ttl: 60 },
      ],
      ':'
    );

    expect(tree).toHaveLength(2);
    // Folders come first
    expect(tree[0].isLeaf).toBe(false);
    expect(tree[0].label).toBe('app');
    expect(tree[0].count).toBe(3);
    expect(tree[0].children.map((c) => c.label)).toEqual(['config', 'user']);

    const userFolder = tree[0].children.find((c) => c.label === 'user')!;
    expect(userFolder.count).toBe(2);
    expect(userFolder.children.map((c) => c.fullKey)).toEqual(['app:user:1001', 'app:user:1002']);

    expect(tree[1].isLeaf).toBe(true);
    expect(tree[1].fullKey).toBe('standalone');
  });

  it('tokenizes Redis CLI commands with single/double quotes and escapes', () => {
    expect(tokenizeRedisCommand(`SET "user:greeting" 'hello world' EX 120`)).toEqual([
      'SET',
      'user:greeting',
      'hello world',
      'EX',
      '120',
    ]);
    expect(tokenizeRedisCommand(`HSET profile bio "line \\"quoted\\""`)).toEqual([
      'HSET',
      'profile',
      'bio',
      'line "quoted"',
    ]);
  });
});
