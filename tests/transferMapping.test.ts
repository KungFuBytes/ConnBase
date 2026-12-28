import { describe, expect, it } from 'vitest';
import type { ColumnMeta } from '../src/shared/types/database';
import { inspectMapping, matchingFields } from '../src/renderer/components/workbench/TransferMappingPanel';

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
    expect(inspectMapping(source, target, choices).mapping).toBeUndefined();
    expect(inspectMapping(source, target, ['region', 'id', 'display_name', null]).mapping).toEqual([
      {source:'region', target:'region'}, {source:'id', target:'id'},
      {source:'name', target:'display_name'}, {source:'note', target:null},
    ]);
    expect(inspectMapping(source, target, ['region', 'display_name', 'id', null]).issue).toContain('不匹配');
  });

  it('拒绝缺少主键、重复字段、漏掉主键或目标必填列', () => {
    const choices = ['region', 'id', 'display_name', 'note'];
    expect(inspectMapping(source, [column('id')], choices).issue).toContain('没有主键');
    expect(inspectMapping(source, target.slice(1), choices).issue).toContain('主键列数');
    expect(inspectMapping(source, target, ['region', 'id', 'note', 'note']).issue).toContain('重复');
    expect(inspectMapping(source, target, ['region', null, 'display_name', 'note']).issue).toContain('id');
    expect(inspectMapping(source, target, ['region', 'id', null, 'note']).issue).toContain('display_name');
  });

  it('套用映射时按字段名复核身份，主键属性或源列变化必须重新选择', () => {
    const saved = inspectMapping(source, target, ['region','id','display_name',null]).mapping!;
    expect(matchingFields([...source].reverse(), target, saved)).toEqual([null,'display_name','id','region']);
    const drift = [column('note', true), column('new'), column('id'), column('name')];
    expect(matchingFields(drift, target, saved)).toEqual([undefined,undefined,undefined,'display_name']);
    expect(matchingFields(source, [...keys, column('name')], saved)).toEqual(['region','id',undefined,null]);
  });

  it('没有足够身份信息的表不能生成传输请求', () => {
    const duplicate = [...keys, column('a'), column('a')];
    const required = [...keys, column('a'), column('b')];
    const choices = ['region','id','a','b'];
    expect(inspectMapping(duplicate, required, choices).mapping).toBeUndefined();
    expect(inspectMapping(required, duplicate, ['region','id','a',null]).mapping).toBeUndefined();
    expect(inspectMapping(required, required, [...choices, null]).mapping).toBeUndefined();
    expect(inspectMapping([column('')], [column('x')], [null]).mapping).toBeUndefined();
  });

  it('同名匹配保留大小写和特殊标识符，不读取原型字段', () => {
    const names = [...keys, column('__proto__'), column('constructor'), column('Name')];
    expect(matchingFields(names, [...names.slice(0,-1),column('name')])).toEqual([
      'region','id','__proto__','constructor',undefined,
    ]);
  });
});
