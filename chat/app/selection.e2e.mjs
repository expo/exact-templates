// WebKit computes user-select as auto on a label inside a nonselectable
// container. Verify a real drag in the sandbox instead of reading the style.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const { chromium, webkit } = await import(join(import.meta.dirname, '.exact/checkout/node_modules/playwright-core/index.mjs'));
const content = await readFile(join(import.meta.dirname, 'assets/nova.html'), 'utf8');
const host = `<script>
  window.messages = [];
  addEventListener("message", event => messages.push(event.data));
</script>
<iframe width="340" height="420" sandbox="allow-scripts" src="/guest"></iframe>`;

async function select(page, element) {
  const box = await element.boundingBox();
  await element.evaluate(node => node.ownerDocument.getSelection().removeAllRanges());
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 1, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 3, y, { steps: 12 });
  await page.mouse.up();
  return element.evaluate(node => node.ownerDocument.getSelection().toString().trim());
}

async function check(browser, source, labels, fields = 0) {
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html', body: route.request().url().endsWith('/guest') ? content : host,
  }));
  await page.goto('https://chat.example/');
  await page.waitForFunction(() => window.messages.includes('ready'));
  await page.evaluate(code => frames[0].postMessage('open:' + JSON.stringify({ source: code, state: '{}' }), '*'), source);
  const frame = page.frameLocator('iframe');
  for (const [text, expected] of labels) {
    const element = frame.getByText(text, { exact: true });
    await element.waitFor();
    assert.equal(await select(page, element), expected, text);
  }
  const editors = await frame.locator('input,textarea').all();
  assert.equal(editors.length, fields);
  for (const editor of editors) {
    await editor.fill('Select this');
    await editor.selectText();
    assert.equal(await editor.evaluate(node => node.selectionEnd - node.selectionStart), 11);
  }
  await page.close();
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    await check(browser, `text("Default");
      text("Answer", true);
      html('<p class="selectable">Copy me</p><input value="Editable"><textarea>Notes</textarea>');`,
    [['Default', ''], ['Answer', 'Answer'], ['Copy me', 'Copy me']], 2);
    await check(browser, `component App
  view
    column
      text "Label"
      text "Code" user-select="text"`, [['Label', ''], ['Code', 'Code']]);
    console.log(engine.name(), 'passed');
  } finally {
    await browser.close();
  }
}
