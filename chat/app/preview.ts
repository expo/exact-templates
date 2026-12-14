import { emptyBoard, type Board } from './board';
import type { RichBlock, SavedMessage, UiLeaf } from './model';

interface Summary {
  kind: string;
  title: string;
}

interface Line {
  id: string;
  text: string;
  value: string;
  checked: boolean;
  percent: number;
}

export interface PeekMessage extends Summary {
  id: string;
  mine: boolean;
  lines: Line[];
  board: Board;
}

// Never run a design to build the conversation list. Keep ordinary messages
// intact and summarize an interactive answer by what the reader can open.
export function summary(body: string, question: string, blocks: RichBlock[], generated: boolean): Summary {
  if (question) {
    return { kind: 'poll', title: label(question) || 'Poll' };
  }
  const card = interactive(blocks);
  if (card) {
    const heading = blocks.slice(0, blocks.indexOf(card)).reverse().find(b => b.kind === 'heading');
    const kind = card.kind === 'checklist' ? 'checklist'
      : card.text === 'board' || card.text === 'drop' || /^(flight|maze)\//.test(card.text) ? 'game'
      : card.text === 'chat' ? 'chat' : 'card';
    const fallback = kind === 'checklist' ? 'Checklist' : kind === 'game' ? 'Game' : kind === 'chat' ? 'Chat' : 'Interactive card';
    const title = label(card.title) || label(heading?.text) || label(card.lines.flatMap(row => row.leaves).find(p => p.style === 'title')?.text);
    return { kind, title: title || fallback };
  }
  // Older or incomplete generated answers may only have a source block.
  if (generated && (blocks.some(b => b.kind === 'code' && b.language === 'ui') ||
      /^\s*(?:```ui\b|component App\b|<(?:!doctype html|html)\b|\{\s*"(?:card|program|lines)"\s*:)/i.test(body))) {
    return { kind: 'card', title: 'Interactive card' };
  }
  return { kind: '', title: body };
}

// Only the long press needs a picture of the controls. Use the reader's
// current answers, votes and moves, with no second copy of the program.
export function peekMessage(message: SavedMessage): PeekMessage {
  const { id, mine, body, pollQuestion, blocks, agentRun } = message;
  const info = summary(body, pollQuestion, blocks, !!agentRun);
  const block = interactive(blocks);
  const lines: Line[] = [];
  if (pollQuestion) {
    for (const choice of message.pollChoices.slice(0, 3)) {
      const percent = Math.round(100 * choice.votes / Math.max(1, message.pollTotalVotes));
      lines.push({ id: String(choice.position), text: label(choice.text), value: message.pollTotalVotes ? `${percent}%` : '', checked: choice.voted, percent });
    }
  } else if (block?.kind === 'checklist') {
    for (const item of block.items.slice(0, 3)) {
      lines.push({ id: item.id, text: label(item.text), value: '', checked: item.checked, percent: 0 });
    }
  } else if (block?.text === 'chat') {
    for (const row of block.rows.slice(-2)) {
      lines.push({ id: row.id, text: label(`${row.key} · ${row.value}`), value: '', checked: false, percent: 0 });
    }
  } else if (block && !block.text) {
    for (const part of block.lines.flatMap(row => row.leaves)) {
      const detail = partPreview(part);
      if (detail && detail.text !== info.title) {
        lines.push(detail);
        if (lines.length === 3) {
          break;
        }
      }
    }
  }
  return { id, mine, ...info, lines, board: block?.board ?? emptyBoard };
}

function interactive(blocks: RichBlock[]): RichBlock | undefined {
  return blocks.find(b => b.kind === 'card') ?? blocks.find(b => b.kind === 'checklist');
}

function partPreview(part: UiLeaf): Line | undefined {
  if (!['metric', 'meter', 'choice', 'number', 'mark', 'check', 'button', 'badge'].includes(part.kind)) {
    return undefined;
  }
  const text = label(part.kind === 'mark' && part.sub ? `${part.text} · ${part.sub}` : part.text);
  if (!text) {
    return undefined;
  }
  const value = part.kind === 'number' ? `${part.num} ${part.unit}`.trim()
    : part.kind === 'metric' || part.kind === 'meter' ? part.value : '';
  return { id: part.id, text, value: label(value, 15), checked: part.checked || part.status === 'done', percent: part.kind === 'meter' ? part.percent : 0 };
}

function label(value = '', limit = 44): string {
  const title = value.replace(/\s+/gu, ' ').trim();
  if (/^(?:[\[{<`]|component App\b)/i.test(title)) {
    return '';
  }
  const chars = [...title];
  return chars.length <= limit ? title : chars.slice(0, limit - 1).join('').trimEnd() + '…';
}
