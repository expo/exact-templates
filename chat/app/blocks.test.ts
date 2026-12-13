// An answer's cards (`blocks.ts`): what a person sets in one, the messages its buttons send, and how a message keeps it

import { describe, expect, test } from 'bun:test';
import { applyCardState, keptBlocks, parseBlocks, readBlock } from './blocks.ts';
import type { RichBlock, UiLeaf } from './model.ts';

const answer = [
  'Pick one:',
  '```ui',
  JSON.stringify({
    title: 'Dinner',
    tone: 'tip',
    lines: [
      [{ kind: 'choice', name: 'place', text: 'Tacos', value: 'Best' }],
      [{ kind: 'choice', name: 'place', text: 'Ramen' }],
      [{ kind: 'number', name: 'people', text: 'People', num: 40, min: 1, max: 12, unit: 'people' }],
      [{ kind: 'check', text: 'Book a table' }, { kind: 'check', name: 'cake', text: 'Bring cake', checked: true }],
      ['Words alone are text', { kind: 'button', text: 'Go', send: 'Dinner at {place} for {people}, and {checked}{nobody}' }],
      [{ kind: 'button', text: 'Copy', copy: 'Tacos or ramen?' }, { kind: 'button', text: 'Nothing', send: '{place}' }],
    ],
  }),
  '```',
].join('\n');

const parts = (card: RichBlock): UiLeaf[] => card.lines.flatMap(line => line.leaves);
const named = (card: RichBlock, text: string): UiLeaf => parts(card).find(part => part.text === text)!;

describe('a card', () => {
  test('reads its parts with their defaults, its values within their bounds, and fills in its buttons', () => {
    const [, card] = parseBlocks(answer);
    expect([card!.kind, card!.title, card!.tone]).toEqual(['card', 'Dinner', 'info']);
    expect(parts(card!).map(part => [part.id, part.kind])).toEqual([
      ['b-1.0.0', 'choice'], ['b-1.1.0', 'choice'], ['b-1.2.0', 'number'], ['b-1.3.0', 'check'], ['b-1.3.1', 'check'],
      ['b-1.4.0', 'text'], ['b-1.4.1', 'button'], ['b-1.5.0', 'button'], ['b-1.5.1', 'button'],
    ]);
    expect([named(card!, 'People').num, named(card!, 'Tacos').value]).toEqual([12, 'Best']);
    // A button waits on a choice no one has made; a name no part has reads as nothing and holds nothing back
    expect([named(card!, 'Go').send, named(card!, 'Go').ready]).toEqual(['Dinner at  for 12 people, and Bring cake', false]);
    expect([named(card!, 'Copy').ready, named(card!, 'Nothing').ready]).toEqual([true, false]);
  });

  test('takes what the person set, and its buttons send it', () => {
    const [, card] = parseBlocks(answer);
    const m = 'm1';
    const set = new Map([
      [`ui:${m}:${card!.id}.place`, named(card!, 'Ramen').id],
      [`ui:${m}:${named(card!, 'People').id}`, '4'],
      [`ui:${m}:${named(card!, 'Book a table').id}`, '1'],
      [`ui:${m}:${named(card!, 'Bring cake').id}`, '0'],
    ]);
    const [, after] = applyCardState(parseBlocks(answer), m, set);
    expect([named(after!, 'Tacos').checked, named(after!, 'Ramen').checked, named(after!, 'People').num]).toEqual([false, true, 4]);
    expect([named(after!, 'Go').send, named(after!, 'Go').ready, named(after!, 'Nothing').send]).toEqual(['Dinner at Ramen for 4 people, and Book a table', true, 'Ramen']);
    // A number past its bounds is held to them, and another message's values change nothing
    const [, held] = applyCardState(parseBlocks(answer), m, new Map([[`ui:${m}:${named(card!, 'People').id}`, '99']]));
    expect(named(held!, 'People').num).toBe(12);
    expect(applyCardState(parseBlocks(answer), 'm2', set)).toEqual(parseBlocks(answer));
  });

  test('is kept small in a message, and reads back the same, ids and all', () => {
    const blocks = parseBlocks(answer);
    const kept = keptBlocks(blocks);
    expect(JSON.stringify(kept).length).toBeLessThan(JSON.stringify(blocks).length / 3);
    expect(kept.map((raw, i) => readBlock(JSON.parse(JSON.stringify(raw)), i))).toEqual(blocks);
  });
});
