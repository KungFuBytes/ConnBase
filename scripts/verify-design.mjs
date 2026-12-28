// Public HTML contract shared by the desktop, Vue and sandboxed plugin panels.
import { strict as assert } from 'node:assert';
import { chromium } from 'playwright';
import { mkdir, readFile } from 'node:fs/promises';

const css = await readFile(new URL('../design-system/connbase.css', import.meta.url), 'utf8');
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><html lang="zh-CN"><style>${css}</style>
    <body class="cbui-panel">
    <button class="cbui-button" data-variant="primary">确认安装</button>
    <input class="cbui-input" value="current">
    <button class="cbui-button" data-size="sm" disabled>执行</button>
    <div class="cbui-alert" data-tone="danger">操作失败</div></body></html>`);
  for (const theme of ['light', 'dark']) {
    const result = await page.evaluate(mode => {
      document.documentElement.dataset.cbTheme = mode;
      const read = name => getComputedStyle(document.documentElement).getPropertyValue('--cb-' + name).trim();
      const luminance = name => {
        const value = read(name);
        if (!/^#[\da-f]{6}$/i.test(value)) throw Error('Invalid palette token ' + name);
        const [r,g,b] = value.slice(1).match(/../g).map(x => parseInt(x,16)/255)
          .map(d => d <= 0.04045 ? d/12.92 : ((d+0.055)/1.055)**2.4);
        return r*0.2126 + g*0.7152 + b*0.0722;
      };
      const pairs = [
        ...['text','muted','secondary','accent'].flatMap(fg=>['panel','canvas','surface'].map(bg=>[fg,bg])),
        ...['danger','warning','info','success','violet'].map(key=>[key,key+'-bg']),
        ...['primary','primary-hover','destructive','destructive-hover'].map(bg=>['on-primary',bg]),
      ];
      const failed = pairs.filter(([a,b]) => {
        const x=luminance(a), y=luminance(b);
        return (Math.max(x,y)+0.05)/(Math.min(x,y)+0.05) < 4.5;
      });
      return { failed, scheme:getComputedStyle(document.body).colorScheme,
        heights: Array.from(document.querySelectorAll('button,input'), e=>e.getBoundingClientRect().height) };
    }, theme);
    assert.equal(result.scheme, theme);
    assert.deepEqual(result.failed, [], theme+' text contrast below 4.5');
    assert.deepEqual(result.heights,[32,32,28]);
    await page.keyboard.press('Tab');
    assert.equal(await page.locator(':focus-visible').evaluate(e=>getComputedStyle(e).outlineStyle),'solid');
    await page.locator('input').focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.locator(':disabled').evaluate(e=>e===document.activeElement),false);
  }
  console.log('PASS — light and dark palette contrast, control sizes, keyboard focus, disabled controls');

  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.context().setOffline(true);
  await page.setViewportSize({width: 1360, height: 906});
  await page.goto(new URL('../docs/ConnBase-Design-System.html',import.meta.url).href);
  page.setDefaultTimeout(5000);
  const button = name => page.getByRole('button', {name, exact:true});
  const address = page.getByLabel('主机地址');
  await address.waitFor();
  await mkdir('release/qa',{recursive:true});
  await page.screenshot({path:'release/qa/design-light.png'});
  await address.fill('');
  assert.equal(await button('预览配置').isDisabled(),true);
  assert.equal(await address.getAttribute('aria-invalid'),'true');
  await address.fill('db.local');
  await button('预览配置').click();
  assert.match(await page.getByRole('dialog').innerText(),/db.local:3306/);
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state:'hidden'});
  assert.equal(await button('预览配置').evaluate(e=>e===document.activeElement),true);
  await button('选择 products').click();
  await button('JSON').click();
  await button('深色').click();
  await page.locator('html[data-cb-theme="dark"]').waitFor();
  assert.equal(await address.inputValue(),'db.local');
  assert.match(await page.locator('pre.result').innerText(),/products/);
  await page.screenshot({path:'release/qa/design-dark.png'});
  for(const width of [1280,1024,920,740,390,320]) {
    await page.setViewportSize({width,height:760});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
  }
  assert.deepEqual(errors,[]);
  console.log('PASS — offline handbook, dialog focus, validation, preview state, 320–1360 px');
} finally {
  await browser.close();
}
