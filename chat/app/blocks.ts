// An answer's blocks: Markdown's (headings, paragraphs, lists, checklists, tables, code and `> [!tip]` callouts) and
// cards an agent composes in a ```ui fence from a few parts, mixed as the answer needs. The server reads an answer here
// once it is whole and keeps its blocks; the app reads one here as it streams in, so a card shows alike live and saved.
//
// A card is JSON: `{"title", "tone", "lines": [[part, part], [part]]}`. A line lays its parts side by side, sharing its
// width; the parts are the kinds below. What a person sets in a card (a check, a choice, a number) is kept for them
// under the message (`applyCardState`), and a button sends a message that names those values (`{name}`), so one card
// can mix inputs and actions however the agent composes it.

import { dropBoard, emptyBoard, playBoard } from './board';
import { dropFourSource } from './starters.generated';
import type { RichBlock, RichItem, RichRow, UiLeaf, UiLine } from './model';

/** Each part a card's line may hold, and what it reads (`text` for its words, unless said) */
export const leafKinds: Record<string, string> = {
  text: '`style` title, body, caption, secondary or mono; `align` start, center or end',
  badge: 'a short label; `tone`',
  metric: 'a figure: `text` its label, `value`, `delta`, `tone`',
  meter: 'a bar: `text` its label, `value`, `percent` 0 to 100, `tone`',
  mark: 'a line with a status symbol: `sub`, `status` done, next, failed, added, removed, info or time',
  code: 'code with Copy: `language`',
  divider: 'a rule between lines',
  check: 'a tick box a person sets: `name`, `sub`, `checked`',
  choice: 'one of the choices that share a `name`, a person picks one: `sub`, `value` (a badge), `checked`',
  number: 'a number a person steps: `name`, `num`, `min`, `max`, `step`, `unit`',
  button: 'sends `send` as the person’s message, each `{name}` filled in; or copies `copy`; `style` primary or secondary',
};

/** The tones a card takes, and the tones of its parts */
const cardTones = new Set(['neutral', 'info', 'success', 'warning']);
const leafTones = new Set(['neutral', 'good', 'bad', 'warn', 'accent']);
const markStatuses = new Set(['done', 'next', 'failed', 'added', 'removed', 'info', 'time']);

const limits = { blocks: 24, lines: 12, leaves: 6, parts: 40 };

/** A person's source an answer cites (a search's hit) */
export interface Citation {
  senderName: string;
  body: string;
}

/**
 * The blocks of an answer's Markdown, with its sources last. An unfinished one, as it streams in, reads as far as it
 * goes: a fence still open is code so far, and a card shows once its fence closes.
 */
export function parseBlocks(markdown: string, citations: Citation[] = [], mode: 'saved' | 'draft' = 'saved'): RichBlock[] {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const last = lines.length - 1;
  const tail = lines[last]!;
  if (mode === 'draft') {
    lines[last] = draftLine(tail);
  }
  const blocks: RichBlock[] = [];
  const push = (kind: string, fields: Partial<RichBlock>): void => {
    blocks.push(block(`b-${blocks.length}`, kind, fields));
  };
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // A fence: a card (```ui) or code. Its info string may say more after its language (```js title=x)
    const fence = /^```([a-zA-Z0-9_+-]*)(?:\s.*)?$/.exec(trimmed);
    if (fence) {
      const body: string[] = [];
      for (i += 1; i < lines.length && !/^```\s*$/.test(lines[i]!.trim()); i += 1) {
        // Keep literal Markdown in a code sample
        body.push(i === last ? tail : lines[i]!);
      }
      const closed = i < lines.length;
      if (closed) {
        i += 1;
      }
      if (fence[1] === 'ui') {
        const card = closed ? json(body.join('\n')) : null;
        if (card !== null && typeof card === 'object') {
          const read = readCard(card as Record<string, unknown>, `b-${blocks.length}`);
          if (read.lines.length > 0 || read.kind === 'nextStep') {
            blocks.push(read);
          }
        }
      } else if (closed || body.length > 0 || (fence[1] && fence[1] !== 'u')) {
        push('code', { language: fence[1] || 'text', text: body.join('\n') });
      }
      continue;
    }

    // A reminder the agent scheduled (`> [!reminder|key=…|mins=…] What`, then its notes), as a card
    const reminder = /^>\s*\[!reminder\|key=([^|\]]+)\|mins=([^\]]+)\]\s*(.*)$/i.exec(trimmed);
    if (reminder) {
      const notes: string[] = [];
      for (i += 1; i < lines.length && lines[i]!.trim().startsWith('>'); i += 1) {
        notes.push(stripInline(lines[i]!.trim().replace(/^>\s?/, '')));
      }
      blocks.push(readCard({
        tone: 'info',
        lines: [[
          { kind: 'mark', status: 'time', text: stripInline(reminder[3]!.trim()), sub: notes.join(' ').trim() },
          { kind: 'badge', tone: 'accent', text: `In ${reminder[2]!.trim()} min` },
        ]],
      }, `b-${blocks.length}`));
      continue;
    }

    // A callout: `> [!tip|info|warning|success] Title`, then its text
    const callout = /^>\s*\[!(tip|info|warning|success)\]\s*(.*)$/i.exec(trimmed);
    if (callout) {
      const tone = callout[1]!.toLowerCase();
      const body: string[] = [];
      for (i += 1; i < lines.length && lines[i]!.trim().startsWith('>'); i += 1) {
        body.push(stripInline(lines[i]!.trim().replace(/^>\s?/, '')));
      }
      push('callout', { tone, title: callout[2]!.trim() || tone[0]!.toUpperCase() + tone.slice(1), text: body.join('\n').trim() });
      continue;
    }

    // A table: its head as the title, a row's first cell as its key and the rest as its value
    if (tableStarts(lines, i)) {
      const title = cells(trimmed).join(' · ');
      const id = `b-${blocks.length}`;
      const rows: RichRow[] = [];
      for (i += 2; i < lines.length && lines[i]!.trim().startsWith('|'); i += 1) {
        const row = cells(lines[i]!);
        if (row.length >= 2) {
          rows.push({ id: `${id}-r${rows.length}`, key: stripInline(row[0]!), value: stripInline(row.slice(1).join(' · ')) });
        }
      }
      push('table', { title, rows });
      continue;
    }

    const heading = /^#{1,3}\s+(.+)$/.exec(trimmed);
    if (heading) {
      push('heading', { text: stripInline(heading[1]!.trim()) });
      i += 1;
      continue;
    }

    // A checklist, whose items a person ticks (`chk:<message>:<item>`)
    if (checkItem.test(trimmed)) {
      const id = `b-${blocks.length}`;
      const items: RichItem[] = [];
      while (i < lines.length && checkItem.test(lines[i]!.trim())) {
        const m = /^[-*]\s+\[([ xX])\]\s+(.+)$/.exec(lines[i]!.trim())!;
        items.push({ id: `${id}-i${items.length}`, text: stripInline(m[2]!.trim()), checked: m[1]!.toLowerCase() === 'x' });
        i += 1;
      }
      push('checklist', { items });
      continue;
    }

    // A bulleted or numbered list, which ends where the next line is a list of another kind or a checklist
    if (listItem.test(trimmed)) {
      const ordered = /^\d+[.)]\s+/.test(trimmed);
      const id = `b-${blocks.length}`;
      const items: RichItem[] = [];
      const sameList = (line: string): boolean => listItem.test(line) && /^\d+[.)]\s+/.test(line) === ordered && !checkItem.test(line);
      while (i < lines.length && sameList(lines[i]!.trim())) {
        items.push({ id: `${id}-i${items.length}`, text: stripInline(lines[i]!.trim().replace(listItem, '')), checked: false });
        i += 1;
      }
      push(ordered ? 'ordered' : 'list', { items });
      continue;
    }

    // A paragraph takes its first line whatever it is, so that a line no block above took (`> [!note]`, an answer
    // cut in the middle of `> [!tip]`) cannot stop the parse, and runs until a line that starts another block
    const paragraph = [stripInline(trimmed)];
    for (i += 1; i < lines.length; i += 1) {
      const line = lines[i]!.trim();
      if (!line || line.startsWith('```') || line.startsWith('> [!') || /^#{1,3}\s+/.test(line) || listItem.test(line) || tableStarts(lines, i)) {
        break;
      }
      paragraph.push(stripInline(line));
    }
    push('paragraph', { text: paragraph.join(' ') });
  }

  if (citations.length > 0) {
    const id = `b-${blocks.length}`;
    push('citations', {
      title: 'Sources',
      rows: citations.slice(0, 5).map((c, j): RichRow => ({ id: `${id}-r${j}`, key: c.senderName, value: String(c.body ?? '').slice(0, 140) })),
    });
  }
  return blocks.slice(0, limits.blocks);
}

/** A block as kept in a message's formatting, or as the app reads one back: each field defaulted, a card's parts too */
export function readBlock(raw: Record<string, unknown>, index: number): RichBlock {
  const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : `b-${index}`;
  const kind = String(raw.kind ?? 'paragraph');
  if (kind === 'card') {
    return readCard(raw, id);
  }
  const records = (value: unknown): Record<string, unknown>[] =>
    Array.isArray(value) ? value.filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object') : [];
  return block(id, kind, {
    language: String(raw.language ?? ''),
    title: String(raw.title ?? ''),
    tone: String(raw.tone ?? ''),
    text: String(raw.text ?? ''),
    items: records(raw.items).map((it, j): RichItem => ({ id: typeof it.id === 'string' ? it.id : `${id}-i${j}`, text: String(it.text ?? ''), checked: Boolean(it.checked) })),
    rows: records(raw.rows).map((r, j): RichRow => ({ id: typeof r.id === 'string' ? r.id : `${id}-r${j}`, key: String(r.key ?? ''), value: String(r.value ?? '') })),
  });
}

/**
 * The blocks as a message's formatting keeps them: each with only the fields it fills, and a card's parts with only
 * what differs from a part's defaults and without their ids, which their places give again (`readCard`), so a card of
 * many parts fits the formatting's room
 */
export function keptBlocks(blocks: RichBlock[]): Record<string, unknown>[] {
  return blocks.map((b): Record<string, unknown> => {
    if (b.kind !== 'card') {
      return Object.fromEntries(Object.entries(b).filter(([key, value]): boolean => key !== 'board' && value !== '' && !(Array.isArray(value) && value.length === 0)));
    }
    const plain = leaf('', 'text');
    return {
      id: b.id,
      kind: 'card',
      title: b.title,
      tone: b.tone,
      lines: b.lines.map((line): Record<string, unknown>[] => line.leaves.map((part): Record<string, unknown> => {
        const kept: Record<string, unknown> = { kind: part.kind };
        for (const [key, value] of Object.entries(part)) {
          if (key !== 'id' && key !== 'kind' && key !== 'send' && key !== 'ready' && value !== (plain as unknown as Record<string, unknown>)[key]) {
            kept[key] = value;
          }
        }
        return kept;
      })),
    };
  });
}

/**
 * The blocks with what the person set in them (`cards`, by key): a checklist's ticks (`chk:<message>:<item>`), and in a
 * card a check's tick or a number (`ui:<message>:<part>`) and a choice (`ui:<message>:<block>.<name>`, the part
 * picked); then each button's message is filled in from the card as it stands
 */
export function applyCardState(blocks: RichBlock[], message: string, cards: Map<string, string>): RichBlock[] {
  return blocks.map((b): RichBlock => {
    if (b.kind === 'checklist') {
      return { ...b, items: b.items.map((it): RichItem => {
        const saved = cards.get(`chk:${message}:${it.id}`);
        return saved === undefined ? it : { ...it, checked: saved === '1' };
      }) };
    }
    if (b.kind !== 'card') {
      return b;
    }
    if (b.text === 'drop') {
      const saved = cards.get(`design:${message}:${b.id}`);
      return saved === undefined ? b : { ...b, board: dropBoard(saved) };
    }
    if (b.design) {
      const saved = cards.get(`design:${message}:${b.id}`);
      return saved === undefined ? b : { ...b, design: JSON.stringify({ source: b.lines[0]!.leaves[0]!.copy, state: saved }) };
    }
    if (b.text === 'board') {
      const saved = cards.get(`board:${message}:${b.id}`);
      return saved === undefined ? b : { ...b, board: playBoard(b.lines[0]!.leaves[0]!.sub, saved) };
    }
    if (b.text === 'chat') {
      const saved = cards.get(`chat:${message}:${b.id}`);
      if (saved === undefined) {
        return b;
      }
      // The opening exchange belongs to the answer. The rest belongs to the
      // reader, so applying another edit replaces only their additions.
      const rows = b.rows.slice(0, 2);
      for (const line of saved.split('\n').slice(-8)) {
        const speaker = line[0] === 'a' ? rows[0] : line[0] === 'b' ? rows[1] : undefined;
        const value = line.slice(1).trim();
        if (speaker && value && value.length <= 240) {
          rows.push({ id: `${line[0]}${rows.length}`, key: speaker.key, value });
        }
      }
      return { ...b, rows };
    }
    const lines = b.lines.map((line): UiLine => ({ ...line, leaves: line.leaves.map((part): UiLeaf => {
      if (part.kind === 'choice') {
        const picked = cards.get(`ui:${message}:${b.id}.${part.name}`);
        return picked === undefined ? part : { ...part, checked: picked === part.id };
      }
      const saved = cards.get(`ui:${message}:${part.id}`);
      if (saved === undefined) {
        return part;
      }
      if (part.kind === 'check') {
        return { ...part, checked: saved === '1' };
      }
      const value = Number(saved);
      return part.kind === 'number' && Number.isFinite(value) ? { ...part, num: clamp(value, part.min, part.max) } : part;
    }) }));
    return filled({ ...b, lines });
  });
}

/** The blocks as plain text, for the message's body: what search, previews, Copy and reading aloud use */
export function blocksText(blocks: RichBlock[]): string {
  return blocks.map((b): string => {
    switch (b.kind) {
      case 'heading':
      case 'paragraph':
      case 'code':
        return b.text;
      case 'callout':
        return b.title ? `${b.title}: ${b.text}` : b.text;
      case 'checklist':
        return b.items.map((it): string => `${it.checked ? '[x]' : '[ ]'} ${it.text}`).join('\n');
      case 'list':
      case 'ordered':
        return b.items.map((it, j): string => (b.kind === 'ordered' ? `${j + 1}. ${it.text}` : `• ${it.text}`)).join('\n');
      case 'table':
      case 'citations':
        return (b.title ? `${b.title}\n` : '') + b.rows.map((r): string => `${r.key}: ${r.value}`).join('\n');
      case 'card':
        if (b.text === 'chat') {
          return [b.title, ...b.rows.slice(0, 2).map((r): string => `${r.key}: ${r.value}`)].join('\n');
        }
        return [b.title, ...b.lines.map((line): string => line.leaves.map(partText).filter(Boolean).join(' · '))].filter(Boolean).join('\n');
      default:
        return '';
    }
  }).filter(Boolean).join('\n\n').slice(0, 4000);
}

/** A card from an agent's JSON (`{"card": {…}}`, or the card itself) or a kept one, its parts read and buttons filled in */
function readCard(raw: Record<string, unknown>, id: string): RichBlock {
  const card = raw.card !== null && typeof raw.card === 'object' ? raw.card as Record<string, unknown> : raw;
  let parts = 0;
  if (typeof card.program === 'string' && card.program.trim() && card.program.length <= 4000) {
    return readCard({ title: card.title, lines: [[{ kind: 'text', name: 'novaDesign', text: 'Interactive design', copy: card.program }]] }, id);
  }
  const lines: UiLine[] = [];
  for (const line of Array.isArray(card.lines) ? card.lines.slice(0, limits.lines) : []) {
    const at = `${id}.${lines.length}`;
    const given: unknown[] = Array.isArray(line) ? line : (line !== null && typeof line === 'object' && Array.isArray((line as UiLine).leaves) ? (line as UiLine).leaves : [line]);
    // A part's id is its place among the parts kept, so a card read again from what a message keeps has the same ids
    const leaves = given.slice(0, limits.leaves).flatMap((part): UiLeaf[] => {
      const read = readLeaf(part, '');
      return read !== null && (parts += 1) <= limits.parts ? [read] : [];
    }).map((part, k): UiLeaf => ({ ...part, id: `${at}.${k}` }));
    if (leaves.length > 0) {
      lines.push({ id: at, leaves });
    }
  }
  const tone = String(card.tone ?? '');
  const first = lines[0]?.leaves[0];
  const second = lines[1]?.leaves[0];
  // An untitled button by itself can carry a model-authored next step.
  // Its visible words are the entire message. Ignore any separate action.
  if (!card.title && lines.length === 1 && lines[0]?.leaves.length === 1 && first?.kind === 'button' && first.name === 'novaNextStep') {
    return block(id, 'nextStep', { text: first.text });
  }
  if (lines.length === 2 && first?.name === 'novaChat' && second?.name === 'novaReply'
      && lines.every((line): boolean => line.leaves.length === 1 && line.leaves[0]!.kind === 'text')
      && first.value.trim() && second.value.trim() && first.value !== second.value && first.text && second.text) {
    const rows = [first, second].map((part, i): RichRow => ({ id: i ? 'b1' : 'a0', key: part.value, value: part.text }));
    return block(id, 'card', { text: 'chat', title: text(card.title, 60) || 'Chat', tone: cardTones.has(tone) ? tone : 'info', lines, rows });
  }
  // An app Nova built (`make_app`): its key in the conversation's apps, which the card runs
  if (lines.length === 1 && lines[0]?.leaves.length === 1 && first?.kind === 'text' && first.name === 'novaApp' && first.copy) {
    return block(id, 'card', { text: 'app', title: text(card.title, 60) || 'App', design: first.copy, lines });
  }
  if (lines.length === 1 && lines[0]?.leaves.length === 1 && first?.kind === 'text' && first.name === 'novaDesign' && first.copy) {
    if (first.copy === dropFourSource) {
      return block(id, 'card', { text: 'drop', title: text(card.title, 60) || 'Drop four', board: dropBoard(), lines });
    }
    const design = JSON.stringify({ source: first.copy, state: '{}' });
    return block(id, 'card', { text: 'design', title: text(card.title, 60) || 'Interactive', design, lines });
  }
  if (lines.length === 1 && lines[0]?.leaves.length === 1 && first?.kind === 'text' && first.name === 'novaBoard') {
    const board = playBoard(first.sub);
    if (board.rows.length) {
      return block(id, 'card', { text: 'board', title: text(card.title, 60), board, lines });
    }
  }
  const recipe = lines.length === 1 && lines[0]?.leaves.length === 1 && first?.kind === 'text' && first.name === 'novaArcade'
    && /^(?:flight|maze)\/(?:aurora|orbit|sunset)\/\d{1,10}\/(?:easy|normal|hard)\/[LCR]{12,20}$/.test(first.sub) ? first.sub : '';
  return filled(block(id, 'card', { text: recipe, title: text(card.title, 140), tone: tone === 'tip' ? 'info' : (cardTones.has(tone) ? tone : 'neutral'), lines }));
}

/** A part from an agent's JSON or a kept one: a bare string is text; a kind not in `leafKinds` is left out */
function readLeaf(raw: unknown, id: string): UiLeaf | null {
  const given = typeof raw === 'string' ? { kind: 'text', text: raw } : raw;
  if (given === null || typeof given !== 'object') {
    return null;
  }
  const o = given as Record<string, unknown>;
  const kind = String(o.kind ?? 'text');
  if (!(kind in leafKinds)) {
    return null;
  }
  const part = leaf(id, kind);
  const min = number(o.min, part.min);
  const max = Math.max(min, number(o.max, part.max));
  const tone = String(o.tone ?? '');
  const status = String(o.status ?? '');
  const style = String(o.style ?? '');
  const align = String(o.align ?? '');
  // A name a button can fill in: a letter first, then letters, digits, `_` or `-`; a choice belongs to one
  const name = String(o.name ?? o.group ?? o.id ?? '').replace(/[^\w-]/g, '').replace(/^[^A-Za-z]+/, '').slice(0, 32);
  return {
    ...part,
    name: name !== '' ? name : (kind === 'choice' ? 'choice' : ''),
    text: text(o.text ?? o.label, kind === 'code' ? 4000 : 400),
    sub: text(o.sub, 240),
    value: kind === 'number' ? '' : text(o.value ?? o.badge, 80),
    delta: text(o.delta, 40),
    tone: leafTones.has(tone) ? tone : part.tone,
    style: ['title', 'body', 'caption', 'secondary', 'mono', 'primary'].includes(style) ? style : part.style,
    align: ['start', 'center', 'end'].includes(align) ? align : part.align,
    status: markStatuses.has(status) ? status : part.status,
    percent: clamp(number(o.percent, 0), 0, 100),
    num: kind === 'number' ? clamp(number(o.num ?? o.value, min), min, max) : part.num,
    min,
    max,
    step: number(o.step, 1) > 0 ? number(o.step, 1) : 1,
    unit: text(o.unit, 24),
    checked: Boolean(o.checked),
    language: text(o.language, 40),
    template: text(o.template ?? o.send, 400),
    copy: text(o.copy, 4000),
  };
}

/** Each button's message filled in from the card's values; a button is ready when every value it names is set */
function filled(card: RichBlock): RichBlock {
  const values = new Map<string, string>();
  const ticked: string[] = [];
  const numbers = new Map<string, number>();
  for (const part of card.lines.flatMap((line): UiLeaf[] => line.leaves)) {
    if (part.kind === 'choice' && part.checked) {
      values.set(part.name, part.text);
    } else if (part.kind === 'number' && part.name !== '') {
      numbers.set(part.name, part.num);
      values.set(part.name, part.unit !== '' ? `${part.num} ${part.unit}` : `${part.num}`);
    } else if (part.kind === 'check') {
      if (part.checked) {
        ticked.push(part.text);
      }
      if (part.name !== '') {
        values.set(part.name, part.checked ? part.text : '');
      }
    }
  }
  if (!values.has('checked')) {
    values.set('checked', ticked.join(', '));
  }
  const choices = new Set(card.lines.flatMap((line): UiLeaf[] => line.leaves).filter((part): boolean => part.kind === 'choice').map((part): string => part.name));
  return { ...card, lines: card.lines.map((line): UiLine => ({ ...line, leaves: line.leaves.map((part): UiLeaf => {
    if (part.kind === 'meter' && part.name === 'novaProgress') {
      const current = numbers.get('current') ?? 0;
      const target = numbers.get('target') ?? 0;
      const percent = target > 0 ? Math.round(100 * current / target) : 0;
      return { ...part, value: `${percent}%`, percent: clamp(percent, 0, 100) };
    }
    if (part.kind === 'metric' && part.name === 'novaCalculation') {
      return { ...part, value: calculate(part, numbers) };
    }
    if (part.kind === 'text' && part.name === 'novaQuiz') {
      const answer = values.get('answer');
      const result = answer === part.value ? 'Correct!' : `The answer is ${part.value}.`;
      return { ...part, text: answer ? `${result} ${part.sub}`.trim() : 'Choose an answer to check it.' };
    }
    if (part.kind !== 'button') {
      return part;
    }
    // A name no part of the card has reads as nothing, and does not hold the button back
    let ready = true;
    const send = part.template.replace(/\{([\w-]+)\}/g, (_, name: string): string => {
      const value = values.get(name) ?? '';
      if (value === '' && (values.has(name) || choices.has(name))) {
        ready = false;
      }
      return value;
    }).trim();
    return { ...part, send, ready: part.copy !== '' || (ready && send !== '') };
  }) })) };
}

// The model chooses an operation from a closed set. Recalculate on the
// device with the reader's numbers, including when reopening a saved reply.
function calculate(output: UiLeaf, numbers: Map<string, number>): string {
  const a = numbers.get('first');
  const b = numbers.get('second');
  if (a === undefined || b === undefined) {
    return '—';
  }
  let result: number;
  switch (output.sub) {
    case 'sum': result = a + b; break;
    case 'subtract': result = a - b; break;
    case 'multiply': result = a * b; break;
    case 'divide': result = a / b; break;
    case 'percent': result = a * b / 100; break;
    case 'split': result = a * (100 + (numbers.get('tip') ?? 0)) / (100 * b); break;
    default: return '—';
  }
  if (!Number.isFinite(result)) {
    return '—';
  }
  const value = output.sub === 'split' ? result.toFixed(2) : String(Math.round(result * 100) / 100);
  return /^[€£$¥]$/.test(output.unit) ? output.unit + value : `${value} ${output.unit}`.trim();
}

function partText(part: UiLeaf): string {
  switch (part.kind) {
    case 'metric':
      return `${part.text}: ${part.value}${part.delta ? ` (${part.delta})` : ''}`;
    case 'meter':
      return `${part.text}: ${part.value || `${part.percent}%`}`;
    case 'mark':
      return `${part.status === 'added' ? '+ ' : (part.status === 'removed' ? '- ' : '')}${part.text}${part.sub ? ` — ${part.sub}` : ''}`;
    case 'check':
      return `${part.checked ? '[x]' : '[ ]'} ${part.text}`;
    case 'choice':
      return `${part.checked ? '(•)' : '( )'} ${part.text}${part.sub ? ` — ${part.sub}` : ''}`;
    case 'number':
      return `${part.text}: ${part.num}${part.unit ? ` ${part.unit}` : ''}`;
    case 'button':
    case 'divider':
      return '';
    default:
      return part.text;
  }
}

function block(id: string, kind: string, fields: Partial<RichBlock>): RichBlock {
  return { id, kind, design: '', board: emptyBoard, language: '', title: '', tone: '', text: '', items: [], rows: [], lines: [], ...fields };
}

function leaf(id: string, kind: string): UiLeaf {
  return {
    id, kind, name: '', text: '', sub: '', value: '', delta: '', tone: 'neutral', style: kind === 'button' ? 'primary' : 'body',
    align: 'start', status: 'info', percent: 0, num: 0, min: 0, max: 100, step: 1, unit: '', checked: false, language: '',
    template: '', send: '', ready: false, copy: '',
  };
}

const checkItem = /^[-*]\s+\[[ xX]\]\s+/;
const listItem = /^(?:[-*•]|\d+[.)])\s+/;
const tableStarts = (lines: string[], i: number): boolean => lines[i]!.trim().startsWith('|') && i + 1 < lines.length && /^\|[\s:-]+\|/.test(lines[i + 1]!.trim());
const cells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c): string => c.trim());

// A draft can end between the two stars of a marker. Show its words as
// they arrive without moving them when the closing marker arrives.
function draftLine(line: string): string {
  if (line.trimStart().startsWith('```')) {
    return line;
  }
  const text = line
    .replace(/(^|\s)\*\*([^*]*)\*?$/, '$1$2')
    .replace(/(^|\s)__([^_]*)_?$/, '$1$2')
    .replace(/(^|\s)`([^`]*)$/, '$1$2')
    .replace(/\s\*$/, '');
  const marker = /^(?:#{1,3}|[-*•]|\d+[.)]|[-*]\s+\[[ xX]?\]?|>\s*(?:\[(?:![^\]]*)?)?)$/;
  return marker.test(text.trim()) ? '' : text;
}

const stripInline = (s: string): string => s.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1').replace(/`([^`]+)`/g, '$1');
const text = (value: unknown, max: number): string => (typeof value === 'string' ? value : (typeof value === 'number' ? String(value) : '')).slice(0, max);
const number = (value: unknown, fallback: number): number => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? fallback : Number(value));
const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));
const json = (source: string): unknown => {
  try {
    return JSON.parse(source);
  } catch {
    return null;
  }
};
