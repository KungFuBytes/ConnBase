import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { Alert, Button, Dialog, Field, Input, Select, Textarea } from '../src/renderer/design-system';

it('表单按钮默认不提交，忙碌中保留名称并阻止重复操作', () => {
  const button = renderToStaticMarkup(h(Button, { busy: true, size: 'sm', variant: 'primary' }, '保存连接'));
  expect(button).toContain('type="button"');
  expect(button).toContain('aria-busy="true"');
  expect(button).toContain('disabled=""');
  expect(button).toContain('保存连接');
  expect(renderToStaticMarkup(h(Button, { type: 'submit' }, '提交'))).toContain('type="submit"');
});

it('表单在文件路径、下拉选择和多行输入时都能通过标签激活控件并读出错误', () => {
  for (const control of [h(Input), h(Select), h(Textarea)]) {
    const html = renderToStaticMarkup(h(Field, {
      label: '文件路径', error: '路径无效', children: h('div', {}, control),
    }));
    const id = html.match(/for="([^"]+)"/)?.[1];
    expect(id).toBeTruthy();
    expect(html).toContain('id="' + id + '"');
    expect(html).toContain('aria-invalid="true"');
    const details = html.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(html).toContain('id="' + details + '"');
    expect(html).toContain('路径无效');
  }
});

it('普通进度使用状态提示，连接错误使用警报', () => {
  expect(renderToStaticMarkup(h(Alert, {}, '连接中'))).toContain('role="status"');
  expect(renderToStaticMarkup(h(Alert, { tone: 'danger' }, '连接失败'))).toContain('role="alert"');
});

it('模态框通过标题与说明标注用途，关闭后不保留表单', () => {
  const render = (open: boolean) => renderToStaticMarkup(h(Dialog, {
    open, title: '连接数据库', description: '本地连接', onClose: () => {}, children: h(Input),
  }));
  const html = render(true);
  expect(html).toContain('<dialog');
  for (const attr of ['aria-labelledby', 'aria-describedby']) {
    const target = html.match(new RegExp(attr + '="([^"]+)"'))?.[1];
    expect(target).toBeTruthy();
    expect(html).toContain('id="' + target + '"');
  }
  expect(html).toContain('aria-label="关闭"');
  expect(render(false)).toBe('');
});
