import { expect, test } from 'bun:test';
import { applyCardState, keptBlocks, parseBlocks, readBlock } from './blocks.ts';
import { dropBoard, playBoard, saveDrops } from './board.ts';
import { dropGame, lineGame } from './backend/arcade.mjs';

test('a saved game replays each turn, scoped to the reply and the reader', (): void => {
  const [saved] = keptBlocks(parseBlocks(lineGame('Make me tic tac toe')));
  const empty = readBlock(saved!, 0);
  expect(empty.text).toBe('board');
  const moves = new Map([['board:one:b-0', 's0']]);
  const [game] = applyCardState([empty], 'one', moves);
  expect(game!.board.rows.flatMap(row => row.cells.map(cell => cell.mark)).join('')).toBe('XO');
  expect(game!.board.rows[1]!.cells[1]!.mark).toBe('O');
  expect(applyCardState([empty], 'two', moves)).toEqual([empty]);
  expect(applyCardState([game!], 'one', new Map([['board:one:b-0', 's']]))).toEqual([empty]);
});

test('a game ends at the winning line or a draw and stops at an illegal move', (): void => {
  const replay = (moves: string): ReturnType<typeof playBoard> => playBoard('3/3/pair', moves);
  const win = replay('p041528');
  expect([win.done, win.status, win.moves]).toEqual([true, 'X wins', 'p04152']);
  expect(win.rows.flatMap(row => row.cells.filter(c => c.won).map(c => c.id))).toEqual(['0', '1', '2']);
  expect(replay('p01243').status).toBe('O to play');
  expect(replay('p0124376').status).toBe('O wins');
  expect(replay('p012435768').status).toBe('Draw');
  expect(replay('p001')).toEqual(replay('p0'));
  expect(replay('p0z')).toEqual(replay('p0'));
  expect(playBoard('5/4/pair', 'p40918273').status).toBe('O wins');
  expect(playBoard('3/4/solo').rows).toHaveLength(0);
});

test('only the unchanged four in a row program gets native controls, regardless of its title', (): void => {
  const source = dropGame('Make four in a row')!;
  const [saved] = keptBlocks(parseBlocks(lineGame('Make Connect 4')));
  const game = readBlock({ ...saved, title: 'Family game' }, 0);
  expect(game.text).toBe('drop');
  expect(game.design).toBe('');
  expect(game.lines[0]!.leaves[0]!.copy).toBe(source);
  const custom = source.replace('moves.length == 42', 'moves.length == 20');
  const variant = readBlock({ kind: 'card', title: 'Drop four', program: custom }, 0);
  expect(JSON.parse(variant.design).source).toBe(custom);
  const cards = new Map([['design:one:b-0', saveDrops('3322')]]);
  expect(applyCardState([game], 'one', cards)[0]!.board.moves).toBe('3322');
  expect(applyCardState([game], 'two', cards)[0]!.board.moves).toBe('');
});

test('a full column, a floating disc or a damaged save cannot add a move', (): void => {
  const full = dropBoard(saveDrops('33333332'));
  expect(full.moves).toBe('333333');
  expect(full.rows.map(row => row.cells[3]!.mark).join('')).toBe('BABABA');
  const invalid = JSON.parse(saveDrops('01'));
  invalid.board = 'B' + '.'.repeat(34) + 'A......';
  expect(dropBoard(JSON.stringify(invalid)).moves).toBe('0');
  expect(dropBoard('{').moves).toBe('');
});

test('a full board with no winning line fits the editable game’s save slot', (): void => {
  const columns = '000000111111422222233333366666644444555555';
  const save = saveDrops(columns);
  expect(save.length).toBeLessThanOrEqual(3500);
  const game = dropBoard(save);
  expect(game.moves).toBe(columns);
  expect(game.done).toBe(true);
  expect(game.status).toBe('Draw');
});
