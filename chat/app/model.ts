export interface RichItem {
  id: string;
  text: string;
  checked: boolean;
  sub: string;
  badge: string;
  actionPrompt: string;
}

export interface RichRow {
  id: string;
  key: string;
  value: string;
  delta: string;
  percent: number;
  tone: string;
}

export interface PollChoiceInfo {
  position: number;
  text: string;
  votes: number;
  voted: boolean;
}

export interface RichBlock {
  id: string;
  kind: string;
  language: string;
  title: string;
  tone: string;
  text: string;
  minVal: number;
  maxVal: number;
  step: number;
  numVal: number;
  unit: string;
  items: RichItem[];
  rows: RichRow[];
}

export interface CatalogItem {
  id: string;
  domain: string;
  title: string;
  summary: string;
  prompt: string;
  primitives: string;
}

export interface Message {
  id: string;
  body: string;
  mine: boolean;
  at: number;
  /** The id of the message whose thread it replies in, the thread's first message; empty for none */
  reply: string;
  /** That message's text, shown above the reply: empty where it was deleted, for none, or where the row above is in the same thread */
  quoted: string;
  /** Whether the time heads it: the conversation's first message, or one sent an hour or more after the one before */
  stamped: boolean;
  endsRun: boolean;
  last: boolean;
  receipt: string;
  /** When it was read, for a receipt that says "Read" */
  readAt: number;
  /** The agent run that produced this message, empty for human messages */
  agentRun: string;
  /** Structured rich blocks parsed from `messages.formatting` */
  blocks: RichBlock[];
  /** Persisted reasoning summary for agent messages */
  thinking: string;
  /** Thinking duration in milliseconds */
  thinkingMs: number;
  /** Model identifier that generated this message */
  model: string;
  /** Tool and citation steps recorded for this agent message */
  steps: AgentStepInfo[];
  /** Suggested one-tap follow-up prompts attached to an agent reply */
  followups: string[];
  /** Whether the viewer reacted positively to this message */
  liked: boolean;
  /** Interactive poll metadata (empty for non-poll messages) */
  pollQuestion: string;
  pollClosed: boolean;
  /** A vote for another choice adds to the person's, rather than replacing it */
  pollMultiple: boolean;
  pollTotalVotes: number;
  pollChoices: PollChoiceInfo[];
}

/** A message as the server holds it, read for one person: where its run ends and its stamp are derived when it is shown (`present`). */
export type SavedMessage = Omit<Message, 'stamped' | 'endsRun' | 'last' | 'quoted'> & {
  /** Its place in its conversation, which windows and read markers count by */
  ordinal: number;
  /** The text of the first message of the thread it replies in */
  quoted?: string;
};

/** A message sent this long after the one before it opens a new part of the conversation, headed by the time. */
const stampGap = 3_600_000;

/** A person or AI agent, as the server knows them: `id` is the name the app knows them by. */
export interface Person {
  id: string;
  name: string;
  short: string;
  initials: string;
  /** Fictional: a number in 555-0100 to 555-0199, which North American numbering keeps for fiction, and an address at `.example` (RFC 2606). */
  phone: string;
  email: string;
  isAgent: boolean;
}

/** A conversation as the list shows it: its person or group, its unsent draft, its latest message's time and text, and read state. */
export interface Thread extends Person {
  draft: string;
  /** When its latest message was sent, 0 with none */
  latestAt: number;
  latestBody: string;
  /** Whether the viewer has read up to its newest message from another participant, or it has none */
  seen: boolean;
}

/** How many of a conversation's latest messages its transcript loads first. */
export const viewing = 50;
/** How many more messages a transcript loads at an edge it reaches. */
export const loadMore = 50;
/**
 * The most messages a transcript's window holds: loading at one edge lets go of the other's beyond them. They must
 * span the transcript's `reach-margin` above the reader (5,000 points), a page landed past it, the screen, and its
 * margin below the reader (a screen): on a 1,300-point iPad screen, 9,500 points, or 250 one-line messages of about 38
 * points each, and 300 leave a page to spare. With fewer, a page landing at one edge would let go of rows within the
 * other's margin, which would load them back. The backend's `between` and `tail` answer this many.
 */
export const kept = 300;

/**
 * Part of a conversation, as its transcript shows it (LLP 1027.004): its latest messages as it opens, else a window
 * the reader scrolled to, and the cursors that load more before or after them. `earlier` and `later` are the new
 * window's first and last rows (`later` empty: the conversation's end, which then follows new messages), `earlierEnd`
 * and `laterStart` its other edge, so that it holds no more than `kept` rows. A cursor is a message's ordinal, or
 * `~` and an ordinal for the `loadMore` messages before that one.
 */
export interface Window {
  contact: string;
  /** The conversation as the list shows it, for a conversation the list has not loaded */
  thread: Thread;
  rows: Message[];
  hasEarlier: boolean;
  earlier: string;
  earlierEnd: string;
  hasLater: boolean;
  later: string;
  laterStart: string;
  /** The message a search asked for the window around (`transcript` in app.ts), even when it holds the latest instead; '' for any other window. */
  around: string;
}

/** A thread as its replies' transcript shows it (`loadReplies`). */
export interface Replies {
  rows: Message[];
}

/** Who is typing in the open conversation, besides the viewer; `answer` counts the answers, so that each is new. */
export interface Typers {
  people: string[];
  answer: number;
}

/**
 * What the change poll has heard: `durable` is the server's position the device has synced to, `answer` counts each
 * turn, `queued` counts sends waiting for the server, and `backoffMs` gives the delay before asking again after a
 * failure.
 */
export interface Feed {
  ok: boolean;
  error: string;
  answer: number;
  durable: number;
  queued: number;
  backoffMs: number;
}

/** The open conversation's live stream: `presence` counts its news of who is there, `streams` of the agent's draft. */
export interface Live {
  presence: number;
  streams: number;
}

/** An AI agent registered on the server. */
export interface AgentInfo {
  principal: string;
  handle: string;
  name: string;
  short: string;
  initials: string;
  bio: string;
  model: string;
  tools: string[];
  defaultMode: string;
  requireApproval: boolean;
}

/** One step of an agentic run (thought, tool call, approval gate, or citation). */
export interface AgentStepInfo {
  id: string;
  position: number;
  kind: string;
  tool: string;
  label: string;
  status: string;
  at: number;
  finishedAt: number;
}

/** One agentic run in a conversation. */
export interface AgentRunInfo {
  id: string;
  agent: string;
  triggerMessage: string;
  requestedBy: string;
  status: string;
  model: string;
  summary: string;
  thinking: string;
  thinkingMs: number;
  replyMessage: string;
  error: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  startedAt: number;
  finishedAt: number;
  steps: AgentStepInfo[];
}

/** A remembered fact stored for a conversation. */
export interface AgentMemoryInfo {
  key: string;
  value: string;
  updatedBy: string;
  updatedAt: number;
}

/** Live and durable agentic chat state for a conversation. */
export interface AgentState {
  contact: string;
  streaming: boolean;
  streamStatus: string;
  streamLabel: string;
  streamThinking: string;
  streamBody: string;
  streamStartedAt: number;
  /** The key Nova's answer will be saved under, which its live row takes from its first frame */
  streamKey: string;
  streamBlocks: RichBlock[];
  activeRunId: string;
  activeStatus: string;
  activeSummary: string;
  pendingStepId: string;
  pendingTool: string;
  pendingLabel: string;
  enabled: boolean;
  mode: string;
  instructions: string;
  requireApproval: boolean;
  /** A group the agent is not in yet, which its options can add the agent to */
  canAdd: boolean;
  runs: AgentRunInfo[];
  memory: AgentMemoryInfo[];
}

/** An empty Thread placeholder for an unknown or not-yet-loaded conversation. */
export function emptyThread(id = ''): Thread {
  return {
    id, name: '', short: '', initials: '', phone: '', email: '', isAgent: false,
    draft: '', latestAt: 0, latestBody: '', seen: true,
  };
}

/** An empty AgentState placeholder. */
export function emptyAgentState(contact = ''): AgentState {
  return {
    contact, streaming: false, streamStatus: '', streamLabel: '', streamThinking: '', streamBody: '',
    streamStartedAt: 0, streamBlocks: [], streamKey: '',
    activeRunId: '', activeStatus: '', activeSummary: '',
    pendingStepId: '', pendingTool: '', pendingLabel: '',
    enabled: true, mode: 'mention', instructions: '', requireApproval: false, canAdd: false,
    runs: [], memory: [],
  };
}

/** The cursor of the message with ordinal `ordinal`, or of the `loadMore` before it. */
export const cursor = (ordinal: number): string => String(ordinal);
export const before = (ordinal: number): string => `~${ordinal}`;

/**
 * A window from the rows the server or cache answered: `rows` are the window's, oldest first, `earlier` the up to
 * `loadMore` before them and `later` the up to `loadMore` + 1 after them, the one past `loadMore` saying the
 * conversation goes on. Its cursors follow LLP 1027.004 D2: the window `older` loads keeps its first `kept` rows,
 * the one `newer` loads its last.
 */
export function windowOf(thread: Thread, rows: SavedMessage[], earlier: SavedMessage[], later: SavedMessage[]): Window {
  const next = later.slice(0, loadMore);
  const reachesEnd = later.length === 0;
  const withEarlier = [...earlier, ...rows];
  const withLater = [...rows, ...next];
  return {
    contact: thread.id,
    thread,
    rows: present([...earlier.slice(-1), ...rows, ...later.slice(0, 1)], Math.min(1, earlier.length), Math.min(1, earlier.length) + rows.length),
    hasEarlier: earlier.length > 0,
    earlier: earlier.length > 0 ? cursor(earlier[0]!.ordinal) : '',
    earlierEnd: withEarlier.length <= kept ? (reachesEnd ? '' : cursor(rows.at(-1)!.ordinal)) : cursor(withEarlier[kept - 1]!.ordinal),
    hasLater: !reachesEnd,
    later: later.length <= loadMore ? '' : cursor(next.at(-1)!.ordinal),
    laterStart: withLater.length === 0 ? '' : cursor(withLater[Math.max(0, withLater.length - kept)]!.ordinal),
    around: '',
  };
}

/** The threads, the one with the most recent message first, those with none by name. */
export function latestFirst(threads: Thread[]): Thread[] {
  return threads.sort((a, b): number => b.latestAt - a.latestAt || a.name.localeCompare(b.name));
}

/** A message a search found: its conversation, and its text trimmed around the match, with the match split out to be highlighted. */
export interface Found {
  key: string;
  thread: string;
  name: string;
  initials: string;
  message: string;
  at: number;
  mine: boolean;
  before: string;
  match: string;
  after: string;
}

/** What a search found: the conversations whose name holds it, then the messages whose text does. */
export interface Search {
  /** The text searched for, trimmed */
  query: string;
  threads: Thread[];
  found: Found[];
}

/** The most messages a search answers, the newest: the list shows them all at once. The backend's `search` answers this many. */
export const searchLimit = 100;

/**
 * A message's text around the first match of `needle`, as the platform trims a search result: a window of 200
 * characters centred on the match, widened to the whole words it reaches into, with an ellipsis on each side cut.
 * The match is split out, to be highlighted; null when there is none.
 */
export function snippet(body: string, needle: string): { before: string; match: string; after: string } | null {
  const hit = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu').exec(body);
  if (hit === null) {
    return null;
  }
  const end = hit.index + hit[0].length;
  const words = [...body.matchAll(/\S+/gu)].map((word): [number, number] => [word.index, word.index + word[0].length]);
  const first = words.findIndex(([, wordEnd]): boolean => wordEnd >= hit.index - 100);
  const last = words.findLastIndex(([wordStart]): boolean => wordStart <= end + 100);
  return {
    before: (first > 0 ? '…' : '') + body.slice(words[first]![0], hit.index),
    match: hit[0],
    after: body.slice(end, words[last]![1]) + (last < words.length - 1 ? '…' : ''),
  };
}

/**
 * The part of a message's text a search matched: the whole query where the text holds it, else its first word that a
 * word of the text starts with (the server matches each of the query's words at a word's start, apart).
 */
export function matched(body: string, query: string): { before: string; match: string; after: string } | null {
  const needle = query.trim();
  return snippet(body, needle)
    ?? needle.split(/\s+/u).map((word): ReturnType<typeof snippet> => snippet(body, word)).find((part): boolean => part !== null)
    ?? null;
}

/** Messages `from` to `to` (exclusive) as the view reads them, each stamped, quoting and ending its run as its neighbours say, those outside the range included. */
export function present(messages: SavedMessage[], from = 0, to = messages.length): Message[] {
  const stamped = (index: number): boolean => index === 0 || messages[index]!.at - messages[index - 1]!.at >= stampGap;
  // A run ends where the balloon below is from the other side or under a stamp: a balloon keeps its tail unless one from its side lies right below it
  const endsRun = (index: number): boolean => {
    const next = messages[index + 1];
    return next === undefined || next.mine !== messages[index]!.mine || stamped(index + 1);
  };
  // Quote the message a reply answers unless the row above is in its thread, as its first message or another reply
  const quotes = (index: number): boolean => {
    const above = messages[index - 1];
    const { reply } = messages[index]!;
    return reply !== '' && (above === undefined || (above.id !== reply && above.reply !== reply));
  };
  return messages.slice(from, to).map(({ id, body, mine, at, reply, quoted, receipt, readAt, agentRun, blocks, thinking, thinkingMs, model, steps, followups, liked, pollQuestion, pollClosed, pollMultiple, pollTotalVotes, pollChoices }, offset): Message => {
    const index = from + offset;
    return {
      id, body, mine, at, reply, receipt, readAt,
      quoted: quotes(index) ? quoted ?? '' : '',
      agentRun: agentRun ?? '',
      blocks: blocks ?? [],
      thinking: thinking ?? '',
      thinkingMs: thinkingMs ?? 0,
      model: model ?? '',
      steps: steps ?? [],
      followups: followups ?? [],
      liked: Boolean(liked),
      pollQuestion: pollQuestion ?? '',
      pollClosed: Boolean(pollClosed),
      pollMultiple: Boolean(pollMultiple),
      pollTotalVotes: pollTotalVotes ?? 0,
      pollChoices: pollChoices ?? [],
      stamped: stamped(index),
      endsRun: endsRun(index),
      last: index === messages.length - 1,
    };
  });
}

/** `rows` with `item` sent after them, as `present` would show the two: the row before it ends its run as it says and keeps the rest. */
export function append(rows: Message[], item: SavedMessage): Message[] {
  const previous = rows.at(-1);
  if (previous === undefined) {
    return present([item]);
  }
  const [beforeItem, next] = present([{ ...previous, ordinal: 0 }, item]);
  return [...rows.slice(0, -1), { ...previous, endsRun: beforeItem!.endsRun, last: false }, next!];
}

/** A message the viewer is sending, as it shows before the server has it: no receipt yet. */
export function sending(id: string, body: string, at: number, reply = ''): SavedMessage {
  return {
    id, body, mine: true, at, reply, receipt: '', readAt: 0, ordinal: 0,
    agentRun: '', blocks: [], thinking: '', thinkingMs: 0, model: '', steps: [], followups: [], liked: false,
    pollQuestion: '', pollClosed: false, pollMultiple: false, pollTotalVotes: 0, pollChoices: [],
  };
}

/**
 * Memoized lightweight client-side Markdown → RichBlock[] parser used to render
 * live streamed tokens in rich format with zero redundant re-parsing.
 */
let lastLiveMd = '';
let lastLiveBlocks: RichBlock[] = [];

export function parseLiveBlocks(markdown: string): RichBlock[] {
  if (markdown === lastLiveMd) return lastLiveBlocks;
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: RichBlock[] = [];
  const push = (kind: string, fields: Partial<RichBlock>): void => {
    blocks.push({
      id: `b-${blocks.length}`, kind, language: '', title: '', tone: '', text: '',
      minVal: 0, maxVal: 100, step: 1, numVal: 0, unit: '', items: [], rows: [], ...fields,
    });
  };
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) { i += 1; continue; }
    // A fence's info string may say more after its language (```js title=x)
    const fence = /^```([a-zA-Z0-9_+-]*)(?:\s.*)?$/.exec(trimmed);
    if (fence) {
      const codeLines: string[] = [];
      for (i += 1; i < lines.length && !/^```\s*$/.test(lines[i]!.trim()); i += 1) codeLines.push(lines[i]!);
      if (i < lines.length) i += 1;
      if (fence[1] !== 'ui') {
        push('code', { language: fence[1] || 'text', text: codeLines.join('\n') });
      }
      continue;
    }
    const reminder = /^>\s*\[!reminder\|key=([^|\]]+)\|mins=([^\]]+)\]\s*(.*)$/i.exec(trimmed);
    if (reminder) {
      const notes: string[] = [];
      for (i += 1; i < lines.length && lines[i]!.trim().startsWith('>'); i += 1) notes.push(stripInline(lines[i]!.trim().replace(/^>\s?/, '')));
      push('schedule_card', { title: reminder[1]!.trim(), tone: `${reminder[2]!.trim()}m`, text: stripInline(reminder[3]!.trim()), language: notes.join(' ').trim() });
      continue;
    }
    const callout = /^>\s*\[!(tip|info|warning|success)\]\s*(.*)$/i.exec(trimmed);
    if (callout) {
      const tone = callout[1]!.toLowerCase();
      const bodyLines: string[] = [];
      for (i += 1; i < lines.length && lines[i]!.trim().startsWith('>'); i += 1) bodyLines.push(stripInline(lines[i]!.trim().replace(/^>\s?/, '')));
      push('callout', { tone, title: callout[2]!.trim() || tone[0]!.toUpperCase() + tone.slice(1), text: bodyLines.join('\n').trim() });
      continue;
    }
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|[\s:-]+\|/.test(lines[i + 1]!.trim())) {
      const title = splitTable(trimmed).join(' · ');
      const rows: RichRow[] = [];
      for (i += 2; i < lines.length && lines[i]!.trim().startsWith('|'); i += 1) {
        const cells = splitTable(lines[i]!);
        if (cells.length >= 2) {
          rows.push({ id: `r-${rows.length}`, key: stripInline(cells[0]!), value: stripInline(cells.slice(1).join(' · ')), delta: '', percent: 0, tone: '' });
        }
      }
      push('table', { title, rows });
      continue;
    }
    const heading = /^#{1,3}\s+(.+)$/.exec(trimmed);
    if (heading) { push('heading', { text: stripInline(heading[1]!.trim()) }); i += 1; continue; }
    if (/^[-*]\s+\[[ xX]\]\s+/.test(trimmed)) {
      const items: RichItem[] = [];
      while (i < lines.length && /^[-*]\s+\[[ xX]\]\s+/.test(lines[i]!.trim())) {
        const m = /^[-*]\s+\[([ xX])\]\s+(.+)$/.exec(lines[i]!.trim())!;
        items.push({ id: `i-${items.length}`, text: stripInline(m[2]!.trim()), checked: m[1]!.toLowerCase() === 'x', sub: '', badge: '', actionPrompt: '' });
        i += 1;
      }
      push('checklist', { items });
      continue;
    }
    if (/^(?:[-*•]|\d+[.)])\s+/.test(trimmed)) {
      const ordered = /^\d+[.)]\s+/.test(trimmed);
      const items: RichItem[] = [];
      while (i < lines.length && /^(?:[-*•]|\d+[.)])\s+/.test(lines[i]!.trim())) {
        items.push({ id: `i-${items.length}`, text: stripInline(lines[i]!.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '')), checked: false, sub: '', badge: '', actionPrompt: '' });
        i += 1;
      }
      push(ordered ? 'ordered' : 'list', { items });
      continue;
    }
    // A paragraph takes its first line whatever it is, so that a line no block above took (a draft cut in the middle of
    // `> [!tip]`) cannot stop the parse, and runs until a line that starts another block
    const para = [stripInline(trimmed)];
    for (i += 1; i < lines.length; i += 1) {
      const cur = lines[i]!.trim();
      if (!cur || cur.startsWith('```') || cur.startsWith('> [!') || /^#{1,3}\s+/.test(cur) || /^(?:[-*•]|\d+[.)])\s+/.test(cur)) break;
      para.push(stripInline(cur));
    }
    push('paragraph', { text: para.join(' ') });
  }
  lastLiveMd = markdown;
  lastLiveBlocks = blocks;
  return blocks;
}

const splitTable = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c): string => c.trim());
const stripInline = (text: string): string => text.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1').replace(/`([^`]+)`/g, '$1');
