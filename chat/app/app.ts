import type { Answer, Database, Overlay, Result, SQLCommand, SQLValue, Sources, Storage } from './app.contract.d.ts';
import {
  append, contacts, cursor, earlierMessages, foundMessage, kept, latestFirst, linkReplies, loadMore, message, parseCursor,
  present, searchLimit, seedConversation, seedStore, upgrade, viewing, windowOf,
  type Conversation, type Message, type Replies, type SavedMessage, type Search, type Store, type Thread, type Window,
} from './model';

export const appId = 'com.example.chat';
export const grants = [
  'sqlite.open app:/data/chat.db',
  // The files earlier versions saved the conversations in, which the store imports once and then removes
  'fs.read app:/data/conversation.json', 'fs.write app:/data/conversation.json',
  'fs.read app:/data/drafts.json', 'fs.write app:/data/drafts.json',
].join('\n');
/**
 * The conversations, a row each, and their messages, a row each, as the platform's chat keeps them: a change writes
 * only what it changes, and the list, a transcript's window and a search read only their rows, so a launch reads no
 * conversation's history.
 */
const database = 'app:/data/chat.db';
const legacyFile = 'app:/data/conversation.json';
const legacyDrafts = 'app:/data/drafts.json';

const sources: Sources = {
  loadInbox: ([offset, limit], _store, storage): Promise<Result<'loadInbox'>> =>
    withDatabase(storage, (db): Promise<Thread[]> => threads(db, offset, limit)).then((page): Thread[] => {
      if (offset === 0) {
        readAhead(storage, page.slice(0, readAheadMost).map((item): string => item.id));
      }
      return page;
    }),
  // A conversation's latest messages answer at once where they were read before, so that a conversation opened or
  // peeked at from the list has its rows in its first frame; a window the reader scrolled to, or one around a message
  // a search found, is read each time
  loadTranscript: ([contact, start, end, message], _store, storage): Result<'loadTranscript'> | Promise<Result<'loadTranscript'>> =>
    (start === '' && end === '' && message === '' ? held(storage).get(contact) : undefined)
      ?? withDatabase(storage, (db): Promise<Window> => start !== '' || end !== ''
        ? transcript(db, contact, start, end)
        : message !== '' ? around(db, contact, message) : latest(db, storage, contact)),
  loadReplies: ([contact, root], _store, storage): Promise<Result<'loadReplies'>> =>
    withDatabase(storage, (db): Promise<Replies> => replies(db, contact, root)),
  searchMessages: async ([query], _store, storage): Promise<Result<'searchMessages'>> =>
    query.trim() === '' ? { query: '', threads: [], found: [] } : withDatabase(storage, (db): Promise<Search> => search(db, query.trim())),
  command: ([operation, contact, body, reply, at], _store, storage): Promise<Result<'command'>> =>
    withDatabase(storage, async (db): Promise<Result<'command'>> => {
      // Its latest messages are read again after any change to them; a draft changes only its row's draft, below
      const windows = held(storage);
      const heldBefore = windows.get(contact);
      windows.delete(contact);
      const found = await db.query('SELECT serial FROM conversations WHERE id = ?', [contact]);
      if (found.rows.length === 0) {
        return { id: '', error: 'This conversation is no longer in the list. Go back to the list and choose another.' };
      }
      const serial = Number(found.rows[0]![0]);
      switch (operation) {
        case 'send':
        case 'receive': {
          if (body.trim() === '') {
            return { id: '', error: 'Write a message before sending.' };
          }
          const id = `${operation === 'send' ? 'sent' : 'received'}-${serial + 1}`;
          await db.transaction([
            { sql: 'UPDATE conversations SET serial = ? WHERE id = ?', params: [serial + 1, contact] },
            ...inserts(contact, [message(id, body, operation === 'send', at, reply)], await edge(db, contact, 'max') + 1),
          ]);
          return { id, error: '' };
        }
        case 'history': {
          const loaded = await db.query("SELECT 1 FROM messages WHERE conversation = ? AND id LIKE 'history-%' LIMIT 1", [contact]);
          if (loaded.rows.length === 0) {
            const earlier = earlierMessages();
            await save(db, contact, earlier, await edge(db, contact, 'min') - earlier.length);
          }
          return { id: '', error: '' };
        }
        case 'draft': {
          await db.execute('UPDATE conversations SET draft = ? WHERE id = ?', [body, contact]);
          if (heldBefore !== undefined) {
            windows.set(contact, { ...heldBefore, thread: { ...heldBefore.thread, draft: body } });
          }
          return { id: '', error: '' };
        }
        case 'delete': {
          // The chosen messages' ids, one a line, a statement for each few hundred
          const chosen = body.split('\n');
          const deletes: SQLCommand[] = [];
          for (let from = 0; from < chosen.length; from += 500) {
            const some = chosen.slice(from, from + 500);
            deletes.push({ sql: `DELETE FROM messages WHERE conversation = ? AND id IN (${some.map((): string => '?').join(', ')})`, params: [contact, ...some] });
          }
          await db.transaction(deletes);
          return { id: '', error: '' };
        }
        case 'reset': {
          const seeded = seedConversation(contact);
          await db.transaction([
            { sql: 'DELETE FROM messages WHERE conversation = ?', params: [contact] },
            { sql: "UPDATE conversations SET serial = ?, draft = '' WHERE id = ?", params: [seeded.serial, contact] },
            ...inserts(contact, seeded.messages, 1),
          ]);
          return { id: '', error: '' };
        }
        default:
          return { id: '', error: 'This conversation action is unavailable. Choose another action.' };
      }
    }, operation === 'reset').catch((e: unknown): Result<'command'> => {
      const detail = e instanceof Error ? e.message : String(e);
      return { id: '', error: `The conversation could not be saved: ${detail}. Your draft is kept; try again.` };
    }),
};

export const answer: Answer = (source, args, store, storage, native): ReturnType<Answer> =>
  sources[source](args, store, storage, native);

/**
 * A sent or received message shows in its conversation as soon as its command is dispatched, before the store has it,
 * under the id the command saves it with, so the transcript makes room for it at once (letting a sent balloon fly to
 * its row, and letting a received message replace a typing indicator in one scroll adjustment): in a transcript's
 * window that reaches the conversation's end, in its thread's replies, and as its conversation's latest message at the
 * top of the list. A write that failed is in no answer, so it goes when the answer asked after its reply comes.
 */
export const overlay: Overlay = (source, args, answer, writes): ReturnType<Overlay> => {
  // The list's first page shows a send's conversation first; a later page leaves it where the store has it till then
  if (source !== 'loadTranscript' && source !== 'loadReplies' && (source !== 'loadInbox' || args[0] !== 0)) {
    return undefined;
  }
  const part = source === 'loadTranscript' ? answer as Window : undefined;
  const thread = source === 'loadReplies' ? answer as Replies : undefined;
  // The conversation asked about, whose sends in flight take the numbers after its newest saved message
  const asked = part ?? (thread === undefined ? undefined : { ...thread, contact: String(args[0]) });
  const pending = new Map<string, { serial: number; sent: SavedMessage[] }>();
  for (const write of writes) {
    if (write.answered || write.source !== 'command') {
      continue;
    }
    const [operation, contact, body, reply, at] = write.args;
    if ((operation !== 'send' && operation !== 'receive') || body.trim() === '') {
      continue;
    }
    // Both sends and receives take the next number and render immediately in the commit that dispatches them,
    // so hiding a typing indicator and showing a received message land in one atomic scroll adjustment.
    const shown = pending.get(contact) ?? { serial: asked?.contact === contact ? asked.serial : 0, sent: [] };
    shown.serial += 1;
    const mine = operation === 'send';
    const quoted = reply === '' ? '' : asked?.rows.find((row): boolean => row.id === reply)?.body ?? '';
    shown.sent.push({ ...message(`${mine ? 'sent' : 'received'}-${shown.serial}`, body, mine, at, reply), quoted });
    pending.set(contact, shown);
  }
  if (part !== undefined) {
    // The number a send in flight was given counts for the next, and its row shows where the window reaches the end
    const shown = pending.get(part.contact);
    if (shown === undefined) {
      return undefined;
    }
    return { ...part, serial: shown.serial, rows: part.hasLater ? part.rows : shown.sent.reduce(append, part.rows) } as never;
  }
  if (thread !== undefined) {
    // A thread shows the sends in flight that reply in it
    const shown = pending.get(String(args[0]));
    const sent = shown?.sent.filter((item): boolean => item.reply === args[1]) ?? [];
    if (shown === undefined || sent.length === 0) {
      return undefined;
    }
    return { serial: shown.serial, rows: sent.reduce(append, thread.rows) } as never;
  }
  const threads = answer as Thread[];
  if (!threads.some((thread): boolean => (pending.get(thread.id)?.sent.length ?? 0) > 0)) {
    return undefined;
  }
  return latestFirst(threads.map((thread): Thread => {
    const latest = pending.get(thread.id)?.sent.at(-1);
    return latest === undefined ? thread : { ...thread, latestAt: latest.at, latestBody: latest.body };
  })) as never;
};

/**
 * Each conversation's latest messages as last read, by the storage that holds them: the list's first page's
 * conversations, read ahead, and those opened or peeked at, the most recently read kept.
 */
const latestRead = new WeakMap<Storage, Map<string, Window>>();
const heldMost = 100;

function held(storage: Storage): Map<string, Window> {
  let windows = latestRead.get(storage);
  if (windows === undefined) {
    windows = new Map();
    latestRead.set(storage, windows);
  }
  return windows;
}

/** `contact`'s latest messages, read and held. */
async function latest(db: Database, storage: Storage, contact: string): Promise<Window> {
  const part = await transcript(db, contact, '', '');
  const windows = held(storage);
  windows.delete(contact);
  windows.set(contact, part);
  for (const oldest of windows.keys()) {
    if (windows.size <= heldMost) {
      break;
    }
    windows.delete(oldest);
  }
  return part;
}

/** How many of the list's first conversations are read ahead: those a press can reach before the list scrolls */
const readAheadMost = 15;
/** The conversations whose latest messages are being read ahead, by storage */
const ahead = new WeakMap<Storage, string[]>();

/**
 * Reads the latest messages of `ids` ahead, one conversation at a time, each queued behind the store's other work,
 * so that a source asked meanwhile waits for one conversation's read at most. A later list replaces what is left.
 */
function readAhead(storage: Storage, ids: string[]): void {
  const reading = ahead.has(storage);
  ahead.set(storage, ids.filter((id): boolean => !held(storage).has(id)));
  if (!reading) {
    void (async (): Promise<void> => {
      for (let id = ahead.get(storage)!.shift(); id !== undefined; id = ahead.get(storage)!.shift()) {
        if (!held(storage).has(id)) {
          await withDatabase(storage, (db): Promise<Window> => latest(db, storage, id)).catch((): void => {});
        }
      }
      ahead.delete(storage);
    })();
  }
}

/** The store's work, one open at a time: an open database locks its file, so two at once would refuse each other as busy. */
let queue: Promise<unknown> = Promise.resolve();
/** The storages whose tables this process has made and filled, which later opens skip */
const prepared = new WeakSet<Storage>();

function withDatabase<T>(storage: Storage, work: (db: Database) => Promise<T>, resetting = false): Promise<T> {
  const run = queue.then(async (): Promise<T> => {
    const db = await storage.sqlite.open(database);
    try {
      if (!prepared.has(storage)) {
        await prepare(db, storage, resetting);
        prepared.add(storage);
      }
      return await work(db);
    } finally {
      await db.close();
    }
  });
  queue = run.catch((): void => {});
  return run;
}

const schema = [
  `CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, name TEXT NOT NULL, short TEXT NOT NULL,
    initials TEXT NOT NULL, phone TEXT NOT NULL, email TEXT NOT NULL, serial INTEGER NOT NULL, draft TEXT NOT NULL,
    latest_at REAL NOT NULL DEFAULT 0, latest_body TEXT NOT NULL DEFAULT '')`,
  'CREATE INDEX IF NOT EXISTS conversations_by_latest ON conversations (latest_at DESC, id)',
  // `folded` is the text lowercased, which a search matches; `reply` the id of the message whose thread it replies in,
  // the thread's first message, empty for none
  `CREATE TABLE IF NOT EXISTS messages (conversation TEXT NOT NULL, position INTEGER NOT NULL, id TEXT NOT NULL,
    body TEXT NOT NULL, folded TEXT NOT NULL, mine INTEGER NOT NULL, at REAL NOT NULL, reply TEXT NOT NULL,
    receipt TEXT NOT NULL, read_at REAL NOT NULL, PRIMARY KEY (conversation, position)) WITHOUT ROWID`,
  'CREATE UNIQUE INDEX IF NOT EXISTS messages_by_id ON messages (conversation, id)',
  'CREATE INDEX IF NOT EXISTS messages_by_time ON messages (at DESC)',
  "CREATE INDEX IF NOT EXISTS messages_by_thread ON messages (conversation, reply, position) WHERE reply != ''",
  // Each conversation's latest message is copied to its row, its first 280 characters (more than the row's two lines
  // show), so that the list reads one row a conversation and its answer stays small enough to keep
  `CREATE TRIGGER IF NOT EXISTS latest_on_insert AFTER INSERT ON messages
    WHEN NOT EXISTS (SELECT 1 FROM messages WHERE conversation = NEW.conversation AND position > NEW.position)
    BEGIN UPDATE conversations SET latest_at = NEW.at, latest_body = substr(NEW.body, 1, 280) WHERE id = NEW.conversation; END`,
  `CREATE TRIGGER IF NOT EXISTS latest_on_delete AFTER DELETE ON messages
    WHEN NOT EXISTS (SELECT 1 FROM messages WHERE conversation = OLD.conversation AND position > OLD.position)
    BEGIN UPDATE conversations SET
      latest_at = coalesce((SELECT at FROM messages WHERE conversation = OLD.conversation ORDER BY position DESC LIMIT 1), 0),
      latest_body = coalesce((SELECT substr(body, 1, 280) FROM messages WHERE conversation = OLD.conversation ORDER BY position DESC LIMIT 1), '')
    WHERE id = OLD.conversation; END`,
];

/**
 * Makes the tables, and fills them the first time: from the files earlier versions saved, which are then removed,
 * else with the seeded conversations. Files that cannot be read are kept, and every answer fails, until a reset
 * (`resetting`) starts from the seeds. The messages go first, a few hundred at a time, and the conversations' rows,
 * which say the store is filled, last: a fill cut short is made again from the start at the next open.
 */
async function prepare(db: Database, storage: Storage, resetting: boolean): Promise<void> {
  await db.transaction(schema.map((sql): SQLCommand => ({ sql })));
  const filled = await db.query('SELECT 1 FROM conversations LIMIT 1');
  if (filled.rows.length > 0) {
    await upgradeStore(db);
    return;
  }
  const legacy = await readLegacy(storage).catch((e: unknown): null => {
    if (resetting) {
      return null;
    }
    throw e;
  });
  const saved = legacy ?? seedStore();
  await db.execute('DELETE FROM messages');
  for (const contact of contacts) {
    await save(db, contact.id, saved.conversations[contact.id]!.messages, 1);
  }
  await db.execute(`PRAGMA user_version = ${storeVersion}`);
  await db.transaction(contacts.map((contact): SQLCommand => {
    const { serial, draft, messages: items } = saved.conversations[contact.id]!;
    const latest = items.at(-1);
    return {
      sql: 'INSERT INTO conversations (id, name, short, initials, phone, email, serial, draft, latest_at, latest_body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, substr(?, 1, 280))',
      params: [contact.id, contact.name, contact.short, contact.initials, contact.phone, contact.email, serial, draft ?? '', latest?.at ?? 0, latest?.body ?? ''],
    };
  }));
  for (const path of [legacyFile, legacyDrafts]) {
    await storage.fs.rm(path).catch((e: unknown): void => {
      if ((e as { code?: string }).code !== 'ENOENT') {
        throw e;
      }
    });
  }
}

/**
 * The store's version: from 1, a message's `reply` holds its thread's id, where before it held the text the reply
 * quoted; from 2, a conversation keeps no draft reply, since replies are written in their thread.
 */
const storeVersion = 2;

/**
 * Brings a store an earlier version saved to `storeVersion`, once: each reply's quoted text becomes the id of its
 * thread, the thread of the nearest earlier message with that text, nothing where none has it (`linkReplies` for
 * older files), and the conversations' draft replies go.
 */
async function upgradeStore(db: Database): Promise<void> {
  const { rows } = await db.query('PRAGMA user_version');
  const version = Number(rows[0]?.[0] ?? 0);
  if (version >= storeVersion) {
    return;
  }
  const updates: SQLCommand[] = [];
  if (version < 1) {
    // Earlier replies are few: only a person's sends saved one
    const threads = new Map<string, string>();
    const saved = await db.query("SELECT conversation, position, reply FROM messages WHERE reply != '' ORDER BY conversation, position");
    for (const [conversation, position, text] of saved.rows) {
      const found = await db.query(
        'SELECT id, position FROM messages WHERE conversation = ? AND body = ? AND position < ? ORDER BY position DESC LIMIT 1',
        [conversation!, text!, position!]);
      const [id, at] = found.rows[0] ?? [];
      const thread = id === undefined ? '' : threads.get(`${String(conversation)} ${String(at)}`) || String(id);
      threads.set(`${String(conversation)} ${String(position)}`, thread);
      updates.push({ sql: 'UPDATE messages SET reply = ? WHERE conversation = ? AND position = ?', params: [thread, conversation!, position!] });
    }
  }
  await db.transaction([
    ...updates,
    { sql: 'ALTER TABLE conversations DROP COLUMN reply' },
    { sql: `PRAGMA user_version = ${storeVersion}` },
  ]);
}

/**
 * Saves `items` in `contact`'s conversation at positions from `first`, a transaction for each 900: the data module's
 * heap holds a few hundred messages' statements, where a long conversation's all at once overflow it.
 */
async function save(db: Database, contact: string, items: SavedMessage[], first: number): Promise<void> {
  for (let from = 0; from < items.length; from += 900) {
    await db.transaction(inserts(contact, items.slice(from, from + 900), first + from));
  }
}

/** The statements that save `items` in `contact`'s conversation at positions from `first`, a statement for each 90. */
function inserts(contact: string, items: SavedMessage[], first: number): SQLCommand[] {
  const commands: SQLCommand[] = [];
  for (let from = 0; from < items.length; from += 90) {
    const some = items.slice(from, from + 90);
    commands.push({
      sql: `INSERT INTO messages (conversation, position, id, body, folded, mine, at, reply, receipt, read_at) VALUES ${some.map((): string => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
      params: some.flatMap((item, index): SQLValue[] =>
        [contact, first + from + index, item.id, item.body, item.body.toLowerCase(), item.mine ? 1 : 0, item.at, item.reply, item.receipt, item.readAt ?? 0]),
    });
  }
  return commands;
}

/** The conversation's first or last position, 0 with no messages. */
async function edge(db: Database, contact: string, which: 'min' | 'max'): Promise<number> {
  const { rows } = await db.query(`SELECT ${which}(position) FROM messages WHERE conversation = ?`, [contact]);
  return Number(rows[0]?.[0] ?? 0);
}

const threadColumns = 'id, name, short, initials, phone, email, draft, latest_at, latest_body';

/** `limit` conversations from the `offset`th, the one with the most recent message first. */
async function threads(db: Database, offset: number, limit: number): Promise<Thread[]> {
  const { rows } = await db.query(`SELECT ${threadColumns} FROM conversations ORDER BY latest_at DESC, id LIMIT ? OFFSET ?`, [limit, offset]);
  return rows.map(thread);
}

function thread([id, name, short, initials, phone, email, draft, latestAt, latestBody]: SQLValue[]): Thread {
  return {
    id: String(id), name: String(name), short: String(short), initials: String(initials), phone: String(phone),
    email: String(email), draft: String(draft), latestAt: Number(latestAt), latestBody: String(latestBody),
  };
}

type Placed = SavedMessage & { position: number };

// A reply names its thread, whose first message's text it quotes
const messageColumns = `position, id, body, mine, at, reply,
  coalesce((SELECT o.body FROM messages o WHERE o.conversation = messages.conversation AND o.id = messages.reply), ''), receipt, read_at`;

/**
 * The window of `contact`'s conversation from cursor `start` to cursor `end`: the latest `viewing` messages where
 * both are empty, from `start` to the end where only `end` is, and never more than `kept`, the edge named last kept.
 * It reads only its rows and `loadMore` and one on each side, so its cost grows with neither the conversation's length
 * nor how far back the window is.
 */
async function transcript(db: Database, contact: string, start: string, end: string): Promise<Window> {
  const found = await db.query(`SELECT ${threadColumns}, serial FROM conversations WHERE id = ?`, [contact]);
  if (found.rows.length === 0) {
    return windowOf(thread([contact, '', '', '', '', '', '', 0, '']), 0, [], [], []);
  }
  const last = end === '' ? null : await place(db, contact, end);
  const first = start === '' ? null : await place(db, contact, start);
  const upTo = last === null ? '' : ' AND position <= ?';
  const rows = first === null
    ? (await messages(db, contact, upTo, last === null ? [] : [last], 'DESC', viewing)).reverse()
    : last === null
      ? (await messages(db, contact, ' AND position >= ?', [first], 'DESC', kept)).reverse()
      : await messages(db, contact, ' AND position BETWEEN ? AND ?', [first, last], 'ASC', kept);
  const lo = rows[0]?.position ?? first ?? (last === null ? Number.MAX_SAFE_INTEGER : last + 1);
  const hi = rows.at(-1)?.position ?? lo - 1;
  const before = await messages(db, contact, ' AND position < ?', [lo], 'DESC', loadMore + 1);
  const after = await messages(db, contact, ' AND position > ?', [hi], 'ASC', loadMore + 1);
  return windowOf(thread(found.rows[0]!), Number(found.rows[0]![9]), before, rows, after);
}

/**
 * `viewing` messages of `contact`'s conversation around the message `id`, which a search found: half of them before it
 * and the rest from it on, more before it where the conversation ends sooner, so that it shows in the middle of what
 * loads, away from an edge where a page lands. Its latest messages where `id` is no longer there. Either names `id` as
 * `around`, so the app knows the answer to its request from another window of the conversation.
 */
async function around(db: Database, contact: string, id: string): Promise<Window> {
  const found = await db.query('SELECT position FROM messages WHERE conversation = ? AND id = ?', [contact, id]);
  if (found.rows.length === 0) {
    return { ...await transcript(db, contact, '', ''), around: id };
  }
  const position = Number(found.rows[0]![0]);
  const before = await messages(db, contact, ' AND position < ?', [position], 'DESC', viewing);
  const from = await messages(db, contact, ' AND position >= ?', [position], 'ASC', viewing);
  const rows = [...before.slice(0, Math.max(viewing / 2, viewing - from.length)).reverse(), ...from].slice(0, viewing);
  return { ...await transcript(db, contact, cursor(rows[0]!), cursor(rows.at(-1)!)), around: id };
}

async function messages(db: Database, contact: string, where: string, params: SQLValue[], order: 'ASC' | 'DESC', limit: number): Promise<Placed[]> {
  const { rows } = await db.query(`SELECT ${messageColumns} FROM messages WHERE conversation = ?${where} ORDER BY position ${order} LIMIT ?`, [contact, ...params, limit]);
  return rows.map(placed);
}

function placed([position, id, body, mine, at, reply, quoted, receipt, readAt]: SQLValue[]): Placed {
  return {
    position: Number(position), id: String(id), body: String(body), mine: Number(mine) === 1, at: Number(at),
    reply: String(reply), quoted: String(quoted), receipt: String(receipt), readAt: Number(readAt),
  };
}

/**
 * The thread `root` begins in `contact`'s conversation, as its replies' transcript shows it: its first message, where
 * it is kept, then its latest `kept` replies, the oldest first.
 */
async function replies(db: Database, contact: string, root: string): Promise<Replies> {
  const found = await db.query('SELECT serial FROM conversations WHERE id = ?', [contact]);
  const first = await messages(db, contact, ' AND id = ?', [root], 'ASC', 1);
  const later = await messages(db, contact, " AND reply = ? AND reply != ''", [root], 'DESC', kept);
  return { rows: present([...first, ...later.reverse()]), serial: Number(found.rows[0]?.[0] ?? 0) };
}

/**
 * The position of the message a cursor names; for one deleted since, of the last message sent no later than it was,
 * the first where none was (LLP 1027.004 D2).
 */
async function place(db: Database, contact: string, named: string): Promise<number> {
  const { at, id } = parseCursor(named);
  const byId = await db.query('SELECT position FROM messages WHERE conversation = ? AND id = ?', [contact, id]);
  const byTime = byId.rows.length > 0 || !Number.isFinite(at)
    ? byId
    : await db.query('SELECT position FROM messages WHERE conversation = ? AND at <= ? ORDER BY position DESC LIMIT 1', [contact, at]);
  return byTime.rows.length > 0 ? Number(byTime.rows[0]![0]) : edge(db, contact, 'min');
}

/**
 * The conversations whose person's name holds `query`, and the messages whose text does, case-insensitively, the most
 * recent first, at most `searchLimit` of each.
 */
async function search(db: Database, query: string): Promise<Search> {
  const needle = query.toLowerCase();
  const people = (await db.query(`SELECT ${threadColumns} FROM conversations ORDER BY latest_at DESC, id`)).rows.map(thread);
  const byId = new Map(people.map((person): [string, Thread] => [person.id, person]));
  const { rows } = await db.query(
    'SELECT conversation, id, body, mine, at FROM messages WHERE instr(folded, ?) > 0 ORDER BY at DESC LIMIT ?', [needle, searchLimit]);
  return {
    query,
    threads: people.filter((person): boolean => person.name.toLowerCase().includes(needle)).slice(0, searchLimit),
    found: rows.flatMap(([conversation, id, body, mine, at]) => {
      const person = byId.get(String(conversation));
      const item = person && foundMessage(person, message(String(id), String(body), Number(mine) === 1, Number(at)), query);
      return item ? [item] : [];
    }),
  };
}

/** The conversations and drafts earlier versions saved, null where they saved none, their replies linked (`linkReplies`). */
async function readLegacy(storage: Storage): Promise<Store | null> {
  const store = await readLegacyFiles(storage);
  return store === null ? null : {
    ...store,
    conversations: Object.fromEntries(Object.entries(store.conversations).map(([id, item]): [string, Conversation] => [id, linkReplies(item)])),
  };
}

async function readLegacyFiles(storage: Storage): Promise<Store | null> {
  const [bytes, saved] = await Promise.all([readSaved(storage, legacyFile), readSaved(storage, legacyDrafts)]);
  if (bytes === null && saved === null) {
    return null;
  }
  const store = bytes === null ? seedStore() : upgrade(JSON.parse(new TextDecoder().decode(bytes)));
  if (store === null) {
    throw new Error('The saved conversations have an unsupported format');
  }
  const drafts = saved === null ? null : JSON.parse(new TextDecoder().decode(saved)) as { version?: number; drafts?: Record<string, { draft?: string }> };
  if (drafts?.version !== 1 || typeof drafts.drafts !== 'object' || drafts.drafts === null) {
    return store;
  }
  const byConversation = drafts.drafts;
  return {
    ...store,
    conversations: Object.fromEntries(Object.entries(store.conversations).map(([id, item]): [string, Conversation] => {
      const draft = byConversation[id];
      return [id, draft === undefined ? item : { ...item, draft: String(draft.draft ?? '') }];
    })),
  };
}

/** A file's bytes, null where it has not been saved. */
async function readSaved(storage: Storage, path: string): Promise<ArrayBuffer | null> {
  try {
    return await storage.fs.readFile(path);
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') {
      return null;
    }
    throw e;
  }
}
