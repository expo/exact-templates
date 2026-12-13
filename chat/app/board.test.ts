import { expect, test } from 'bun:test';
import { applyCardState, keptBlocks, parseBlocks, readBlock } from './blocks.ts';
import { playBoard } from './board.ts';
import { lineGame } from './backend/arcade.mjs';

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
