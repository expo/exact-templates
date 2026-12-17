// The agent's libraries (`workers/lib/`): its rich replies (read by the app's `blocks.ts`) and its model client, which these tests run
// against Mock GPT (`mock-openai/server.mjs`) on a free port. Mock GPT's own tests are in `mock-openai/`.

import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { dropBoard, saveDrops } from '../board.ts';
import { applyCardState, leafKinds, readBlock } from '../blocks.ts';
import { parseFormatting } from '../formatting.ts';
import type { UiLeaf } from '../model.ts';
import { startAppleModel } from './apple-model/server.mjs';
import { generateDesign, designRequest, preview } from './studio/design.mjs';
import orbit from './studio/orbit.contract' with { type: 'text' };
import { openProgram } from './studio/runtime.mjs';
import { startMockOpenAI } from './mock-openai/server.mjs';
import { buildSystemPrompt, generateTurn, loadProviderConfig, resolveEffectiveModel, resolveModel } from './workers/lib/providers.mjs';
import { buildFormattingPayload, parseRichBlocks, toPlainText } from './workers/lib/rich.mjs';
import { APPROVALS, TOOL_DEFS } from './workers/lib/tools.mjs';

describe('an editable design', () => {
  test('a Contract view can change state, restore it and branch on a value', async (): Promise<void> => {
    const code = [
      'component App',
      '  state n = 1',
      '  action add',
      '    n = n + 2',
      '  view',
      '    column gap=4',
      '      if n > 2',
      '        text `Total ${n}`',
      '      button press=add',
      '        text "Add two"',
    ].join('\n');
    const vm = await openProgram(code);
    try {
      expect(vm.first.html).not.toContain('Total');
      const result = vm.act({ index: 0 });
      expect(result.html).toContain('Total 3');
      const restored = await openProgram(code, result.state);
      try {
        expect(restored.act({ index: 0 }).html).toContain('Total 5');
      } finally {
        restored.close();
      }
    } finally {
      vm.close();
    }
  });

  test('a diagram needs independent controls that change the drawing', async (): Promise<void> => {
    const stuck = orbit.replace('r=radius', 'r=18');
    await expect(preview(stuck)).rejects.toThrow('drawing');
    await expect(preview(orbit.replace('value=radius', 'value=distance'))).rejects.toThrow('own state');
    const reply = await generateDesign('Draw a planet with a slider', (_: unknown, _signal: AbortSignal, send: (text: string) => void): void => {
      send('Here is the component.\n\n' + orbit);
    }, new AbortController().signal);
    const [card] = parseRichBlocks(reply);
    expect(JSON.parse(card!.design).source).toBe(orbit.trim());
  });

  test('typed helper code runs inside the card and markup is refused', async (): Promise<void> => {
    const drafts = ['html("<button>Fake</button>")', 'const step: number = 17; title("Prime"); s.n ??= 1; button(s.n, () => s.n += step);'];
    const reply = await generateDesign('Make a custom counter', (_: unknown, _signal: AbortSignal, send: (text: string) => void): void => {
      send(drafts.shift()!);
    }, new AbortController().signal);
    const [card] = parseRichBlocks(reply);
    expect(card!.title).toBe('Prime');
    const vm = await openProgram(JSON.parse(card!.design).source);
    try {
      expect(vm.act({ index: 0 }).html).toContain('18');
    } finally {
      vm.close();
    }
  });

  test('a program invents a layout and a rule, then resumes from this reader’s own state', async (): Promise<void> => {
    const source = [
      's.r ??= 2;',
      'html(`<svg><circle r="${s.r}"/></svg>`);',
      'row(()=>{metric(s.r*s.r,"Area in π"); button("Triple radius",()=>s.r*=3)});',
    ].join('\n');
    const reply = '```ui\n' + JSON.stringify({ title: 'Ripple', program: source }) + '\n```';
    expect(toPlainText(reply)).toBe('Ripple\nInteractive design');
    const stored = buildFormattingPayload({ blocks: parseRichBlocks(reply) });
    const block = readBlock(JSON.parse(JSON.stringify(stored)).blocks[0], 0);
    const original = await openProgram(JSON.parse(block.design).source);
    let saved: string;
    try {
      expect(original.first.html).toContain('r="2"');
      const after = original.act({ index: 0 });
      expect(after.html).toContain('r="6"');
      expect(after.html).toContain('<strong>36</strong>');
      saved = after.state;
    } finally {
      original.close();
    }
    const map = new Map([['design:m:b-0', saved]]);
    const resume = JSON.parse(applyCardState([block], 'm', map)[0]!.design);
    const next = await openProgram(resume.source, resume.state);
    try {
      expect(next.first.html).toContain('r="6"');
      expect(next.act({ index: 0 }).html).toContain('r="18"');
      expect(applyCardState([block], 'another', map)[0]!.design).toBe(block.design);
    } finally {
      next.close();
    }
  });

  test('only a working revision is sent after a failed preview', async (): Promise<void> => {
    const drafts = ['button("Go",()=>{})', 'title("Echo");s.n??=1;button(s.n,()=>s.n*=2)'];
    const prompts: string[] = [];
    const result = await generateDesign('Make a custom echo toy', (turn: { prompt: string }, _: AbortSignal, send: (text: string) => void): void => {
      prompts.push(turn.prompt);
      send(drafts.shift()!);
    }, new AbortController().signal);
    expect(prompts[1]).toContain('visibly change');
    const [block] = parseRichBlocks(result);
    expect(block!.title).toBe('Echo');
    expect(block!.design).not.toContain('Go');
    const revision = designRequest('Add a way to halve the value', [
      { role: 'user', content: 'Sam: Make a custom echo toy' },
      { role: 'assistant', content: toPlainText(result) + '\n```ui\n' + JSON.stringify({ program: JSON.parse(block!.design).source }) + '\n```' },
      { role: 'user', content: 'Sam: Add a way to halve the value' },
    ]);
    expect(revision.source).toContain('s.n*=2');
    expect(revision.prompt).toContain('halve the value');
  });

  test('an edited game can reuse the native board rule with custom marks and a different size', async (): Promise<void> => {
    const board = await openProgram([
      's.cells ??= Array(16).fill(""); s.n ??= 0;',
      'grid(4,()=>s.cells.forEach((v,i)=>button(v,()=>s.cells[i]=["♥","★"][s.n++%2])));',
      'text(lineResult(s.cells));',
    ].join('\n'));
    try {
      for (const index of [12, 0, 13, 2, 14, 8]) {
        expect(board.act({ index }).html).not.toContain('wins');
      }
      expect(board.act({ index: 15 }).html).toContain('♥ wins');
    } finally {
      board.close();
    }
  });

  test('a program cannot call the host or monopolize the next design', async (): Promise<void> => {
    const probe = await openProgram('text([typeof window,typeof document,typeof fetch,typeof Bun,typeof process,typeof postMessage].join(","))');
    try {
      expect(probe.first.html).toBe('<p>' + Array(6).fill('undefined').join(',') + '</p>');
    } finally {
      probe.close();
    }
    await expect(preview('while(true){}')).rejects.toThrow();
    await expect(preview('button("Stop",()=>{while(true){}})')).rejects.toThrow();
    await expect(preview('s.v="a".repeat(4001);text(s.v)')).rejects.toThrow();
    await expect(preview('title("Next");s.n??=0;button(s.n,()=>s.n++)')).resolves.toBe('Next');
  });
});

describe('rich replies', () => {
  test('Markdown, callouts, reminders, tables and cards become typed blocks, and what does not parse is dropped', () => {
    const markdown = [
      '## Plan',
      'First **bold**',
      'words.',
      '- one',
      '- two',
      '1. first',
      '- [x] packed',
      '- [ ] tent',
      '```ts',
      'const x = 1;',
      '```',
      '| Item | Cost |',
      '|---|---|',
      '| Tent | 120 |',
      '> [!warning] Heads up',
      '> Rain at noon',
      '',
      '> [!reminder|key=water|mins=15] Bring water',
      '```ui',
      '{"title":"Week","lines":[[{"kind":"metric","text":"Miles","value":"12"},{"kind":"meter","text":"Goal","percent":250}],[{"kind":"not_a_kind"}]]}',
      '```',
      '```ui',
      '{"kind":"kpi_grid","rows":[{"key":"Miles","value":"12"}]}',
      '```',
      '```ui',
      '{broken',
      '```',
    ].join('\n');
    const blocks = parseRichBlocks(markdown, [{ senderName: 'Alex', body: 'Pack the tent' }]);
    expect(blocks.map(b => b.kind)).toEqual(['heading', 'paragraph', 'list', 'ordered', 'checklist', 'code', 'table', 'callout', 'card', 'card', 'citations']);
    expect(blocks[1]!.text).toBe('First bold words.');
    expect(blocks[4]!.items.map((i: { checked: boolean }) => i.checked)).toEqual([true, false]);
    expect([blocks[6]!.title, blocks[6]!.rows[0].key, blocks[6]!.rows[0].value]).toEqual(['Item · Cost', 'Tent', '120']);
    expect([blocks[7]!.tone, blocks[7]!.title, blocks[7]!.text]).toEqual(['warning', 'Heads up', 'Rain at noon']);
    // The reminder is a card: a mark with its time, and a badge
    expect(blocks[8]!.lines[0].leaves.map((p: { kind: string; text: string }) => [p.kind, p.text])).toEqual([['mark', 'Bring water'], ['badge', 'In 15 min']]);
    // A card keeps its parts, the bar's percent within 0 to 100; a part of no known kind is left out, and a line left
    // with none goes; a fixed widget of old (`kind` and no lines) is no card at all
    expect([blocks[9]!.title, blocks[9]!.lines.length, blocks[9]!.lines[0].leaves.map((p: { kind: string }) => p.kind), blocks[9]!.lines[0].leaves[1].percent]).toEqual(['Week', 1, ['metric', 'meter'], 100]);
    expect([blocks[10]!.rows[0].key, blocks[10]!.rows[0].value]).toEqual(['Alex', 'Pack the tent']);
  });

  test('a reply holding a line no block takes, or cut anywhere, still parses; a fence may say more after its language', () => {
    expect(parsedApart('> [!note] Heads up\nSee below')).toEqual([['paragraph', '> [!note] Heads up See below']]);
    expect(parsedApart('> [!ti')).toEqual([['paragraph', '> [!ti']]);
    expect(parsedApart('```js title=x\nlet a;\n```')).toEqual([['code', 'let a;']]);
  });

  test('each kind of block reads as plain text, for search, previews and reading aloud', () => {
    const card = (lines: unknown[][]): string => ['```ui', JSON.stringify({ title: 'Trip', lines }), '```'].join('\n');
    const markdown = [
      '## Plan',
      '- [x] packed',
      '1. first',
      '- one',
      '> [!tip] Hint',
      '> Go early',
      '',
      '> [!reminder|key=w|mins=5] Drink',
      card([
        [{ kind: 'metric', text: 'Miles', value: '12', delta: '+2' }, { kind: 'badge', text: 'Easy' }],
        [{ kind: 'mark', status: 'added', text: 'Start', sub: 'Trailhead' }],
        [{ kind: 'number', name: 'pace', text: 'Pace', num: 3, unit: 'mph' }],
        [{ kind: 'check', text: 'Tent', checked: true }, { kind: 'choice', name: 'day', text: 'Saturday' }],
        [{ kind: 'button', text: 'Go', send: 'Go at {pace}' }],
      ]),
    ].join('\n');
    expect(toPlainText(markdown).split('\n\n')).toEqual([
      'Plan', '[x] packed', '1. first', '• one', 'Hint: Go early', 'Drink · In 5 min',
      'Trip\nMiles: 12 (+2) · Easy\n+ Start — Trailhead\nPace: 3 mph\n[x] Tent · ( ) Saturday',
    ]);
    expect(toPlainText('Plain words')).toBe('Plain words');
    expect(toPlainText('   ')).toBe('');
  });

  test('an oversized reply keeps its formatting within the budget', (): void => {
    const blocks = Array.from({ length: 24 }, (_, i) => ({ kind: 'paragraph', text: 'x'.repeat(400), id: `b-${i}` }));
    const big = { blocks, thinking: 'y'.repeat(3000), steps: Array.from({ length: 20 }, (_, i) => ({ id: `s${i}` })) };
    const trimmed = buildFormattingPayload(big);
    expect([JSON.stringify(trimmed).length <= 7800, trimmed.blocks.length]).toEqual([true, 12]);
    const huge = buildFormattingPayload({ ...big, blocks: blocks.map(b => ({ ...b, text: 'x'.repeat(2000) })) });
    expect([huge.blocks.length, huge.thinking, huge.steps]).toEqual([3, '', []]);
    expect(new TextEncoder().encode(JSON.stringify(huge)).length).toBeLessThanOrEqual(7800);
    const unicode = buildFormattingPayload({ ...big, blocks: blocks.map(b => ({ ...b, text: 'あ'.repeat(1000) })) });
    expect(unicode.blocks.map((block: { id: string }): string => block.id)).toEqual(['b-0', 'b-1']);
    expect(new TextEncoder().encode(JSON.stringify(unicode)).length).toBeLessThanOrEqual(7800);
  });
});

describe('the model\'s tools', () => {
  test('each tool is a function the model can call, and the ones that change the conversation say what a member approves', () => {
    expect(TOOL_DEFS.map(t => [t.name, typeof t.description, t.parameters.type])).toEqual(TOOL_DEFS.map(t => [t.name, 'string', 'object']));
    expect([...APPROVALS.keys()].sort()).toEqual(['create_poll', 'schedule_message']);
    expect(APPROVALS.get('create_poll')!({ question: 'Lunch?' })).toBe('Create poll “Lunch?”');
    expect(APPROVALS.get('schedule_message')!({ delayMinutes: 5, body: 'Stretch' })).toBe('Schedule message in 5 min: “Stretch”');
    expect(APPROVALS.get('schedule_message')!({})).toBe('Schedule message in ? min: “”');
  });
});

describe('the model client', () => {
  let mock: Awaited<ReturnType<typeof startMockOpenAI>>;
  const config = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({ apiKey: '', baseUrl: mock.v1Url, model: 'mock-gpt-5-thinking', retryDelayMs: 1, idleTimeoutMs: 1000, ...overrides });
  const debug = (path: string, body: unknown): Promise<Response> => fetch(`${mock.url}/debug/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const ask = (prompt: string, { overrides = {}, toolResults = [], signal = new AbortController().signal }: { overrides?: Record<string, unknown>; toolResults?: unknown[]; signal?: AbortSignal } = {}) => {
    const thinking: string[] = [];
    const chunks: string[] = [];
    const turn = generateTurn({
      config: config(overrides),
      systemPrompt: 'You are Nova.',
      messages: [{ role: 'user', content: `Sam: ${prompt}` }],
      toolResults,
      ctx: {},
      signal,
      onThinking: (delta: string) => thinking.push(delta),
      onChunk: (delta: string) => chunks.push(delta),
    });
    return { turn, thinking, chunks };
  };
  const requests = async (): Promise<number> => (await (await fetch(`${mock.url}/debug/requests`)).json()).requests.length;

  beforeAll(async () => {
    mock = await startMockOpenAI({ port: 0, delayMs: 0 });
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/debug/reset`, { method: 'POST' });
  });

  afterAll(async () => {
    await mock.close();
  });

  test('a next step comes from the model and stays out of the answer and its spoken text', async (): Promise<void> => {
    using project = mkdtempDisposableSync(join(tmpdir(), 'chat-step-test-'));
    const text = 'Help me rehearse the salary conversation.';
    const apple = await startAppleModel({
      port: 0, feedbackDir: project.path,
      generate(input: { prompt: string }, _signal: AbortSignal, send: (delta: string | { nextStep: string }) => void): void {
        send('After a successful project.');
        if (input.prompt.includes('raise')) {
          send({ nextStep: text });
        }
      },
    });
    try {
      const overrides = { baseUrl: apple.v1Url, model: 'apple-foundation' };
      for (const [prompt, expected] of [['When should I ask for a raise?', [text]], ['What is a milestone?', []]] as const) {
        const { turn } = ask(prompt, { overrides });
        const answer = (await turn).text!;
        expect(toPlainText(answer)).toBe('After a successful project.');
        const saved = buildFormattingPayload({ blocks: parseRichBlocks(answer) });
        const reply = parseFormatting(JSON.stringify(saved));
        expect(reply.blocks.map((block): string => block.kind)).toEqual(['paragraph']);
        expect(reply.followups).toEqual(expected);
      }
      expect(await Bun.file(join(project.path, 'data/designs.sqlite')).exists()).toBe(false);
    } finally {
      await apple.close();
    }
  });

  test('poll confirmations stay out of subsequent answers and model history', async (): Promise<void> => {
    const suffix = 'Done: the message is acknowledged, and the context is preserved as requested.';
    const prompt = { role: 'user', content: 'Sam: Make a poll: Lunch? Salad or Soup' };
    const question = { role: 'assistant', content: 'Lunch?' };
    const inputs: unknown[] = [];
    const apple = await startAppleModel({
      port: 0,
      generate(input: { history: unknown[] }, _signal: AbortSignal, send: (text: string) => void): void {
        inputs.push(input.history);
        for (const letter of 'Hello.' + suffix) {
          send(letter);
        }
      },
    });
    try {
      const settings = config({ baseUrl: apple.v1Url, model: 'apple-foundation' });
      const poll = await ask('Make a poll: Lunch? Salad or Soup', {
        overrides: settings, toolResults: [{ name: 'create_poll', output: { question: question.content } }],
      }).turn;
      const messages = [prompt, question, { role: 'assistant', content: poll.text }];
      const previous = { role: 'user', content: 'Sam: What were the poll options?' };
      const chunks: string[] = [];
      const reply = await generateTurn({
        config: settings, ctx: {}, systemPrompt: 'You are Nova.', toolResults: [],
        messages: [...messages, ...messages, previous, { role: 'assistant', content: 'Hello.' + suffix }, previous],
        signal: new AbortController().signal,
        onChunk(chunk: string): void { chunks.push(chunk); },
      });
      expect(inputs).toEqual([[prompt, question, previous, { role: 'assistant', content: 'Hello.' }]]);
      expect(chunks.join('')).toBe('Hello.');
      expect(reply.text).toBe('Hello.');
      expect(parseFormatting({ blocks: [{ kind: 'paragraph', text: 'Hello.' + suffix }] }).blocks[0]?.text).toBe('Hello.');
      expect(parseFormatting({ blocks: [{ kind: 'code', text: 'Hello.' + suffix }] }).blocks[0]?.text).toBe('Hello.' + suffix);
    } finally {
      await apple.close();
    }
  });

  test('the Mac provider streams the current conversation and keeps commands under the worker’s control', async (): Promise<void> => {
    type Request = { instructions: string; history: { role: string; content: string }[]; prompt: string; short: boolean };
    const inputs: Request[] = [];
    const apple = await startAppleModel({
      port: 0,
      generate(input: Request, _signal: AbortSignal, send: (text: string) => void): void {
        inputs.push(input);
        send('A ');
        send('blue jay.');
      },
    });
    try {
      const overrides = { baseUrl: apple.v1Url, model: 'apple-foundation' };
      const ctx = { config: { instructions: '[model:mock-gpt-5-mini]' }, memory: [{ key: 'park', value: 'Oak Park' }] };
      const history = [{ role: 'user', content: 'Sam: A blue bird visited.' }, { role: 'assistant', content: 'Where?' }];
      const chunks: string[] = [];
      const reply = await generateTurn({
        config: config(overrides), ctx, systemPrompt: buildSystemPrompt(ctx), toolResults: [],
        messages: [
          { role: 'assistant', content: 'Action Plan\nItem · Owner · Status\nKickoff & goals: Sam · Ready' },
          ...history,
          { role: 'user', content: 'Sam: @Nova What bird did I find in the park?' },
        ],
        signal: new AbortController().signal,
        onChunk(chunk: string): void { chunks.push(chunk); },
      });
      expect(inputs).toEqual([{ instructions: expect.stringContaining('Oak Park'), history, prompt: 'What bird did I find in the park?', short: true, presentation: 'auto' }]);
      expect(inputs[0]!.instructions).not.toContain('[model:');
      expect(inputs[0]!.instructions).not.toContain('Answer in Markdown:');
      expect([chunks, reply.text, reply.reasoning, reply.toolCalls]).toEqual([['A ', 'blue jay.'], 'A blue jay.', undefined, undefined]);

      const poll = 'Make a poll: Lunch? Salad or Soup';
      expect((await ask(poll, { overrides }).turn).toolCalls).toEqual([{ name: 'create_poll', args: { question: 'Lunch?', choices: ['Salad', 'Soup'], multiple: false } }]);
      const declined = await ask(poll, { overrides, toolResults: [{ name: 'create_poll', denied: true }] }).turn;
      expect(declined.text).toContain('I won’t make a poll');
      expect(declined.toolCalls).toBeUndefined();
      expect((await ask('Remind us in 15 minutes to bring water', { overrides }).turn).toolCalls).toEqual([{ name: 'schedule_message', args: { body: 'bring water', delayMinutes: 15 } }]);
      expect((await ask('[example:ex-004]', { overrides }).turn).text).toContain('```ui');
      expect(inputs).toHaveLength(1);
    } finally {
      await apple.close();
    }
  });

  test('a request for a chat app produces a conversation with two roles, separate from the reader’s own messages', async (): Promise<void> => {
    const design = { title: 'Park Loop', first: 'Lia', second: 'Nico', opening: 'Ride at dawn?', reply: 'I’ll bring coffee.', color: 'blue' };
    const apple = await startAppleModel({
      port: 0,
      generate(input: { presentation: string }, _signal: AbortSignal, send: (value: { card: string } | string) => void): void {
        send(input.presentation === 'chat' ? { card: JSON.stringify(design) } : 'Ordinary reply');
      },
    });
    try {
      const overrides = { baseUrl: apple.v1Url, model: 'apple-foundation' };
      for (const prompt of ['Make a chat app', 'Build a green messaging app for Lia and Nico to plan a ride']) {
        const reply = await ask(prompt, { overrides }).turn;
        expect(reply.toolCalls).toBeUndefined();
        const blocks = parseRichBlocks(reply.text);
        const saved = JSON.parse(JSON.stringify(buildFormattingPayload({ blocks })));
        const card = readBlock(saved.blocks[0], 0);
        expect(card.text).toBe('chat');
        expect(card.tone).toBe(prompt.includes('green') ? 'success' : 'info');
        expect(toPlainText(reply.text)).toBe('Park Loop\nLia: Ride at dawn?\nNico: I’ll bring coffee.');
        const mine = applyCardState([card], 'sample', new Map([['chat:sample:b-0', 'aMeet at six\nbYes!']]));
        expect(mine[0]!.rows.slice(2).map((row): string[] => [row.key, row.value])).toEqual([['Lia', 'Meet at six'], ['Nico', 'Yes!']]);
        expect(applyCardState(mine, 'sample', new Map([['chat:sample:b-0', '-']]))).toEqual([card]);
        expect(applyCardState([card], 'other', new Map([['chat:sample:b-0', 'aHi']]))).toEqual([card]);
      }
      for (const prompt of ['How do I build a chat app?', 'Show me code for a chat app', 'Write a plan to build a messaging app', 'Make a checklist for a chat app']) {
        expect((await ask(prompt, { overrides }).turn).text).toBe('Ordinary reply');
      }
    } finally {
      await apple.close();
    }
  });

  test('Nova saves a playable course, including the requested difficulty and sky, without exposing it in the spoken reply', async (): Promise<void> => {
    const design = { title: 'Prism Run', game: 'flight', sky: 'sunset', difficulty: 'easy', course: ['weave', 'left', 'right'] };
    const apple = await startAppleModel({
      port: 0,
      generate(input: { presentation: string }, _signal: AbortSignal, send: (value: { card: string } | string) => void): void {
        send(input.presentation === 'game' ? { card: JSON.stringify(design) } : 'Ordinary reply');
      },
    });
    try {
      const overrides = { baseUrl: apple.v1Url, model: 'apple-foundation' };
      const reply = await ask('Make me a 3D flying game', { overrides }).turn;
      const blocks = parseRichBlocks(reply.text);
      expect(blocks[0]!.text).toMatch(/^flight\/sunset\/\d+\/easy\/RCLCCLLCCRRC$/);
      expect(toPlainText(reply.text)).toBe('Prism Run\nFly through at least half the rings. Dodge the red crystals.');
      const saved = JSON.parse(JSON.stringify(buildFormattingPayload({ blocks })));
      expect(readBlock(saved.blocks[0], 0)).toEqual(blocks[0]!);
      saved.blocks[0].lines[0][0].sub += '/other';
      expect(readBlock(saved.blocks[0], 0).text).toBe('');
      const maze = await ask('Give me a hard marble maze in space', { overrides }).turn;
      expect(parseRichBlocks(maze.text)[0]!.text).toMatch(/^maze\/orbit\/\d+\/hard\//);
      const remix = await generateTurn({
        config: config(overrides), ctx: {}, systemPrompt: 'You are Nova.', toolResults: [],
        messages: [
          { role: 'assistant', content: toPlainText(maze.text) },
          { role: 'user', content: 'Sam: Make it easier' },
        ],
        signal: new AbortController().signal,
      });
      expect(parseRichBlocks(remix.text)[0]!.text).toMatch(/^maze\/sunset\/\d+\/easy\//);
      for (const prompt of ['What is a 3D game?', '[voice] Make a 3D game', 'Show me code for a marble maze', 'Give me a checklist for a 3D game', 'I like the game', 'Make it easier']) {
        expect((await ask(prompt, { overrides }).turn).text).toBe('Ordinary reply');
      }
    } finally {
      await apple.close();
    }
  });

  test('the local model records UI drafts and outcomes without unrelated conversation or speaker names', async (): Promise<void> => {
    using project = mkdtempDisposableSync(join(tmpdir(), 'chat-ui-test-'));
    const apple = await startAppleModel({
      port: 0, feedbackDir: project.path,
      generate(turn: { presentation: string }, _signal: AbortSignal, send: (text: string) => void): void {
        send(turn.presentation === 'design' ? 'button("Stuck",()=>{})' : 'Plain answer');
      },
    });
    try {
      const overrides = { baseUrl: apple.v1Url, model: 'apple-foundation' };
      for (const prompt of ['Good morning', 'How do I build a chat app?', '[voice] Make a game', 'Make a custom mixer', 'Make an interactive app', 'Make Connect 4']) {
        await ask(prompt, { overrides }).turn;
      }
      const path = join(project.path, 'data/designs.sqlite');
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const db = new Database(path, { readonly: true });
      try {
        expect(db.query('SELECT prompt, outcome, kind, json_array_length(rejected), rating FROM designs ORDER BY id').values()).toEqual([
          ['Make a custom mixer', 'failed', 'text', 2, null],
          ['Make an interactive app', 'text_only', 'text', 0, null],
          ['Make Connect 4', 'generated', 'contract', 0, null],
        ]);
      } finally {
        db.close();
      }
    } finally {
      await apple.close();
    }
  });

  test('four in a row drops pieces, stops on wins in all directions and undoes a move', async (): Promise<void> => {
    for (const [prompt, moves] of [
      ['Make connect 4', [0, 0, 1, 1, 2, 2, 3]],
      ['Play Connect Four', [6, 5, 6, 5, 6, 5, 6]],
      ['Make four in a row', [0, 1, 1, 2, 3, 2, 2, 3, 4, 3, 3]],
      ['Connect4', [6, 5, 5, 4, 3, 4, 4, 3, 2, 3, 3]],
    ] as const) {
      const [game] = parseRichBlocks((await ask(prompt).turn).text);
      expect(game!.text).toBe('drop');
      const source = game!.lines[0]!.leaves[0]!.copy;
      expect(source).toStartWith('component App');
      const board = await openProgram(source);
      try {
        expect(board.first.actions).toBe(9);
        const first = board.act({ index: moves[0] });
        const cells = JSON.parse(first.state).board;
        expect(cells).toHaveLength(42);
        expect(cells[35 + moves[0]]).toBe('A');
        for (const index of moves.slice(1, -1)) {
          expect(board.act({ index }).html).not.toContain('wins!');
        }
        const win = board.act({ index: moves.at(-1) });
        expect(win.html).toContain('Amber wins!');
        const native = dropBoard(win.state);
        expect(native.status).toBe('Amber wins');
        expect(native.moves).toBe(moves.join(''));
        expect(native.rows.flatMap(row => row.cells.filter(c => c.won))).toHaveLength(4);
        expect(JSON.parse(saveDrops(native.moves + '5'))).toEqual(JSON.parse(win.state));
        expect(board.act({ index: 5 }).state).toEqual(win.state);
        expect(board.act({ index: 7 }).html).not.toContain('wins!');
        expect(board.act({ index: 8 }).state).toEqual(board.first.state);
        for (let move = 0; move < 5; move++) {
          board.act({ index: 4 });
        }
        const full = board.act({ index: 4 });
        expect(board.act({ index: 4 }).state).toEqual(full.state);
      } finally {
        board.close();
      }
    }
  });

  test('a typed request to play gives a board and a programming question stays with the model', async (): Promise<void> => {
    const apple = await startAppleModel({
      port: 0,
      generate(_input: unknown, _signal: AbortSignal, send: (value: string) => void): void {
        send('Model reply');
      },
    });
    try {
      const overrides = { baseUrl: apple.v1Url, model: 'apple-foundation' };
      for (const prompt of ['Make tic tac toe', 'Let’s play tic-tac-toe', 'Can we play tictactoe together?', 'Noughts and crosses']) {
        const turn = await ask(prompt, { overrides }).turn;
        const board = parseRichBlocks(turn.text)[0]!.board;
        expect(board.rows).toHaveLength(3);
        expect(board.solo).toBe(true);
      }
      const pair = await ask('Build a 4x4 tic tac toe game for two players', { overrides }).turn;
      const board = parseRichBlocks(pair.text)[0]!.board;
      expect(board.rows).toHaveLength(4);
      expect(board.solo).toBe(false);
      for (const prompt of ['How do I make tic tac toe?', 'Explain tic-tac-toe strategy', 'Write tic tac toe in Python', '[voice] Make tic tac toe']) {
        expect((await ask(prompt, { overrides }).turn).text).toBe('Model reply');
      }
    } finally {
      await apple.close();
    }
  });

  test('generated controls recalculate results and check answers after a saved reply is read back', async (): Promise<void> => {
    const examples = {
      calculator: { title: 'Dinner', operation: 'split', first: 100, second: 3, tip: 24, unit: 'dollars' },
      goal: { title: 'Reading', current: 14, target: 40, unit: 'books' },
      quiz: { question: 'The red planet?', correct: 'Mars', alternatives: ['Jupiter', 'Mercury'], explanation: 'Iron oxide gives Mars its color.' },
      form: { title: 'Garden', quantity: 'Beds', amount: 2, options: [{ label: 'Herbs', reason: 'Small pots' }, { label: 'Trees', reason: 'Provide shade' }], action: 'Plan my garden' },
    };
    const apple = await startAppleModel({
      port: 0,
      generate(input: { presentation: keyof typeof examples }, _signal: AbortSignal, send: (value: { card: string }) => void): void {
        send({ card: JSON.stringify(examples[input.presentation]) });
      },
    });
    try {
      const saved = async (prompt: string): Promise<ReturnType<typeof readBlock>> => {
        const { text } = await ask(prompt, { overrides: { baseUrl: apple.v1Url, model: 'apple-foundation' } }).turn;
        if (prompt.startsWith('Split')) {
          expect(text).toContain('"value":"$36.00"');
        }
        const payload = buildFormattingPayload({ blocks: parseRichBlocks(text) });
        return readBlock(JSON.parse(JSON.stringify(payload)).blocks[0], 0);
      };
      const update = (card: ReturnType<typeof readBlock>, key: string, value: string): UiLeaf[] =>
        applyCardState([card], 'm', new Map([[`ui:m:b-0.${key}`, value]]))[0]!.lines.flatMap(line => line.leaves);
      const bill = await saved('Split our $120 dinner bill between 4 people with a 20% tip');
      expect(bill.lines[0]!.leaves[0]!.value).toBe('$36.00');
      expect(update(bill, '2.0', '5')[0]!.value).toBe('$28.80');
      const goal = await saved('Show my reading progress, 14 books out of 40');
      expect(goal.lines[0]!.leaves[0]!.percent).toBe(35);
      expect(update(goal, '1.0', '20')[0]!.percent).toBe(50);
      const quiz = await saved('Quiz me about space');
      const choices = quiz.lines.flatMap(line => line.leaves).filter(part => part.kind === 'choice');
      expect(choices.map(part => part.text).sort()).toEqual(['Jupiter', 'Mars', 'Mercury']);
      for (const choice of choices) {
        const feedback = update(quiz, 'answer', choice.id).find(part => part.name === 'novaQuiz')!;
        expect(feedback.text.startsWith(choice.text === 'Mars' ? 'Correct!' : 'The answer is Mars.')).toBe(true);
      }
      const form = await saved('Build me an app for my garden');
      expect(form.lines.at(-1)!.leaves[0]!.ready).toBe(false);
      expect(update(form, 'pick', 'b-0.1.0').at(-1)!.send).toContain('Herbs. Beds: 2');
    } finally {
      await apple.close();
    }
  });

  test('the Mac sends a complete interactive card with a follow-up based on the reader’s selection', async (): Promise<void> => {
    const checklist = { title: 'Picnic', tasks: ['Chill drinks', 'Pack fruit'] };
    const options = { title: 'Lunch', options: [{ label: 'Tacos', reason: 'Easy to share' }, { label: 'Soup', reason: 'Warming' }] };
    const apple = await startAppleModel({
      port: 0,
      generate(input: { presentation: string; prompt: string }, _signal: AbortSignal, send: (value: { card: string } | string) => void): void {
        if (input.presentation === 'text') {
          send('Here is more detail.');
        } else {
          send({ card: JSON.stringify(input.prompt === 'Plan a picnic' ? checklist : options) });
        }
      },
    });
    try {
      const overrides = { baseUrl: apple.v1Url, model: 'apple-foundation' };
      for (const [prompt, key, selection, expected] of [
        ['Plan a picnic', 'b-0.0.0', '1', 'How can I do these tasks? Chill drinks'],
        ['Help me choose lunch', 'b-0.pick', 'b-0.1.0', 'Tell me more about Soup.'],
      ] as const) {
        const { turn, chunks } = ask(prompt, { overrides });
        const reply = await turn;
        expect(chunks).toEqual([reply.text]);
        const blocks = parseRichBlocks(reply.text);
        const saved = buildFormattingPayload({ blocks });
        const card = readBlock(saved.blocks[0]!, 0);
        expect(card.kind).toBe('card');
        expect(card.lines.at(-1)!.leaves[0]!.ready).toBe(false);
        const [updated] = applyCardState([card], 'reply', new Map([[`ui:reply:${key}`, selection]]));
        const action = updated!.lines.at(-1)!.leaves[0]!;
        expect([action.ready, action.send]).toEqual([true, expected]);
        expect((await ask(action.send, { overrides }).turn).text).toEqual('Here is more detail.');
      }
      expect((await ask('[voice] Plan a picnic', { overrides }).turn).text).toBe('Here is more detail.');
    } finally {
      await apple.close();
    }
  });

  test('an open-ended request for UI offers questions the reader can tap, even after a refusal', async (): Promise<void> => {
    const questions = ['How do I plan a picnic?', 'Which fruit is in season?', 'Why is the sky blue?'];
    const modes: string[] = [];
    const apple = await startAppleModel({
      port: 0,
      generate(input: { presentation: string; history: unknown[] }, _signal: AbortSignal, send: (value: { card: string } | string) => void): void {
        modes.push(input.presentation);
        if (input.presentation === 'questions' && input.history.length === 0) {
          send({ card: JSON.stringify({ questions }) });
        } else {
          send('Ordinary reply');
        }
      },
    });
    try {
      const overrides = { baseUrl: apple.v1Url, model: 'apple-foundation' };
      const reply = await generateTurn({
        config: config(overrides), ctx: {}, systemPrompt: 'You are Nova.', toolResults: [],
        messages: [
          { role: 'user', content: 'Sam: Show me generative UI.' },
          { role: 'assistant', content: 'I cannot create an external interface.' },
          { role: 'user', content: 'Sam: Generate UI for direct interaction with Nova' },
        ],
        signal: new AbortController().signal,
      });
      const [block] = parseRichBlocks(reply.text);
      expect(block!.title).toBe('Ask Nova');
      const buttons = block!.lines.map((line): UiLeaf => line.leaves[0]!);
      expect(buttons.map((part): [string, string, boolean] => [part.kind, part.text, part.ready])).toEqual(questions.map((question): [string, string, boolean] => ['button', question, true]));
      const tapped = buttons[0]!.send;
      expect(tapped).toBe('Nova, How do I plan a picnic?');
      expect((await ask(tapped, { overrides }).turn).text).toBe('Ordinary reply');
      const sampler = await ask('Show me generative UI', { overrides }).turn;
      const games = parseRichBlocks(sampler.text)[0]!.lines.at(-1)!.leaves;
      expect(games.map((part): string => part.text)).toEqual(['Fly in 3D', 'Marble maze']);
      for (const button of games) {
        await ask(button.send, { overrides }).turn;
        expect(modes.at(-1)).toBe('game');
      }
      for (const [prompt, mode] of [
        ['Can you give me a UI with buttons I can tap?', 'questions'],
        ['Can I see a UI for me to interact with?', 'questions'],
        ['Make a UI to help me pick a hike', 'card'],
        ['Show a packing list with generative UI', 'card'],
        ['Can you make that interactive?', 'card'],
        ['What is generative UI?', 'text'],
        ['Write a UI in SwiftUI', 'text'],
        ['[voice] Show me a UI', 'text'],
      ] as const) {
        await ask(prompt, { overrides }).turn;
        expect(modes.at(-1)).toBe(mode);
      }
    } finally {
      await apple.close();
    }
  });

  test('closing the stream interrupts generation on the Mac', async (): Promise<void> => {
    const stopped = Promise.withResolvers<void>();
    const apple = await startAppleModel({
      port: 0,
      async generate(_input: unknown, signal: AbortSignal, send: (text: string) => void): Promise<void> {
        signal.addEventListener('abort', (): void => stopped.resolve(), { once: true });
        send('First sentence.');
        await stopped.promise;
      },
    });
    try {
      const response = await fetch(`${apple.v1Url}/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'Sam: Tell me a story.' }] }),
      });
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain('First sentence.');
      await reader.cancel();
      await stopped.promise;
    } finally {
      await apple.close();
    }
  });

  test('streams reasoning, text, tool calls and token counts, and sends back the tools\' results', async () => {
    const code = ask('Share a TypeScript code example');
    const answered = await code.turn;
    expect([code.chunks.length > 1, code.chunks.join(''), code.thinking.join(''), answered.text!.includes('```ts')]).toEqual([true, answered.text, answered.reasoning, true]);
    expect([answered.thought, answered.promptTokens! > 0, answered.completionTokens! > 0, answered.reasoningTokens! > 0]).toEqual([answered.reasoning!.slice(0, 200), true, true, true]);

    expect((await ask('search for pastries').turn).toolCalls).toEqual([{ name: 'search_messages', args: { query: 'pastries' } }]);
    const declined = await ask('search for pastries', { toolResults: [{ name: 'create_poll', args: {}, denied: true, reason: 'Not now' }] }).turn;
    expect([declined.toolCalls, declined.text]).toEqual([undefined, expect.stringContaining('I won’t make a poll (Not now)')]);
  });

  test('OpenAI’s Responses API streams the reasoning summary, text, tool calls and token counts, and says why a response failed', async (): Promise<void> => {
    const bodies: Record<string, unknown>[] = [];
    let events: Record<string, unknown>[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request: Request): Promise<Response> {
        bodies.push({ path: new URL(request.url).pathname, authorization: request.headers.get('authorization'), ...(await request.json()) });
        return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    try {
      events = [
        { type: 'response.created' },
        { type: 'response.reasoning_summary_part.added', summary_index: 0 },
        { type: 'response.reasoning_summary_text.delta', summary_index: 0, delta: '**Planning** ' },
        { type: 'response.reasoning_summary_text.delta', summary_index: 0, delta: 'Search first.' },
        { type: 'response.reasoning_summary_part.added', summary_index: 1 },
        { type: 'response.reasoning_summary_text.delta', summary_index: 1, delta: '**Answering**' },
        { type: 'response.output_text.delta', delta: 'Let me ' },
        { type: 'response.output_text.delta', delta: 'look.' },
        { type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', name: 'search_messages', arguments: '{"query":"pastries"}' } },
        { type: 'response.completed', response: { usage: { input_tokens: 60, output_tokens: 17, output_tokens_details: { reasoning_tokens: 9 } } } },
      ];
      const overrides = { baseUrl: `${server.url.origin}/v1`, api: 'responses', apiKey: 'sk-test', model: 'gpt-6.2-sol' };
      const asked = ask('search for pastries', { overrides, toolResults: [{ name: 'remember', output: { saved: true } }] });
      const turn = await asked.turn;
      expect([asked.thinking.join(''), asked.chunks, turn.text, turn.toolCalls, turn.promptTokens, turn.completionTokens, turn.reasoningTokens]).toEqual([
        '**Planning** Search first.\n\n**Answering**', ['Let me ', 'look.'], 'Let me look.', [{ name: 'search_messages', args: { query: 'pastries' } }], 60, 17, 9,
      ]);
      const tool = TOOL_DEFS[0]!;
      expect(bodies).toEqual([expect.objectContaining({
        path: '/v1/responses', authorization: 'Bearer sk-test', model: 'gpt-6.2-sol', stream: true, store: false, instructions: 'You are Nova.', reasoning: { summary: 'auto' },
        input: [{ role: 'user', content: 'Sam: search for pastries' }, { role: 'user', content: expect.stringContaining('"tool":"remember"') }],
        tools: expect.arrayContaining([{ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false }]),
      })]);
      // The builder is off until `builder.enabled`, so every tool goes but make_app
      expect((bodies[0]!.tools as { name: string }[]).map(t => t.name)).toEqual(TOOL_DEFS.map(t => t.name).filter(name => name !== 'make_app'));

      // A mode the configuration maps carries its reasoning effort
      const fast = generateTurn({
        config: config({ ...overrides, models: { 'mock-gpt-5-mini': { model: 'gpt-6.2-sol', effort: 'low' } } }), systemPrompt: 'You are Nova.', messages: [{ role: 'user', content: 'Sam: Hi' }],
        toolResults: [], ctx: { config: { instructions: '[model:mock-gpt-5-mini]' } }, signal: new AbortController().signal,
      });
      await fast;
      expect(bodies[1]).toMatchObject({ model: 'gpt-6.2-sol', reasoning: { summary: 'auto', effort: 'low' } });

      events = [{ type: 'response.failed', response: { error: { code: 'server_error', message: 'The model had an error.' } } }];
      await expect(ask('Hello', { overrides }).turn).rejects.toThrow('The model failed: The model had an error.');
    } finally {
      await server.stop(true);
    }
  });

  test('retries a server that fails for a moment, gives up on one that keeps failing, and does not retry a refusal', async () => {
    await debug('fail-next', { count: 2, status: 503 });
    expect((await ask('Hello').turn).text!.length).toBeGreaterThan(0);
    expect(await requests()).toBe(3);
    await debug('fail-next', { count: 3, status: 503 });
    await expect(ask('Hello').turn).rejects.toThrow('HTTP 503');
    await debug('reset', {});
    await debug('fail-next', { count: 1, status: 400 });
    await expect(ask('Hello').turn).rejects.toThrow('HTTP 400');
    expect(await requests()).toBe(1);
  });

  test('retries a server it cannot reach, then says so', async () => {
    const closed = await freePort();
    await expect(ask('Hello', { overrides: { baseUrl: `http://127.0.0.1:${closed}/v1` } }).turn).rejects.toThrow();
  });

  test('fails a stream that stops sending, skips a line that is not JSON, reads a last chunk with no line ending, and stops when aborted, even while waiting to retry', async () => {
    await debug('config', { stallAfterChunks: 2 });
    await expect(ask('Hello', { overrides: { idleTimeoutMs: 100 } }).turn).rejects.toThrow('sent nothing for 0.1 s');
    await debug('config', { stallAfterChunks: null, garbleFirst: true, noFinalNewline: true });
    expect((await ask('Hello').turn).promptTokens).toBeGreaterThan(0);
    await debug('config', { garbleFirst: false });
    await debug('fail-next', { count: 1, status: 503 });
    const waiting = new AbortController();
    const retrying = ask('Hello', { overrides: { retryDelayMs: 10_000 }, signal: waiting.signal });
    setTimeout(() => waiting.abort(new Error('Stopped while waiting to retry')), 30);
    await expect(retrying.turn).rejects.toThrow('Stopped while waiting to retry');
    await debug('config', { noFinalNewline: false, delayMs: 50 });
    const stop = new AbortController();
    const slow = ask('Hello', { signal: stop.signal });
    setTimeout(() => stop.abort(), 30);
    await expect(slow.turn).rejects.toThrow();
  });

  test('a configuration file and the environment choose the model, its server, its API and its key, and a conversation may ask for another model', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'providers-test-'));
    const names = ['AGENT_API_KEY', 'AGENT_KEYCHAIN', 'AGENT_BASE_URL', 'AGENT_API', 'AGENT_MODEL'] as const;
    const saved = names.map(name => process.env[name]);
    const file = (settings: Record<string, unknown>): void => writeFileSync(join(projectDir, 'data', 'agent-provider.json'), JSON.stringify(settings));
    try {
      for (const name of names) {
        delete process.env[name];
      }
      expect(await loadProviderConfig(projectDir)).toEqual({ apiKey: '', keychain: '', baseUrl: 'http://127.0.0.1:4410/v1', api: 'chat', model: 'mock-gpt-5-thinking', models: undefined, builder: {}, retryDelayMs: 150, idleTimeoutMs: 45_000 });
      mkdirSync(join(projectDir, 'data'));
      file({ keychain: 'OPENAI_API_KEY', model: 'gpt-6.2-sol' });
      expect(await loadProviderConfig(projectDir)).toMatchObject({ apiKey: '', keychain: 'OPENAI_API_KEY', baseUrl: 'https://api.openai.com/v1', api: 'responses', model: 'gpt-6.2-sol' });
      file({ apiKey: 'file-key', model: 'from-file', retryDelayMs: 5 });
      expect(await loadProviderConfig(projectDir)).toMatchObject({ apiKey: 'file-key', baseUrl: 'https://api.openai.com/v1', api: 'responses', model: 'from-file', retryDelayMs: 5 });
      process.env.AGENT_API_KEY = 'env-key';
      process.env.AGENT_BASE_URL = 'https://models.example/v1';
      process.env.AGENT_MODEL = 'from-env';
      expect(await loadProviderConfig(projectDir)).toMatchObject({ apiKey: 'env-key', baseUrl: 'https://models.example/v1', api: 'chat', model: 'from-env' });
      process.env.AGENT_API = 'responses';
      expect(await loadProviderConfig(projectDir)).toMatchObject({ baseUrl: 'https://models.example/v1', api: 'responses' });
    } finally {
      names.forEach((name, index) => {
        if (saved[index] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = saved[index];
        }
      });
    }
    const asking = { config: { instructions: 'Be brief. [model:mock-gpt-5-mini]' } };
    expect([resolveEffectiveModel({ model: 'x' }, asking), resolveEffectiveModel({ model: 'x' }, {})]).toEqual(['mock-gpt-5-mini', 'x']);
    // A server that names its models maps the app's modes to its own, and any other to its model
    const models = { model: 'gpt-6.2-sol', models: { 'mock-gpt-5-mini': { model: 'gpt-6.2-sol', effort: 'low' }, 'mock-gpt-5-thinking': { model: 'gpt-6.2-sol' } } };
    expect([resolveModel(models, asking), resolveModel(models, { config: { instructions: '[model:mock-gpt-5-thinking]' } }), resolveModel(models, { config: { instructions: '[model:other]' } }), resolveModel(models, {})]).toEqual([
      { model: 'gpt-6.2-sol', effort: 'low' }, { model: 'gpt-6.2-sol', effort: undefined }, { model: 'gpt-6.2-sol', effort: undefined }, { model: 'gpt-6.2-sol', effort: undefined },
    ]);
  });

  test('the system prompt carries the agent\'s instructions, how to lay out an answer, the conversation\'s, its people, title and memory', () => {
    const prompt = buildSystemPrompt({
      agent: { systemPrompt: 'You are Nova.' },
      config: { instructions: 'Be brief.' },
      members: [{ principal: 'sam', person: { name: 'Sam Rivera', handle: 'sam' } }, { principal: 'alex' }],
      chat: { title: 'Hikers' },
      memory: [{ key: 'diet', value: 'vegetarian' }],
    });
    const [own, format, ...rest] = prompt.split('\n\n');
    expect([own, ...rest]).toEqual([
      'You are Nova.',
      'Conversation instructions: Be brief.',
      'Participants: Sam Rivera (@sam), alex (@alex).',
      'Conversation title: Hikers.',
      'Remembered facts:\n- diet: vegetarian',
    ]);
    // How to lay out an answer, naming every part a card may hold
    expect(Object.keys(leafKinds).filter(kind => !format!.includes(`- ${kind}: `))).toEqual([]);
    expect(buildSystemPrompt({}).split('\n\n')[0]).toBe('You are Nova, a concise, helpful AI assistant inside Chat.');
  });
});

// The kind and text of each block `parseRichBlocks` makes of `markdown`, in a process of its own: a parse that never
// returns fails its case in 2 s rather than hanging the run
function parsedApart(markdown: string): Array<[string, string]> {
  const rich = new URL('./workers/lib/rich.mjs', import.meta.url).pathname;
  const code = `const { parseRichBlocks } = await import(${JSON.stringify(rich)}); console.log(JSON.stringify(parseRichBlocks(${JSON.stringify(markdown)}).map(b => [b.kind, b.text])));`;
  const ran = Bun.spawnSync(['bun', '-e', code], { timeout: 2000 });
  if (ran.exitCode !== 0) {
    throw new Error(`parseRichBlocks did not return within 2 s for ${JSON.stringify(markdown)} (${ran.stderr.toString().trim() || `signal ${ran.signalCode}`})`);
  }
  return JSON.parse(ran.stdout.toString());
}

// A port nothing listens on: one the system gave out and took back
function freePort(): Promise<number> {
  return new Promise(resolve => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}
