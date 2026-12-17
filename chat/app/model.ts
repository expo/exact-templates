import type { Board } from './board';
import { parseBlocks } from './blocks';

export interface RichItem {
  id: string;
  text: string;
  checked: boolean;
}

export interface RichRow {
  id: string;
  key: string;
  value: string;
}

/** One part of a card's line (`blocks.ts` says what each kind reads) */
export interface UiLeaf {
  id: string;
  kind: string;
  name: string;
  text: string;
  sub: string;
  value: string;
  delta: string;
  tone: string;
  style: string;
  align: string;
  status: string;
  percent: number;
  num: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  checked: boolean;
  language: string;
  template: string;
  send: string;
  ready: boolean;
  copy: string;
}

export interface UiLine {
  id: string;
  leaves: UiLeaf[];
}

export interface PollChoiceInfo {
  position: number;
  text: string;
  votes: number;
  voted: boolean;
}

export interface RichBlock {
  design: string;
  board: Board;
  id: string;
  kind: string;
  language: string;
  title: string;
  tone: string;
  text: string;
  items: RichItem[];
  rows: RichRow[];
  lines: UiLine[];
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
  /** The name above the first incoming bubble in a group run */
  author: string;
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
export type SavedMessage = Omit<Message, 'stamped' | 'endsRun' | 'last' | 'quoted' | 'author'> & {
  sender?: string;
  author?: string;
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
  bio: string;
  isAgent: boolean;
}

/** A conversation as the list shows it: its person or group, its unsent draft, its latest message's time and text, and read state. */
export interface Thread extends Person {
  /** The handles of the group's members, including the viewer. Empty in a direct chat. */
  members: string[];
  draft: string;
  /** When its latest message was sent, 0 with none */
  latestAt: number;
  latestBody: string;
  latestKind: string;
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

/** A step in a saved reply’s disclosure. */
export interface AgentStepInfo {
  id: string;
  label: string;
  status: string;
}

export interface AgentMemoryInfo {
  key: string;
  value: string;
}

/** An app the agent built in the conversation: its key, which its card names, its title, and its plan in base64 */
export interface AgentApp {
  key: string;
  title: string;
  plan: string;
  /** The bytecode of the app's TypeScript, in base64, and its bake's module receipt; empty for a Contract app */
  logic: string;
  receipt: string;
}

/** The current draft, the active or most recent run, and the conversation’s settings. */
export interface AgentState {
  contact: string;
  streaming: boolean;
  streamStatus: string;
  streamLabel: string;
  streamThinking: string;
  streamBody: string;
  /** The key Nova's answer will be saved under, which its live row takes from its first frame */
  streamKey: string;
  streamRunId: string;
  streamBlocks: RichBlock[];
  streamRuns: StreamRun[];
  activeRunId: string;
  activeStatus: string;
  triggerMessage: string;
  pendingStepId: string;
  pendingLabel: string;
  enabled: boolean;
  mode: string;
  requireApproval: boolean;
  /** A group the agent is not in yet, which its options can add the agent to */
  canAdd: boolean;
  memory: AgentMemoryInfo[];
  /** The person's latest voice call with Nova: its key and status, OpenAI's answer while live, and why it ended */
  callKey: string;
  callStatus: string;
  callAnswer: string;
  callError: string;
  apps: AgentApp[];
}

/** An empty Thread placeholder for an unknown or not-yet-loaded conversation. */
export function emptyThread(id = ''): Thread {
  return {
    id, name: '', short: '', initials: '', phone: '', email: '', bio: '', isAgent: false,
    members: [], draft: '', latestAt: 0, latestBody: '', latestKind: '', seen: true,
  };
}

/** An empty AgentState placeholder. */
export function emptyAgentState(contact = ''): AgentState {
  return {
    contact, streaming: false, streamStatus: '', streamLabel: '', streamThinking: '', streamBody: '',
    streamBlocks: [], streamRuns: [], streamKey: '', streamRunId: '',
    activeRunId: '', activeStatus: '', triggerMessage: '',
    pendingStepId: '', pendingLabel: '',
    enabled: true, mode: 'mention', requireApproval: false, canAdd: false,
    memory: [],
    callKey: '', callStatus: '', callAnswer: '', callError: '', apps: [],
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
  const endsRun = (index: number): boolean => {
    const next = messages[index + 1];
    return next === undefined || next.mine !== messages[index]!.mine || next.sender !== messages[index]!.sender || stamped(index + 1);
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
      author: !mine && (index === 0 || endsRun(index - 1)) ? messages[index]!.author ?? '' : '',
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

interface StreamRun {
  id: string;
  start: number;
  end: number;
}

export interface StreamText {
  markdown: string;
  blocks: RichBlock[];
  runs: StreamRun[];
}

/** Keep the last few additions separately so overlapping fades finish independently.
 * The rest of the reply draws at full contrast, including any text the parser revised. */
export function streamText(markdown: string, previous?: StreamText): StreamText {
  if (previous?.markdown === markdown) {
    return previous;
  }
  const blocks = parseLiveBlocks(markdown);
  const runs: StreamRun[] = [];
  function extend(id: string, text: string, before = ''): void {
    if (!text.startsWith(before)) {
      return;
    }
    if (previous && before) {
      runs.push(...previous.runs.filter((run): boolean => run.id === id));
    }
    if (text.length > before.length) {
      runs.push({ id, start: before.length, end: text.length });
    }
  }
  for (const [index, block] of blocks.entries()) {
    const old = previous?.blocks[index];
    const prior = old?.kind === block.kind && old.id === block.id ? old : undefined;
    if (block.kind === 'heading' || block.kind === 'paragraph') {
      extend(block.id, block.text, prior?.text);
    } else if (block.kind === 'list' || block.kind === 'ordered') {
      for (const [i, item] of block.items.entries()) {
        extend(item.id, item.text, prior?.items[i]?.text);
      }
    }
  }
  return { markdown, blocks, runs: runs.slice(-6) };
}

export function parseLiveBlocks(markdown: string): RichBlock[] {
  // An incomplete fence can flash as inline text or a blank line of code.
  const visible = markdown.replace(/(?:^|\n)[ \t]*`{1,2}$/, '');
  return parseBlocks(visible, [], 'draft').filter((block): boolean => block.kind !== 'nextStep');
}
