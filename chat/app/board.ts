// A reply describes the board. Only the local player’s moves are saved.
// Replaying them also makes Undo independent of the current scroll window.
export interface Board {
  solo: boolean;
  moves: string;
  status: string;
  done: boolean;
  rows: { id: number; cells: { id: string; mark: string; won: boolean }[] }[];
}

export const emptyBoard: Board = { solo: true, moves: '', status: '', done: false, rows: [] };

export function playBoard(recipe: string, saved?: string): Board {
  const spec = /^([3-5])\/([3-5])\/(solo|pair)$/.exec(recipe);
  if (!spec || Number(spec[2]) > Number(spec[1])) {
    return emptyBoard;
  }
  const size = Number(spec[1]);
  const lines = winningLines(size, Number(spec[2]));
  const solo = /^[sp]/.test(saved ?? '') ? saved![0] === 's' : spec[3] === 'solo';
  const cells = Array<string>(size * size).fill('');
  let moves = solo ? 's' : 'p';
  let next = 'X';
  let winning: number[] | undefined;
  const put = (position: number): void => {
    cells[position] = next;
    winning = lines.find(line => line.every(index => cells[index] === next));
    next = next === 'X' ? 'O' : 'X';
  };
  for (const move of (saved ?? '').slice(1, cells.length + 1)) {
    const index = parseInt(move, 36);
    if (winning || cells[index] !== '') {
      break;
    }
    moves += move;
    put(index);
    if (solo && !winning && cells.includes('')) {
      put(reply(cells, lines));
    }
  }
  const done = !!winning || !cells.includes('');
  const winner = winning ? cells[winning[0]!] : '';
  const status = winner ? (solo ? (winner === 'X' ? 'You win' : 'Nova wins') : `${winner} wins`)
    : done ? 'Draw' : solo ? 'Your turn · X' : `${next} to play`;
  return { solo, moves, done, status, rows: Array.from({ length: size }, (_, id) => ({
    id, cells: cells.slice(id * size, (id + 1) * size).map((mark, column) => {
      const index = id * size + column;
      return { id: index.toString(36), mark, won: winning?.includes(index) ?? false };
    }),
  })) };
}

export function winningLines(size: number, goal: number, height = size): number[][] {
  const lines: number[][] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < size; x++) {
      for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [-1, 1]] as const) {
        const end = x + (goal - 1) * dx;
        if (end >= 0 && end < size && y + (goal - 1) * dy < height) {
          lines.push(Array.from({ length: goal }, (_, i) => (y + i * dy) * size + x + i * dx));
        }
      }
    }
  }
  return lines;
}

const dropLines = winningLines(7, 4, 6);
const emptyGrid = '.'.repeat(42);

// The original Contract program saves the position before each move.
// Replay the changes in order so an invalid position cannot float a disc,
// skip a turn, or let the next player keep playing after a win.
export function dropBoard(saved?: string): Board {
  const { board, moves: history, winners, columns } = replay(positions(saved));
  const done = winners.size > 0 || history.length === 42;
  const amber = history.length % 2 === (winners.size ? 1 : 0);
  const status = done && !winners.size ? 'Draw' : (amber ? 'Amber' : 'Mint') + (done ? ' wins' : ' to play');
  return {
    solo: false, moves: columns, done, status,
    rows: Array.from({ length: 6 }, (_, id) => ({
      id, cells: Array.from({ length: 7 }, (_, column) => {
        const slot = id * 7 + column;
        return { id: String(slot), mark: board[slot] === '.' ? '' : board[slot]!, won: winners.has(slot) };
      }),
    })),
  };
}

export function saveDrops(columns: string): string {
  const { board, moves } = replay(columns);
  return JSON.stringify({ board, moves });
}

function positions(saved?: string): string[] {
  if (saved && saved.length <= 3500) {
    try {
      const game = JSON.parse(saved);
      if (Array.isArray(game?.moves) && game.moves[0] === emptyGrid && game.moves.length <= 42) {
        return [...game.moves.slice(1), game.board];
      }
    } catch {
      // Open an empty board when a save cannot be read
    }
  }
  return [];
}

function replay(input: string | string[]): { board: string; moves: string[]; columns: string; winners: Set<number> } {
  const moves: string[] = [];
  const winners = new Set<number>();
  let board = emptyGrid;
  let columns = '';
  for (const step of input.slice(0, 42)) {
    if (winners.size || typeof step !== 'string') {
      break;
    }
    let column: number;
    if (typeof input === 'string') {
      if (!/^[0-6]$/.test(step)) {
        break;
      }
      column = Number(step);
    } else {
      const index = Array.from(step).findIndex((cell, i) => cell !== board[i]);
      if (index < 0 || step.length !== 42) {
        break;
      }
      column = index % 7;
    }
    const next = place(board, column, moves.length);
    if (next === board || (Array.isArray(input) && next !== step)) {
      break;
    }
    columns += column;
    moves.push(board);
    board = next;
    for (const line of dropLines) {
      if (board[line[0]!] !== '.' && line.every(i => board[i] === board[line[0]!])) {
        for (const i of line) {
          winners.add(i);
        }
      }
    }
  }
  return { board, moves, columns, winners };
}

function place(board: string, column: number, turn: number): string {
  for (let i = column + 35; i >= 0; i -= 7) {
    if (board[i] === '.') {
      return board.slice(0, i) + (turn % 2 ? 'B' : 'A') + board.slice(i + 1);
    }
  }
  return board;
}

// Finish a line, then block a win, then prefer squares shared by open lines.
// Use the same tie break on replay so one stored tap always undoes a full turn.
function reply(cells: string[], lines: number[][]): number {
  const scores = cells.map((mark): number => mark ? -1 : 0);
  for (const line of lines) {
    const open = line.filter(i => !cells[i]);
    const ours = line.some(i => cells[i] === 'O');
    const theirs = line.some(i => cells[i] === 'X');
    if (ours && theirs) {
      continue;
    }
    if (open.length === 1 && ours) {
      return open[0]!;
    }
    const weight = open.length === 1 ? 100000 : 4 ** (line.length - open.length);
    for (const i of open) {
      scores[i] = scores[i]! + weight;
    }
  }
  return scores.indexOf(Math.max(...scores));
}
