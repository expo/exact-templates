// Two people chatting through the backend, each in their own browser, on real time: what `test web` cannot show,
// as it drives one app. It starts its own backend with its store in memory (`bun dev.mjs --memory`), builds the web
// app for that server, serves it, and opens it twice: Sam in one browser and Alex in the other.
//
//   bun two-people.e2e.mjs
//
// It needs `bun snapback6.mjs` and `bun run codegen` in `backend/`, and Playwright's Chromium (the Exact checkout's
// `playwright-core`).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const here = import.meta.dirname;
const { chromium } = await import(join(here, '.exact/checkout/node_modules/playwright-core/index.mjs'));
const children = [];
const site = mkdtempSync(join(tmpdir(), 'chat-two-people-'));
let browser;

try {
  const backend = await start('bun', ['dev.mjs', '--memory', '--port', String(await freePort())], join(here, 'backend'), /Chat's backend: (http:\/\/\S+),/);
  await run('bun', ['exact.mjs', 'web-build', '--out', site], { ...process.env, EXACT_BACKEND_ORIGIN: backend });
  const page = await start('bun', ['exact.mjs', 'serve', site, '--port', String(await freePort())], here);

  browser = await chromium.launch();
  const sam = await open(page);
  await sam.getByTestId('conversation-alex').click();
  await sam.getByTestId('receipt-seed-12').waitFor();

  step('A late read receipt stays under the latest bubble without moving either message');
  await sam.getByTestId('composer').fill('Hi');
  await sam.getByTestId('send').click();
  const latest = sam.locator('[data-testid^="bubble-sent-"]');
  const previous = sam.getByTestId('bubble-seed-12');
  const receipts = sam.locator('[data-testid^="receipt-"]');
  await latest.waitFor();
  await sam.getByTestId('send-flight').waitFor({ state: 'detached' });
  assert.equal(await receipts.count(), 0);
  const positions = () => Promise.all([previous.boundingBox(), latest.boundingBox()]);
  const pending = await positions();
  assert.ok(pending[0] && pending[1]);
  const words = sam.locator('[data-testid^="outgoing-text-bubble-sent-"]');
  const sentRow = sam.locator('[data-testid^="row-sent-"]').filter({ has: words });
  const rowHeight = async () => (await sentRow.boundingBox()).height;
  const pendingHeight = await rowHeight();

  const alex = await open(page);
  // Alex's browser is Alex: the account menu's switch
  await alex.getByTestId('account').click();
  await alex.getByTestId('account-alex').click();
  await alex.getByTestId('conversation-sam').waitFor();
  const delivered = await visibleReceipt(sam, 'Delivered');
  assert.deepEqual(await positions(), pending);
  step('Alex can preview the message while it still says Delivered');
  await alex.getByTestId('conversation-sam').click({ button: 'right' });
  const preview = alex.getByTestId('peek-preview').filter({ hasText: 'Hi' });
  await preview.waitFor();
  assert.equal(await receipts.innerText(), 'Delivered');
  await preview.click();
  await alex.getByTestId('composer').waitFor();
  const label = await visibleReceipt(sam, 'Read');
  assert.equal(label.y, delivered.y);
  assert.ok(Math.abs(label.x + label.width - delivered.x - delivered.width) < 1);
  assert.equal(await receipts.count(), 1);
  assert.deepEqual(await positions(), pending);
  const body = await words.boundingBox();
  assert.ok(body && label.y >= body.y + body.height);
  assert.ok(label.x + label.width <= pending[1].x + pending[1].width);
  const theirs = (page, text) => page.locator('[data-testid^="incoming-text-"]', { hasText: text });
  const typing = (page) => page.getByTestId('typing-indicator');

  step('Alex types, and Sam sees them typing');
  await alex.getByTestId('composer').pressSequentially('On my way', { delay: 50 });
  await typing(sam).waitFor({ timeout: 5000 });
  assert.equal(await receipts.count(), 1);

  step('Alex sends and the receipt goes away without shrinking the preceding row');
  await alex.getByTestId('send').click();
  await theirs(sam, 'On my way').waitFor({ timeout: 5000 });
  await receipts.waitFor({ state: 'detached', timeout: 5000 });
  assert.equal(await rowHeight(), pendingHeight);
  await typing(sam).waitFor({ state: 'detached', timeout: 5000 });

  step('Sam answers; Alex, at the end of the conversation, reads it, and Sam sees Read');
  await sam.getByTestId('composer').pressSequentially('See you soon', { delay: 20 });
  await sam.getByTestId('send').click();
  await theirs(alex, 'See you soon').waitFor({ timeout: 5000 });
  await sam.locator('[data-testid^="receipt-"]', { hasText: /^Read/ }).waitFor({ timeout: 5000 });

  step('Alex empties the field, and the typing goes');
  await alex.getByTestId('composer').pressSequentially('Hmm', { delay: 50 });
  await typing(sam).waitFor({ timeout: 5000 });
  for (let i = 0; i < 3; i++) {
    await alex.getByTestId('composer').press('Backspace');
  }
  await typing(sam).waitFor({ state: 'detached', timeout: 5000 });

  step('Alex stops typing without a word, and the server forgets them within about 4 seconds');
  await alex.getByTestId('composer').pressSequentially('Wait', { delay: 50 });
  await typing(sam).waitFor({ timeout: 5000 });
  const paused = Date.now();
  await typing(sam).waitFor({ state: 'detached', timeout: 10000 });
  assert.ok(Date.now() - paused >= 2500, `the typing went ${Date.now() - paused} ms after the last key, before the server could have forgotten it`);

  step('Alex leaves the conversation with words in the field, and the typing goes');
  await alex.getByTestId('composer').pressSequentially('!', { delay: 50 });
  await typing(sam).waitFor({ timeout: 5000 });
  await alex.goBack();
  await typing(sam).waitFor({ state: 'detached', timeout: 5000 });
  step('Nova keeps the live poll below the explanation, including after a vote');
  await sam.goBack();
  await sam.getByTestId('conversation-nova').click();
  await sam.getByTestId('chip-poll').click();
  const answer = sam.locator('[data-testid^="agent-row-sent-"]');
  const card = answer.locator('[data-testid^="poll-card-"]');
  await card.waitFor({ timeout: 10000 });
  await answer.locator('[data-testid^="agent-actions-"]').waitFor();
  const checkPoll = async () => {
    const [text, poll, footer] = await answer.evaluate((row) =>
      ['agent-body-', 'poll-card-', 'agent-footer-'].map((prefix) =>
        row.querySelector(`[data-testid^="${prefix}"]`).getBoundingClientRect().toJSON()));
    assert.ok(text.height > 0 && text.bottom <= poll.top && poll.bottom <= footer.top);
  };
  await checkPoll();
  await card.getByText('Ridge Trail', { exact: true }).click();
  await card.getByText('1 vote', { exact: true }).waitFor();
  await checkPoll();
  console.log('ok: two people chatted through the backend');
} finally {
  await browser?.close();
  for (const child of children) {
    child.kill('SIGTERM');
  }
  rmSync(site, { recursive: true, force: true });
}

// A receipt has a layout box during its delay and fade. Measure it once it is readable.
async function visibleReceipt(page, prefix) {
  const box = await page.waitForFunction((prefix) => {
    const label = document.querySelector('[data-testid^="receipt-"]');
    if (label?.textContent.startsWith(prefix) && getComputedStyle(label).opacity === '1') {
      return label.getBoundingClientRect().toJSON();
    }
    return false;
  }, prefix, { timeout: 5000 });
  return box.jsonValue();
}

function step(what) {
  console.log(`- ${what}`);
}

async function open(url) {
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  page.on('pageerror', (e) => console.log(`page error: ${e.message}`));
  await page.goto(url);
  await page.getByTestId('conversation-alex').waitFor({ timeout: 10000 });
  return page;
}

/**
 * Starts a server and answers the first URL it prints (the first group of `printed`); its log is read to its end, so
 * that it never stalls on a full pipe
 */
function start(command, args, cwd, printed = /(https?:\/\/\S+)/) {
  const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
  children.push(child);
  return new Promise((resolve, reject) => {
    child.once('exit', (code) => reject(new Error(`${command} ${args.join(' ')} exited (${code}) before it served`)));
    createInterface({ input: child.stdout }).on('line', (line) => {
      const url = printed.exec(line)?.[1];
      if (url !== undefined) {
        resolve(url.replace(/\/$/, ''));
      }
    });
  });
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: here, env, stdio: ['ignore', 'ignore', 'inherit'] });
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} exited (${code})`))));
  });
}

function freePort() {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}
