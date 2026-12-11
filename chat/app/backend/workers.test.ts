// The notify and unfurl workers (`workers/notify.mjs`, `workers/unfurl.mjs`) against a `snapback6 dev` of the pinned
// Snapback 6: whom a message notifies, and which links get a preview, from pages a server here serves. Each wait is
// for a worker's report of how an effect settled; a test makes the server's reads and ops fail through `faulty`.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceClient } from '@expo/snapback6';
import { orThrow, partitions } from './generated';
import { chat, events, faulty, people, text, useDev } from './test/dev';
import { startNotify } from './workers/notify.mjs';
import { startUnfurl } from './workers/unfurl.mjs';

const harness = useDev();
const stops: Array<() => unknown> = [];
let pages: Server;
let site: string;

beforeAll(async () => {
  pages = createServer((req, res) => {
    const html = (head: string): void => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<html><head>${head}</head><body>Hello</body></html>`);
    };
    switch (req.url) {
      case '/article':
        return html('<meta property="og:title" content="Trail guide"><meta name="description" content="Ten hikes"><meta content="https://img.example/t.png" property="og:image"><meta property="og:site_name" content="Hikes">');
      case '/bare':
        return html('<title> Just a title </title>');
      case '/long-image':
        return html(`<title>Long</title><meta name="description" content="${'d'.repeat(500)}"><meta property="og:image" content="https://img.example/${'x'.repeat(3400)}.png">`);
      case '/huge-image':
        return html(`<title>Huge</title><meta name="description" content="Short"><meta property="og:image" content="https://img.example/${'x'.repeat(5000)}.png">`);
      case '/huge-link':
        return html('<title>Never seen</title>');
      case '/far-title':
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(`<html><head>${' '.repeat(600 * 1024)}<title>Too far</title></head></html>`);
      case '/plain':
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end('Not a page');
      case '/stalled':
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.write('<html>');
      default:
        res.writeHead(404);
        return res.end();
    }
  });
  await new Promise<void>(resolve => pages.listen(0, '127.0.0.1', resolve));
  site = `http://127.0.0.1:${(pages.address() as { port: number }).port}`;
});

afterEach(async () => {
  await Promise.all(stops.splice(0).map(stop => stop()));
});

afterAll(async () => {
  pages.closeAllConnections();
  await new Promise(resolve => pages.close(resolve));
});

describe('notify', () => {
  test('a message notifies each other member once, saying whom it mentions, and a message gone by then notifies no one', async () => {
    const [, alex] = await people(harness, 'sam', 'alex', 'priya');
    await chat(harness, 'room', 'group', 'sam', 'alex', 'priya');
    const projectDir = mkdtempSync(join(tmpdir(), 'notify-test-'));
    const notify = start(onSettled => startNotify({ service: harness.dev.service, projectDir, waitMs: 50, onSettled }));
    orThrow(await alex!.ops.send('room', { ...text('m1', '@sam look'), mentions: ['sam'] }));
    expect(await notify.next()).toBe('notified');
    const lines = readFileSync(join(projectDir, 'data', 'notifications.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(lines.map(n => [n.to, n.from, n.chat, n.key, n.body, n.mentioned]).sort()).toEqual([['priya', 'alex', 'room', 'm1', '@sam look', false], ['sam', 'alex', 'room', 'm1', '@sam look', true]]);
    expect(new Set(lines.map(n => n.idempotencyKey)).size).toBe(1);

    await notify.stop();
    const missing = start(onSettled => startNotify({ service: gone(), projectDir, waitMs: 50, onSettled }));
    orThrow(await alex!.ops.send('room', text('m2', 'Again')));
    expect(await missing.next()).toBe('gone');
  });
});

describe('unfurl', () => {
  test('a link to an HTML page gets its title, description, image and site, from what the page says or its title and host', async () => {
    const [sam] = await people(harness, 'sam');
    await chat(harness, 'room', 'group', 'sam');
    const unfurl = start(onSettled => startUnfurl({ service: harness.dev.service, waitMs: 50, onSettled }));
    orThrow(await sam!.ops.send('room', link('m1', `Look ${site}/article`)));
    expect(await unfurl.next()).toBe('previewed');
    orThrow(await sam!.ops.send('room', link('m2', `${site}/bare and more`)));
    expect(await unfurl.next()).toBe('previewed');
    orThrow(await sam!.ops.send('room', link('m3', `${site}/long-image`)));
    expect(await unfurl.next()).toBe('previewed');
    orThrow(await sam!.ops.send('room', link('m4', `${site}/huge-image`)));
    expect(await unfurl.next()).toBe('previewed');
    sam!.client.attachPartition(partitions.chats('room'));
    await sam!.client.sync();
    const previews = Object.fromEntries(sam!.read.messages('room').map(m => [m._key, JSON.parse(m.link!)]));
    expect(previews.m1).toEqual({ url: `${site}/article`, title: 'Trail guide', description: 'Ten hikes', image: 'https://img.example/t.png', site: 'Hikes' });
    expect(previews.m2).toEqual({ url: `${site}/bare`, title: 'Just a title', description: null, image: null, site: '127.0.0.1' });
    expect([previews.m3.title, previews.m3.description, previews.m3.image.length > 3400]).toEqual(['Long', null, true]);
    expect([previews.m4.title, previews.m4.description, previews.m4.image]).toEqual(['Huge', 'Short', null]);
  });

  test('a text with no link, a page that is not HTML, one that fails, stalls or says nothing in its first 512 KiB gets no preview', async () => {
    const [sam] = await people(harness, 'sam');
    await chat(harness, 'room', 'group', 'sam');
    const unfurl = start(onSettled => startUnfurl({ service: harness.dev.service, waitMs: 50, pageTimeoutMs: 200, onSettled }));
    const cases: Array<[string, string]> = [
      ['No link here', 'no-link'], [`${site}/plain`, 'no-page'], [`${site}/missing`, 'no-page'], [`${site}/stalled`, 'no-page'], ['http://127.0.0.1:1/closed', 'no-page'],
      [`${site}/huge-link?${'q'.repeat(3900)}`, 'no-page'], [`${site}/far-title`, 'previewed'],
    ];
    for (const [i, [body, outcome]] of cases.entries()) {
      orThrow(await sam!.ops.send('room', link(`m${i}`, body)));
      expect([body, await unfurl.next()]).toEqual([body, outcome]);
    }
    sam!.client.attachPartition(partitions.chats('room'));
    await sam!.client.sync();
    expect(JSON.parse(sam!.read.messages('room').find(m => m._key === 'm6')!.link!).title).toBeNull();
  });

  test('a message that has a preview keeps it, one gone by then gets none, and a refusal for another reason fails the effect', async () => {
    const [sam] = await people(harness, 'sam');
    await chat(harness, 'room', 'group', 'sam');
    orThrow(await sam!.ops.send('room', link('m1', `${site}/article`)));
    orThrow(await harness.service.ops.attachPreview('room', { key: 'm1', preview: '{"title":"First"}' }));
    const unfurl = start(onSettled => startUnfurl({ service: harness.dev.service, waitMs: 50, onSettled }));
    expect(await unfurl.next()).toBe('had-preview');
    await unfurl.stop();

    const missing = start(onSettled => startUnfurl({ service: gone(), waitMs: 50, onSettled }));
    orThrow(await sam!.ops.send('room', link('m2', `${site}/article`)));
    expect(await missing.next()).toBe('gone');
    await missing.stop();

    const refused = start(onSettled => startUnfurl({ service: faulty(harness, { ops: { attachPreview: { refuse: 'BOOM' } } }), waitMs: 50, onSettled, onError: () => {} }));
    orThrow(await sam!.ops.send('room', link('m3', `${site}/article`)));
    expect(await refused.next()).toBe('failed: attachPreview refused: BOOM');
  });
});

// A worker that `begin` starts with the `onSettled` given it, whose outcomes `next` waits for in order: a failure as
// `failed: <why>`, so a test that expected something else shows the worker's error
function start(begin: (onSettled: (effect: unknown, outcome: string, error?: unknown) => void) => { stop(): Promise<void> }): { next(): Promise<string>; stop(): Promise<void> } {
  const outcomes = events<string>();
  const worker = begin((_effect, outcome, error) => outcomes.push(outcome === 'failed' ? `failed: ${error instanceof Error ? error.message : String(error)}` : outcome));
  stops.push(() => worker.stop());
  return { next: () => outcomes.next('the worker to settle an effect'), stop: () => worker.stop() };
}

// A service client on which every message reads as gone
function gone(): ServiceClient {
  return faulty(harness, { reads: { messageText: () => ({ data: { row: null } }) } });
}

// A text whose sender's app saw a link in it
function link(key: string, body: string): ReturnType<typeof text> {
  return { ...text(key, body), hasLink: true };
}
