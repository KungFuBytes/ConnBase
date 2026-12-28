import { describe, expect, it } from 'vitest';
import { run as json } from '../plugins/tools/json';
import { run as url } from '../plugins/tools/url';
import { run as base64 } from '../plugins/tools/base64';

const tools = { json, url, base64 };
function transformText(command: string, text: string) {
  const [name, operation] = command.split('-');
  const result = tools[name as keyof typeof tools]({ text: '!' + operation + '\n' + text });
  if (result.type === 'json') throw new Error(result.value.error);
  return result.text;
}

describe('offline text tools', () => {
  it('formats JSON without changing numeric literals, key order, duplicate keys, or escapes', () => {
    const compact = '{"9":9223372036854775807,"1":1.23900e-12,"1":-0,"esc":"a \\"b\\": [ ] , \\\\ \\u0020"}';
    const pretty = transformText('json-pretty', compact);
    expect(pretty).toContain('\n  "9": 9223372036854775807,');
    expect(pretty).toContain('\n  "1": 1.23900e-12,');
    expect(pretty).toContain('\n  "1": -0,');
    expect(transformText('json-compact', pretty)).toBe(compact);
  });

  it('indents nested arrays and objects while keeping empty values compact', () => {
    const text = ' [ {}, { "list" : [ null, false, true, [ ] ] } ]';
    const formatted = transformText('json-pretty', text);
    expect(formatted).toBe('[\n  {},\n  {\n    "list": [\n      null,\n      false,\n      true,\n      []\n    ]\n  }\n]');
    expect(transformText('json-compact', text)).toBe('[{},{"list":[null,false,true,[]]}]');
    expect(transformText('json-pretty', ' " 你好 " ')).toBe('" 你好 "');
    expect(() => transformText('json-compact', '{"x":0,}')).toThrow('JSON 格式无效');
  });

  it('encodes URL components without treating a literal plus as a space', () => {
    const source = 'a+b /?:&=中文';
    const encoded = transformText('url-encode', source);
    expect(encoded).toBe('a%2Bb%20%2F%3F%3A%26%3D%E4%B8%AD%E6%96%87');
    expect(transformText('url-decode', encoded)).toBe(source);
    expect(transformText('url-decode', '+')).toBe('+');
    expect(() => transformText('url-decode', '%ZZ')).toThrow('URL');
  });

  it('round-trips UTF-8 Base64 including BOM, supplementary characters and long inputs', () => {
    const source = '\uFEFF\u0000汉字\u{1D11E}\n'.repeat(5000);
    const encoded = transformText('base64-encode', source);
    expect(encoded).toBe(Buffer.from(source, 'utf8').toString('base64'));
    expect(transformText('base64-decode', encoded)).toBe(source);
    expect(transformText('base64-decode', '5L2g\n5aW9')).toBe('你好');
  });

  it('rejects malformed Base64 and invalid UTF-8 instead of inserting replacement characters', () => {
    expect(() => transformText('base64-decode', '%%%')).toThrow('Base64 格式无效');
    expect(() => transformText('base64-decode', '/w==')).toThrow('UTF-8');
    expect(() => transformText('base64-encode', '\uD800')).toThrow('Unicode');
  });

  it('bounds both source and expanded output size', () => {
    expect(() => transformText('json-pretty', ' '.repeat(1_048_577))).toThrow('输入过长');
    expect(() => transformText('json-pretty', '['.repeat(2200) + ']'.repeat(2200))).toThrow('结果过大');
  });
});
