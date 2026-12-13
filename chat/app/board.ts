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

export function winningLines(size: number, goal: number): number[][] {
  const lines: number[][] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [-1, 1]] as const) {
        const end = x + (goal - 1) * dx;
        if (end >= 0 && end < size && y + (goal - 1) * dy < size) {
          lines.push(Array.from({ length: goal }, (_, i) => (y + i * dy) * size + x + i * dx));
        }
      }
    }
  }
  return lines;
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
