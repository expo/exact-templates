import { expect, test } from 'bun:test';
import { parseBlocks, readBlock } from './blocks.ts';
import { sending } from './model.ts';
import { peekMessage, summary } from './preview.ts';

test('a card names the activity without revealing its source or flattening the controls', (): void => {
  const secret = 'text("Only the interactive view opens this")';
  const design = readBlock({ kind: 'card', title: 'Pair counter', program: secret }, 0);
  const message = { ...sending('m', secret, 0), blocks: [design], agentRun: 'r', mine: false };
  const peek = peekMessage(message);
  expect(peek).toMatchObject({ kind: 'card', title: 'Pair counter', lines: [] });
  expect(JSON.stringify(peek)).not.toContain(secret);
  const blocks = parseBlocks('### Focus session\n\n```ui\n{"lines":[[{"kind":"number","text":"Minutes","num":25}]]}\n```');
  expect(peekMessage({ ...message, blocks })).toMatchObject({ title: 'Focus session', lines: [{ text: 'Minutes', value: '25' }] });
});

test('a compact title contains one line and never substitutes an ordinary chat message', (): void => {
  const title = 'Which\n trail     should we take on our next trip to the mountains?';
  expect(summary('', title, [], true)).toEqual({ kind: 'poll', title: 'Which trail should we take on our next trip…' });
  const body = '```ui\n{"lines":[]}';
  expect(summary(body, '', [], true).title).toBe('Interactive card');
  expect(summary(body, '', [], false)).toEqual({ kind: '', title: body });
});

test('a checklist preview shows a bounded set of checked items', (): void => {
  const blocks = parseBlocks('## Pack for the lake\n\n- [x] Hat\n- [ ] Towel\n- [ ] Glasses\n- [ ] Sunscreen');
  const peek = peekMessage({ ...sending('m', '', 0), blocks });
  expect(peek).toMatchObject({ kind: 'checklist', title: 'Pack for the lake' });
  expect(peek.lines.map(line => [line.text, line.checked])).toEqual([['Hat', true], ['Towel', false], ['Glasses', false]]);
});
