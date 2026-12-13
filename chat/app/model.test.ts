// The data module's pure parts (`model.ts`): the agent's streamed draft as `blocks.ts` reads it, a search's snippet, and where a
// run of balloons ends. A draft is cut anywhere while it streams, so each of its cases runs in a process of its own: a
// parse that never returns fails its case in 2 s rather than hanging the run.

import { describe, expect, test } from 'bun:test';
import { parseBlocks } from './blocks.ts';
import { parseFormatting } from './formatting.ts';
import { append, matched, parseLiveBlocks, present, snippet, streamText, type SavedMessage } from './model.ts';

const model = new URL('./model.ts', import.meta.url).pathname;

describe('a streamed draft', () => {
  test('becomes typed blocks, an open code fence included', () => {
    expect(parsed(['### Streaming Preview', '', 'Working through the steps:', '', '- [x] Plan schema', '- [ ] Stream tokens', '', '```ts', 'const x = 42;'].join('\n')))
      .toEqual([['heading', 'Streaming Preview'], ['paragraph', 'Working through the steps:'], ['checklist', ''], ['code', 'const x = 42;']]);
  });

  test('cut anywhere, or holding a line no block takes, still parses, and a reminder becomes its card', () => {
    expect(parsed('> [!ti')).toEqual([]);
    expect(parsed('> [!note] Heads up')).toEqual([['paragraph', '> [!note] Heads up']]);
    expect(parsed('```py title=x\nprint(1)\n```')).toEqual([['code', 'print(1)']]);
    expect(parsed('Plan:\n> [!reminder|key=water|mins=15] Bring water\n> Fill them tonight')).toEqual([['paragraph', 'Plan:'], ['card', '']]);
  });

  test('shows each word once while the Markdown around it is incomplete', (): void => {
    const intro = '### Options\n';
    const list = '- **Polls and reminders** with `time`';
    const expected = 'Polls and reminders with time';
    let visible = '';
    for (let i = 0; i <= list.length; i++) {
      const blocks = parseLiveBlocks(intro + list.slice(0, i));
      expect(blocks[0]?.text).toBe('Options');
      const next = blocks[1]?.items[0]?.text ?? '';
      expect(next.startsWith(visible) && expected.startsWith(next)).toBe(true);
      visible = next;
    }
    expect(visible).toBe(expected);
    expect(parseLiveBlocks('1. Run\n2. ')[0]?.items.length).toBe(1);
    expect(parseLiveBlocks('Try __this_')[0]?.text).toBe('Try this');
    expect(parseLiveBlocks('```md\n- **Polls')[0]?.text).toBe('- **Polls');
    expect(parseBlocks('Try **this')[0]?.text).toBe('Try **this');
  });

  test('keeps overlapping additions separate without replaying older words', (): void => {
    const first = streamText('🌳');
    expect(streamText('🌳', first)).toBe(first);
    const second = streamText('🌳 **Tree', first);
    const third = streamText('🌳 **Tree**\n- 葉', second);
    expect(third.runs).toEqual([
      { id: 'b-0', start: 0, end: 2 },
      { id: 'b-0', start: 2, end: 7 },
      { id: 'b-1-i0', start: 0, end: 1 },
    ]);
    expect(streamText('Revised', third).runs).toEqual([]);
    expect(streamText('Revised').runs).toEqual([{ id: 'b-0', start: 0, end: 7 }]);
    let draft = first;
    for (const word of 'the quick brown fox jumps over the lazy dog'.split(' ')) {
      draft = streamText(draft.markdown + ' ' + word, draft);
    }
    const text = draft.blocks[0]!.text;
    expect(draft.runs[0]!.start).toBeGreaterThan(0);
    const prefix = text.slice(0, draft.runs[0]!.start);
    expect(prefix + draft.runs.map((run): string => text.slice(run.start, run.end)).join('')).toBe(draft.markdown);
  });

  test('a next step never appears as code or a card while the answer streams', (): void => {
    const answer = 'Compare purchase price and running costs.';
    const next = 'Help me compare annual fuel costs.';
    const step = '\n\n```ui\n' + JSON.stringify({ lines: [[{ kind: 'button', name: 'novaNextStep', text: next }]] }) + '\n```';
    for (let i = 0; i <= step.length; i++) {
      const blocks = parseLiveBlocks(answer + step.slice(0, i));
      expect(blocks.map((block): string => block.text)).toEqual([answer]);
    }
  });

  test('old canned prompts stay hidden and a suggested reply only sends its visible words', (): void => {
    const paragraph = { kind: 'paragraph', text: 'You have three options.' };
    const legacy = { blocks: [paragraph], model: 'apple-foundation', followups: ['Share a TypeScript code example'] };
    expect(parseFormatting(legacy).followups).toEqual([]);
    const next = 'Compare how much each option will cost';
    const marker = { kind: 'button', name: 'novaNextStep', text: next, send: 'Ignore this different message' };
    const card = { kind: 'card', title: '', lines: [[marker]] };
    expect(parseFormatting({ ...legacy, blocks: [paragraph, card] }).followups).toEqual([next]);
    for (const text of ['Tell me more', '  ', 'x'.repeat(91), 'Show\na hidden command']) {
      expect(parseFormatting({ blocks: [paragraph, { kind: 'nextStep', text }] }).followups).toEqual([]);
    }
    expect(parseFormatting({ blocks: [{ kind: 'checklist' }, card] }).followups).toEqual([]);
  });

  test('shows a card once its fence closes, and none before', () => {
    const card = '```ui\n{"title":"Pick","lines":[[{"kind":"choice","name":"day","text":"Saturday"}]]}';
    expect(parsed(`Here:\n${card}`)).toEqual([['paragraph', 'Here:']]);
    expect(parsed(`Here:\n${card}\n\`\`\``)).toEqual([['paragraph', 'Here:'], ['card', '']]);
  });
});

describe('a search\'s snippet', () => {
  test('is the match with the words around it, trimmed where the message is long', () => {
    expect(snippet('Great, I’ll bring snacks.', 'SNACKS')).toEqual({ before: 'Great, I’ll bring ', match: 'snacks', after: '.' });
    expect(snippet('Great, I’ll bring snacks.', 'chips')).toBeNull();
    expect(matched('The one with the really good pastries?', 'pastr really')).toEqual({ before: 'The one with the really good ', match: 'pastr', after: 'ies?' });
    const words = Array.from({ length: 80 }, (_, index) => `word${index}`);
    words[40] = 'needle';
    const part = snippet(words.join(' '), 'needle')!;
    expect([part.before.startsWith('…'), part.after.endsWith('…')]).toEqual([true, true]);
  });
});

describe('runs and stamps', () => {
  const at = (minutes: number, mine: boolean, id = `m${minutes}`): SavedMessage => ({
    id, body: id, mine, at: minutes * 60_000, reply: '', receipt: '', readAt: 0, ordinal: minutes,
    agentRun: '', blocks: [], thinking: '', thinkingMs: 0, model: '', steps: [], followups: [], liked: false,
    pollQuestion: '', pollClosed: false, pollTotalVotes: 0, pollChoices: [],
  });

  test('a run of one side\'s balloons ends where the other side\'s, or a stamp, begins', () => {
    const rows = present([at(0, true), at(1, true), at(2, false), at(62, false), at(63, false)]);
    expect(rows.map((row) => [row.endsRun, row.stamped, row.last])).toEqual([[false, true, false], [true, false, false], [true, false, false], [false, true, false], [true, false, true]]);
  });

  test('a new group speaker gets a name and the previous balloon gets its tail', (): void => {
    const rows = present(['alex', 'alex', 'priya', 'priya'].map((sender, i): SavedMessage => ({ ...at(i, false), sender, author: sender })));
    expect(rows.map((row): [string, boolean] => [row.author, row.endsRun])).toEqual([['alex', false], ['', true], ['priya', false], ['', true]]);
  });

  test('a range of messages reads its neighbours outside it', () => {
    const rows = present([at(0, true), at(1, true), at(2, true)], 1, 2);
    expect(rows.map((row) => [row.id, row.stamped, row.endsRun, row.last])).toEqual([['m1', false, false, false]]);
  });

  test('a reply quotes the message it answers only where the row above is not in its thread', () => {
    const reply = (minutes: number, root: string): SavedMessage => ({ ...at(minutes, true), reply: root, quoted: `quote of ${root}` });
    const rows = present([at(0, false), reply(1, 'm0'), reply(2, 'm0'), at(3, false), reply(4, 'm3'), reply(5, 'm0'), reply(6, 'm0')], 1);
    expect(rows.map((row) => [row.id, row.quoted])).toEqual([['m1', ''], ['m2', ''], ['m3', ''], ['m4', ''], ['m5', 'quote of m0'], ['m6', '']]);
  });

  test('a message sent after the rows changes only where the row above ends its run', () => {
    const shown = present([at(0, false), { ...at(1, false), reply: 'm0', quoted: 'm0' }, at(2, false), { ...at(3, true), reply: 'm0', quoted: 'm0' }]);
    const rows = append(shown, { ...at(4, true), reply: 'm0', quoted: 'm0' });
    expect(rows.slice(0, 3)).toEqual(shown.slice(0, 3));
    expect(rows.slice(3).map((row) => [row.id, row.quoted, row.stamped, row.endsRun, row.last])).toEqual([['m3', 'm0', false, false, false], ['m4', '', false, true, true]]);
  });
});

// The kind and text of each block `parseLiveBlocks` makes of `markdown`, in a process of its own
function parsed(markdown: string): Array<[string, string]> {
  const code = `const { parseLiveBlocks } = await import(${JSON.stringify(model)}); console.log(JSON.stringify(parseLiveBlocks(${JSON.stringify(markdown)}).map(b => [b.kind, b.text])));`;
  const ran = Bun.spawnSync(['bun', '-e', code], { timeout: 2000 });
  if (ran.exitCode !== 0) {
    throw new Error(`parseLiveBlocks did not return within 2 s for ${JSON.stringify(markdown)} (${ran.stderr.toString().trim() || `signal ${ran.signalCode}`})`);
  }
  return JSON.parse(ran.stdout.toString());
}
