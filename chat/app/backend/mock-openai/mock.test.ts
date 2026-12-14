// Mock GPT itself: its planner, its catalog of example replies, and the OpenAI API its server simulates

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { parseRichBlocks, buildFormattingPayload } from '../workers/lib/rich.mjs';
import { leafKinds } from '../../blocks.ts';
import { AGENT_CATALOG, CATALOG_DOMAINS, matchCatalogExample } from './catalog.mjs';
import { DEFAULT_MODEL, planCompletion } from './planner.mjs';
import { startMockOpenAI } from './server.mjs';

describe('the planner', () => {
  test('calls the tool a person asks for, past a mention of the agent, and otherwise answers', () => {
    const cases: Array<[string, string | null, Record<string, unknown>]> = [
      ['@nova poll: Lunch? Tacos, Ramen', 'create_poll', { question: 'Lunch?', choices: ['Tacos', 'Ramen'], multiple: false }],
      ['Make a poll: Which time works? 9am, 10am or noon', 'create_poll', { question: 'Which time works?', choices: ['9am', '10am', 'noon'], multiple: false }],
      ['poll: Order? 1. Soup, 2) Salad', 'create_poll', { question: 'Order?', choices: ['Soup', 'Salad'], multiple: false }],
      ['remind us in 15 minutes to bring water', 'schedule_message', { delayMinutes: 15, body: 'bring water' }],
      ['remember diet: vegetarian', 'remember', { key: 'diet', value: 'vegetarian' }],
      ['remember that Sam likes tea', 'remember', { key: 'sam-likes-tea', value: 'Sam likes tea' }],
      ['forget diet', 'forget', { key: 'diet' }],
      ['search for tents', 'search_messages', { query: 'tents' }],
      ['catch me up', 'summarize_thread', { count: 15 }],
      ['who is here?', 'get_conversation_info', {}],
      ['react to this', 'react_to_message', { messageId: 'm1', kind: 'like' }],
      ['Hello there', null, {}],
    ];
    for (const [prompt, tool, args] of cases) {
      const plan = planCompletion({ messages: [{ role: 'user', content: `Sam: ${prompt}` }], triggerId: 'm1' });
      expect([prompt, plan.toolCalls[0]?.name ?? null, plan.toolCalls[0]?.arguments ?? {}]).toEqual([prompt, tool, args]);
      expect([prompt, plan.reasoning.length > 0, tool === null ? plan.content.length > 0 : true]).toEqual([prompt, true, true]);
    }
  });

  test('answers from its tools\' results in plain words, saying which were declined and which failed', () => {
    const plan = planCompletion({
      messages: [{ role: 'user', content: 'Sam: poll and search, please' }],
      toolResults: [
        { name: 'search_messages', output: { query: 'tents', count: 0, matches: [] }, error: null },
        { name: 'create_poll', args: {}, denied: true, reason: 'Not now' },
        { name: 'remember', output: null, error: 'remember requires a key and a value' },
      ],
    });
    expect(plan.toolCalls).toEqual([]);
    expect(plan.content).toContain('I won’t make a poll (Not now)');
    expect(plan.content).toContain('I couldn’t remember it: remember requires a key and a value');
    expect(plan.content).not.toMatch(/create_poll|search_messages|`remember`/);
  });

  test('a request naming several kinds of part gets one card mixing just those, its button waiting on the choice', () => {
    const plan = planCompletion({ messages: [{ role: 'user', content: 'Sam: Give me options, a budget and a checklist for dinner on Friday' }] });
    const card = parseRichBlocks(plan.content).find(block => block.kind === 'card')!;
    const parts = card.lines.flatMap(line => line.leaves);
    expect([...new Set(parts.map((part: { kind: string }) => part.kind))]).toEqual(['choice', 'number', 'check', 'divider', 'button']);
    const go = parts.find((part: { kind: string; text: string }) => part.kind === 'button' && part.text === 'Go Ahead')!;
    expect([go.template, go.ready]).toEqual(['For dinner on Friday: {pick}, {budget}, {checked}', false]);
    // One kind of part alone is not a card of its own
    expect(parseRichBlocks(planCompletion({ messages: [{ role: 'user', content: 'Sam: Draft a weekend plan checklist' }] }).content).some(block => block.kind === 'card')).toBe(false);
  });

  test('the catalog\'s 12 examples, in 4 domains, are found by their prompts and together use every kind of block and card part within the reply budget', () => {
    expect([AGENT_CATALOG.length, CATALOG_DOMAINS.length, new Set(AGENT_CATALOG.map(e => e.id)).size]).toEqual([12, 4, 12]);
    const kinds = new Set<string>();
    for (const example of AGENT_CATALOG) {
      expect([example.id, matchCatalogExample(example.prompt, { exactOnly: true })?.id]).toEqual([example.id, example.id]);
      const plan = planCompletion({ messages: [{ role: 'user', content: `Sam: [example:${example.id}] ${example.prompt}` }] });
      if (/^(?:make a )?poll:/i.test(example.prompt)) {
        expect([example.id, plan.toolCalls[0]?.name]).toEqual([example.id, 'create_poll']);
        kinds.add('poll_card');
        continue;
      }
      const blocks = parseRichBlocks(plan.content);
      blocks.forEach(block => kinds.add(block.kind));
      blocks.flatMap(block => block.lines).forEach(line => line.leaves.forEach((part: { kind: string }) => kinds.add(`card: ${part.kind}`)));
      const payload = buildFormattingPayload({ blocks, thinking: plan.reasoning, thinkingMs: 500, model: DEFAULT_MODEL });
      expect([example.id, payload.blocks.length, JSON.stringify(payload).length <= 7800]).toEqual([example.id, blocks.length, true]);
    }
    expect(matchCatalogExample('Hello there', { exactOnly: true })).toBeFalsy();
    expect([...kinds].sort()).toEqual([
      'callout', 'card', ...Object.keys(leafKinds).map(kind => `card: ${kind}`).sort(), 'checklist', 'heading', 'list', 'ordered', 'paragraph', 'poll_card', 'table',
    ]);
  });
});

describe('the server', () => {
  let mock: Awaited<ReturnType<typeof startMockOpenAI>>;
  const post = (path: string, body: unknown): Promise<Response> => fetch(`${mock.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  beforeAll(async () => {
    mock = await startMockOpenAI({ port: 0, delayMs: 0 });
  });

  beforeEach(async () => {
    await post('/debug/reset', {});
  });

  afterAll(async () => {
    await mock.close();
  });

  test('answers as OpenAI does: its health, its models, and a completion whole or streamed', async () => {
    expect(await (await fetch(`${mock.url}/health`)).json()).toMatchObject({ ok: true, provider: 'mock-gpt', models: [DEFAULT_MODEL, 'mock-gpt-5-mini'] });
    expect((await (await fetch(`${mock.v1Url}/models`)).json()).data.map((m: { id: string }) => m.id)).toEqual([DEFAULT_MODEL, 'mock-gpt-5-mini']);

    const whole = await (await post('/v1/chat/completions', { model: DEFAULT_MODEL, messages: [{ role: 'user', content: 'Sam: Share a TypeScript code example' }] })).json();
    expect([whole.choices[0].finish_reason, whole.choices[0].message.content.includes('```ts'), whole.usage.completion_tokens_details.reasoning_tokens > 0]).toEqual(['stop', true, true]);
    const tool = await (await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'Sam: search for tents' }] })).json();
    expect([tool.choices[0].finish_reason, tool.choices[0].message.tool_calls[0].function.name]).toEqual(['tool_calls', 'search_messages']);

    const streamed = await (await post('/v1/chat/completions', { model: 'mock-gpt-5-mini', stream: true, messages: [{ role: 'user', content: 'Sam: search for tents' }] })).text();
    const events = streamed.split('\n').filter(line => line.startsWith('data: ') && line !== 'data: [DONE]').map(line => JSON.parse(line.slice(6)));
    expect([events.some(e => e.choices[0]?.delta?.reasoning_content), events.some(e => e.choices[0]?.delta?.tool_calls), events.at(-1).usage.total_tokens > 0, streamed.trimEnd().endsWith('data: [DONE]')])
      .toEqual([true, true, true, true]);
  });

  test('refuses a request with no messages and a route it does not serve, and answers a browser\'s preflight', async () => {
    expect((await post('/v1/chat/completions', { model: DEFAULT_MODEL })).status).toBe(400);
    expect((await fetch(`${mock.url}/v2/anything`)).status).toBe(404);
    const preflight = await fetch(`${mock.v1Url}/chat/completions`, { method: 'OPTIONS' });
    expect([preflight.status, preflight.headers.get('access-control-allow-origin')]).toEqual([204, '*']);
  });

  test('its debug routes record requests, fail the next ones, and set its pace', async () => {
    expect(await (await post('/debug/fail-next', { count: 1, status: 429 })).json()).toEqual({ ok: true, failNext: { remaining: 1, status: 429 } });
    const failed = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'Sam: hi' }] });
    expect([failed.status, failed.headers.get('retry-after')]).toEqual([429, '0']);
    expect((await (await fetch(`${mock.url}/debug/requests`)).json()).requests.map((r: { messageCount: number }) => r.messageCount)).toEqual([1]);
    expect(await (await post('/debug/config', { delayMs: 5, stallAfterChunks: 3, noFinalNewline: true, garbleFirst: true })).json()).toEqual({ ok: true, delayMs: 5, stallAfterChunks: 3, noFinalNewline: true, garbleFirst: true });
  });
});
