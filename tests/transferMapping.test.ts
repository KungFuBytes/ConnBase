import { describe, expect, it } from 'vitest';
import type { ColumnMeta } from '../src/shared/types/database';
import { inspectMapping, matchingFields } from '../plugins/workbenches/data/src/renderer/components/workbench/TransferMappingPanel';

const column = (name: string, primaryKey = false): ColumnMeta => ({
  name, type: 'TEXT', primaryKey, nullable: false, defaultValue: null,
});
const keys = [column('region', true), column('id', true)];
const source = [...keys, column('name'), column('note')];
const target = [...keys, column('display_name'), { ...column('note'), nullable: true }];

describe('跨库传输字段选择', () => {
  it('同名列预填，缺少的非键列必须明确选择，主键与普通列不能互换', () => {
    const choices = matchingFields(source, target);
    expect(choices).toEqual(['region', 'id', undefined, 'note']);
    expect(inspectMapping('append', source, target, choices).mapping).toBeUndefined();
    expect(inspectMapping('append', source, target, ['region', 'id', 'display_name', null]).mapping).toEqual([
      {source:'region', target:'region'}, {source:'id', target:'id'},
      {source:'name', target:'display_name'}, {source:'note', target:null},
    ]);
    expect(inspectMapping('append', source, target, ['region', 'display_name', 'id', null]).issue).toContain('不匹配');
  });

  it('拒绝缺少主键、重复字段、漏掉主键或目标必填列', () => {
    const choices = ['region', 'id', 'display_name', 'note'];
    expect(inspectMapping('append', source, [column('id')], choices).issue).toContain('没有主键');
    expect(inspectMapping('append', source, target.slice(1), choices).issue).toContain('主键列数');
    expect(inspectMapping('append', source, target, ['region', 'id', 'note', 'note']).issue).toContain('重复');
    expect(inspectMapping('append', source, target, ['region', null, 'display_name', 'note']).issue).toContain('id');
    expect(inspectMapping('append', source, target, ['region', 'id', null, 'note']).issue).toContain('display_name');
  });

  it('套用映射时按字段名复核身份，主键属性或源列变化必须重新选择', () => {
    const saved = inspectMapping('append', source, target, ['region','id','display_name',null]).mapping!;
    expect(matchingFields([...source].reverse(), target, saved)).toEqual([null,'display_name','id','region']);
    const drift = [column('note', true), column('new'), column('id'), column('name')];
    expect(matchingFields(drift, target, saved)).toEqual([undefined,undefined,undefined,'display_name']);
    expect(matchingFields(source, [...keys, column('name')], saved)).toEqual(['region','id',undefined,null]);
  });

  it('没有足够身份信息的表不能生成传输请求', () => {
    const duplicate = [...keys, column('a'), column('a')];
    const required = [...keys, column('a'), column('b')];
    const choices = ['region','id','a','b'];
    expect(inspectMapping('append', duplicate, required, choices).mapping).toBeUndefined();
    expect(inspectMapping('append', required, duplicate, ['region','id','a',null]).mapping).toBeUndefined();
    expect(inspectMapping('append', required, required, [...choices, null]).mapping).toBeUndefined();
    expect(inspectMapping('append', [column('')], [column('x')], [null]).mapping).toBeUndefined();
  });

  it('仅更新可以保留目标必填列，但不能缺少主键或全部非键字段',()=>{
    const choices=['region','id',null,'note'];
    expect(inspectMapping('update',source,target,choices).mapping).toHaveLength(4);
    for (const mode of ['append','skip','upsert'] as const)
      expect(inspectMapping(mode,source,target,choices).issue).toContain('display_name');
    for (const mode of ['update','upsert'] as const) {
      expect(inspectMapping(mode,source,target,['region','id',null,null]).issue).toContain('非主键');
      expect(inspectMapping(mode,source,target,['region',null,null,'note']).issue).toContain('id');
    }
    expect(inspectMapping('skip',source,keys,['region','id',null,null]).mapping).toHaveLength(4);
    expect(inspectMapping('invalid' as never,source,target,choices).issue).toContain('策略');
  });

  it('同名匹配保留大小写和特殊标识符，不读取原型字段', () => {
    const names = [...keys, column('__proto__'), column('constructor'), column('Name')];
    expect(matchingFields(names, [...names.slice(0,-1),column('name')])).toEqual([
      'region','id','__proto__','constructor',undefined,
    ]);
  });
});
