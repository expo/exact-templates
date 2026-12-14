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
}

/** A message as it is saved: its stamp and where its run ends are derived when it is shown (`present`); files saved before read times have none. */
export type SavedMessage = Omit<Message, 'stamped' | 'endsRun' | 'last' | 'readAt' | 'quoted'> & { readAt?: number; quoted?: string };

/** A message sent this long after the one before it opens a new part of the conversation, headed by the time. */
const stampGap = 3_600_000;

export interface Conversation {
  version: 1;
  serial: number;
  messages: SavedMessage[];
  /** The unsent draft, and the text it replied to, which the import drops; the first saved files have neither. */
  draft?: string;
  reply?: string;
}

export interface Contact {
  id: string;
  name: string;
  short: string;
  initials: string;
  /** Fictional: a number in 555-0100 to 555-0199, which North American numbering keeps for fiction, and an address at `.example` (RFC 2606). */
  phone: string;
  email: string;
}

/** A conversation as the list shows it: its person, its unsent draft, and its latest message's time and text. */
export interface Thread extends Contact {
  draft: string;
  /** When its latest message was sent, 0 with none */
  latestAt: number;
  latestBody: string;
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
 * other's margin, which would load them back.
 */
export const kept = 300;

/**
 * Part of a conversation, as its transcript shows it (LLP 1027.004): its latest messages as it opens, else a window
 * the reader scrolled to, and the cursors that load more before or after them. `earlier` and `later` are the new window's first and last
 * rows (`later` empty: the conversation's end, which then follows new messages), `earlierEnd` and `laterStart` its
 * other edge, so that it holds no more than `kept` rows.
 */
export interface Window {
  contact: string;
  /** The conversation as the list shows it, for a conversation the list has not loaded */
  thread: Thread;
  rows: Message[];
  /** The number its newest message was saved under, which a send counts on. */
  serial: number;
  hasEarlier: boolean;
  earlier: string;
  earlierEnd: string;
  hasLater: boolean;
  later: string;
  laterStart: string;
  /** The message a search asked for the window around (`around` in app.ts), even when it holds the latest instead; '' for any other window. */
  around: string;
}

/** A thread as its replies' transcript shows it (`loadReplies`), and its conversation's `serial`, as a `Window` holds it. */
export interface Replies {
  rows: Message[];
  serial: number;
}

/** Every conversation, by its contact's `id`, as the files of earlier versions saved it, which the store imports once. */
export interface Store {
  version: 2;
  conversations: Record<string, Conversation>;
}

export const contacts: Contact[] = [
  { id: 'alex', name: 'Alex Morgan', short: 'Alex', initials: 'AM', phone: '+1-415-555-0101', email: 'alex.morgan@mail.example' },
  { id: 'priya', name: 'Priya Shah', short: 'Priya', initials: 'PS', phone: '+1-415-555-0102', email: 'priya.shah@mail.example' },
  { id: 'jordan', name: 'Jordan Lee', short: 'Jordan', initials: 'JL', phone: '+1-415-555-0103', email: 'jordan.lee@mail.example' },
];

/** The seeded conversations: when each began, and how long after that its last sent message was read (0: not read). */
const seeds: Record<string, { start: number; read: number; bodies: [boolean, string][] }> = {
  alex: {
    start: 1_792_694_460_000,
    read: 300_000,
    bodies: [
      [false, 'Hey! Are you around this afternoon?'],
      [false, 'I was thinking we could grab a coffee.'],
      [true, 'Yes! I just have one thing to finish.'],
      [true, 'How does 3 sound?'],
      [false, 'Perfect. The little place on the corner?'],
      [true, 'The one with the really good pastries?'],
      [false, 'That’s the one ☺️'],
      [false, 'I’ll try to get us a table outside.'],
      [true, 'Love that. It’s such a nice day.'],
      [false, 'Also, remind me to show you the photos from the weekend.'],
      [true, 'Oh yes, I want to see those!'],
      [true, 'See you there 🙂'],
    ],
  },
  priya: {
    start: 1_792_688_700_000,
    read: 240_000,
    bodies: [
      [false, 'Morning! Did the package arrive?'],
      [true, 'It did, thank you so much!'],
      [false, 'Yay 🎉 Let me know if it fits.'],
      [true, 'Trying it on tonight. I’ll send a picture.'],
    ],
  },
  jordan: {
    start: 1_792_638_720_000,
    read: 0,
    bodies: [
      [true, 'Are we still on for the game on Saturday?'],
      [false, 'Absolutely. I’ll pick you up at 6.'],
      [true, 'Great, I’ll bring snacks.'],
      [false, 'Perfect, see you then!'],
    ],
  },
};

export function seedConversation(id: string): Conversation {
  const seed = seeds[id]!;
  const lastMine = seed.bodies.findLastIndex(([mine]): boolean => mine);
  return {
    version: 1,
    serial: 0,
    messages: seed.bodies.map(([mine, body], index): SavedMessage => {
      const read = mine && index === lastMine && seed.read > 0;
      return {
        ...message(`seed-${index + 1}`, body, mine, seed.start + index * 25_000),
        receipt: mine ? (read ? 'Read' : 'Delivered') : '',
        readAt: read ? seed.start + seed.read : 0,
      };
    }),
  };
}

export function seedStore(): Store {
  return { version: 2, conversations: Object.fromEntries(contacts.map((contact): [string, Conversation] => [contact.id, seedConversation(contact.id)])) };
}

/** The threads, the one with the most recent message first. */
export function latestFirst(threads: Thread[]): Thread[] {
  return threads.sort((a, b): number => b.latestAt - a.latestAt);
}

/**
 * Part of a conversation, as its transcript shows it (LLP 1027.004), from what the store read around it: its `rows`,
 * the oldest first, and up to `loadMore` + 1 messages `before` and `after` them, the nearest first, one past `loadMore`
 * saying that more remain beyond what a step there loads. `earlier` and `later` name the first and last rows of the
 * window a step toward the start or the end, `earlierEnd` and `laterStart` its other edge, so that it holds no more
 * than `kept`; `later` is empty for a window that reaches the end, which then follows new messages.
 */
export function windowOf(thread: Thread, serial: number, before: SavedMessage[], rows: SavedMessage[], after: SavedMessage[]): Window {
  const earlier = before.slice(0, loadMore).reverse();
  const back = [...earlier, ...rows].slice(0, kept);
  const ahead = [...rows, ...after.slice(0, loadMore)].slice(-kept);
  // Each row stamped and ending its run as its neighbours say, those outside the rows included
  const neighbours = [...before.slice(0, 1), ...rows, ...after.slice(0, 1)];
  const from = before.length > 0 ? 1 : 0;
  return {
    contact: thread.id,
    thread,
    rows: present(neighbours, from, from + rows.length),
    serial,
    hasEarlier: before.length > 0,
    earlier: back.length > 0 ? cursor(back[0]!) : '',
    earlierEnd: back.length === 0 || (back.length === earlier.length + rows.length && after.length === 0) ? '' : cursor(back.at(-1)!),
    hasLater: after.length > 0,
    later: after.length <= loadMore ? '' : cursor(ahead.at(-1)!),
    laterStart: ahead.length > 0 ? cursor(ahead[0]!) : '',
    around: '',
  };
}

/** A message's place in its conversation, as a window names it: when it was sent, and its id. */
export function cursor(item: SavedMessage): string {
  return `${item.at}|${item.id}`;
}

/** The time and id a cursor names. */
export function parseCursor(named: string): { at: number; id: string } {
  const bar = named.indexOf('|');
  return { at: Number(named.slice(0, bar)), id: named.slice(bar + 1) };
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

/** What a search found: the conversations whose person's name holds it, then the messages whose text does. */
export interface Search {
  /** The text searched for, trimmed */
  query: string;
  threads: Thread[];
  found: Found[];
}

/** The most conversations, and the most messages, a search answers, the most recent: the list shows them all at once. */
export const searchLimit = 100;

/**
 * A message the store found holding `needle`, as the search shows it, or null where its text does not hold it
 * case-insensitively: the store matches each message's lowercased text, which a few letters fold apart from.
 */
export function foundMessage(contact: Contact, item: SavedMessage, needle: string): Found | null {
  const part = snippet(item.body, needle);
  return part === null ? null : {
    key: `${contact.id}/${item.id}`, thread: contact.id, name: contact.name, initials: contact.initials,
    message: item.id, at: item.at, mine: item.mine, ...part,
  };
}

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

/** A saved file in either version, as the current one: the first version held Alex's conversation alone. */
export function upgrade(saved: unknown): Store | null {
  if (isConversation(saved)) {
    return { version: 2, conversations: withSeeds({ alex: saved }) };
  }
  if (typeof saved !== 'object' || saved === null || (saved as Partial<Store>).version !== 2) {
    return null;
  }
  const conversations = (saved as Partial<Store>).conversations;
  if (typeof conversations !== 'object' || conversations === null || !Object.values(conversations).every(isConversation)) {
    return null;
  }
  return { version: 2, conversations: withSeeds(conversations as Record<string, Conversation>) };
}

/** `saved` with each contact's seeded conversation where it has none: only those are seeded. */
function withSeeds(saved: Record<string, Conversation>): Record<string, Conversation> {
  return Object.fromEntries(contacts.map((contact): [string, Conversation] => [contact.id, saved[contact.id] ?? seedConversation(contact.id)]));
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
  return messages.slice(from, to).map(({ id, body, mine, at, reply, quoted, receipt, readAt }, offset): Message => {
    const index = from + offset;
    return {
      id, body, mine, at, reply, receipt,
      quoted: quotes(index) ? quoted ?? '' : '',
      readAt: readAt ?? 0,
      stamped: stamped(index),
      endsRun: endsRun(index),
      last: index === messages.length - 1,
    };
  });
}

/** `rows` with `item` sent after them, as `present` would show the two: the row before it ends its run as it says. */
export function append(rows: Message[], item: SavedMessage): Message[] {
  const before = rows.at(-1);
  if (before === undefined) {
    return present([item]);
  }
  const [previous, next] = present([before, item]);
  return [...rows.slice(0, -1), { ...before, endsRun: previous!.endsRun, last: false }, next!];
}

/**
 * `saved` as earlier versions saved it, each reply naming the text it quotes, with the id of the thread that text
 * begins in its place: the thread of the nearest earlier message with that text, empty where none has it.
 */
export function linkReplies(saved: Conversation): Conversation {
  const messages: SavedMessage[] = [];
  const threadOf = (text: string): string => {
    const quoted = text === '' ? undefined : messages.findLast((earlier): boolean => earlier.body === text);
    return quoted === undefined ? '' : quoted.reply || quoted.id;
  };
  for (const item of saved.messages) {
    messages.push({ ...item, reply: threadOf(item.reply) });
  }
  return { ...saved, messages };
}

export function message(id: string, body: string, mine: boolean, at: number, reply = ''): SavedMessage {
  return { id, body, mine, at, reply, receipt: '', readAt: 0 };
}

/** `length` messages, 30 seconds apart, ending before the seeded ones: `action history` puts 240 before a conversation. */
export function earlierMessages(length = 240): SavedMessage[] {
  const samples = [
    'Did you get a chance to look at that place?',
    'I did! It looks lovely.',
    'Let’s make a plan for the weekend.',
    'Sounds good to me.\nSaturday or Sunday?',
    'Saturday works. I can head over after lunch.',
    'Perfect 👌',
  ];
  return Array.from({ length }, (_, index): SavedMessage => ({
    ...message(`history-${index}`, samples[index % samples.length]!, index % 4 >= 2, 1_792_615_230_000 - (length - 1 - index) * 30_000),
    receipt: index % 4 >= 2 ? 'Delivered' : '',
  }));
}

export function isConversation(value: unknown): value is Conversation {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<Conversation>;
  return candidate.version === 1 && Number.isSafeInteger(candidate.serial) && candidate.serial! >= 0
    && ['undefined', 'string'].includes(typeof candidate.draft) && ['undefined', 'string'].includes(typeof candidate.reply)
    && Array.isArray(candidate.messages) && candidate.messages.every((item): boolean =>
      typeof item?.id === 'string' && typeof item.body === 'string' && typeof item.mine === 'boolean'
      && typeof item.at === 'number' && Number.isFinite(item.at) && typeof item.reply === 'string'
      && typeof item.receipt === 'string' && (item.readAt === undefined || (typeof item.readAt === 'number' && Number.isFinite(item.readAt))))
    && new Set(candidate.messages.map((item): string => item.id)).size === candidate.messages.length;
}
