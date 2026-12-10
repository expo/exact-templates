import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { answer, overlay } from './app.ts';
import { earlierMessages, kept, loadMore, present, seedConversation, seedStore, snippet, viewing } from './model.ts';

describe('conversation storage', () => {
  const list = (memory, offset = 0, limit = 50) => answer('loadInbox', [offset, limit], {}, memory.api);
  const thread = async (memory, id) => (await list(memory)).find((item) => item.id === id);
  const transcript = (memory, id, start = '', end = '', around = '') => answer('loadTranscript', [id, start, end, around], {}, memory.api);

  test('a send preserves line breaks and replies, and IDs survive deletion', async () => {
    const memory = storage();
    const first = await answer('command', ['send', 'alex', 'First line\nSecond line', 'seed-1', 1000], {}, memory.api);
    expect(first).toEqual({ id: 'sent-1', error: '' });
    const saved = await transcript(memory, 'alex');
    expect(saved.rows.at(-1)).toMatchObject({ body: 'First line\nSecond line', reply: 'seed-1', quoted: 'Hey! Are you around this afternoon?', last: true });
    // A reply quotes its thread's first message as it is now: nothing once it is deleted
    await answer('command', ['delete', 'alex', 'seed-1', '', 1001], {}, memory.api);
    expect((await transcript(memory, 'alex')).rows.at(-1)).toMatchObject({ reply: 'seed-1', quoted: '' });
    await answer('command', ['delete', 'alex', first.id, '', 1001], {}, memory.api);
    const next = await answer('command', ['receive', 'alex', 'A new reply', '', 1002], {}, memory.api);
    expect(next.id).toBe('received-2');
  });

  test('the list reads only its conversations\' rows, and a transcript only its window', async () => {
    const memory = storage();
    const threads = await list(memory);
    expect(threads.map((item) => item.id)).toEqual(['alex', 'priya', 'jordan']);
    expect(threads[0]).toEqual({
      id: 'alex', name: 'Alex Morgan', short: 'Alex', initials: 'AM', phone: '+1-415-555-0101', email: 'alex.morgan@mail.example',
      draft: '', latestAt: 1_792_694_460_000 + 11 * 25_000, latestBody: 'See you there 🙂',
    });
    expect(memory.read.some((sql) => /\bmessages\b/.test(sql))).toBe(false);
    memory.read = [];
    const part = await transcript(memory, 'alex');
    expect(part.rows.at(-1).id).toBe('seed-12');
    expect(part.thread).toEqual(threads[0]);
    // Each read of messages is bounded, whatever the conversation's length
    expect(memory.read.filter((sql) => /\bFROM messages\b/.test(sql)).every((sql) => /\bLIMIT\b|\bid = \?/.test(sql))).toBe(true);
  });

  test('a conversation\'s latest messages answer at once once read, and from the store again after a change to it', async () => {
    const memory = storage();
    await transcript(memory, 'priya');
    expect(transcript(memory, 'priya')).not.toBeInstanceOf(Promise);
    // A window the reader scrolled to is read each time
    expect(transcript(memory, 'priya', '0|seed-1')).toBeInstanceOf(Promise);
    await answer('command', ['send', 'priya', 'Hi', '', 1_792_700_000_000], {}, memory.api);
    const read = transcript(memory, 'priya');
    expect(read).toBeInstanceOf(Promise);
    expect((await read).rows.at(-1).body).toBe('Hi');
  });

  test('a draft keeps its conversation\'s latest messages held, with the draft', async () => {
    const memory = storage();
    await transcript(memory, 'priya');
    await answer('command', ['draft', 'priya', 'Half written', '', 1000], {}, memory.api);
    const held = transcript(memory, 'priya');
    expect(held).not.toBeInstanceOf(Promise);
    expect(held.thread).toMatchObject({ draft: 'Half written' });
  });

  test('a thread answers its first message and its replies, the oldest first, with its conversation\'s number', async () => {
    const memory = storage();
    await answer('command', ['send', 'alex', 'On my way', 'seed-5', 1000], {}, memory.api);
    await answer('command', ['send', 'alex', 'Not this one', '', 1001], {}, memory.api);
    await answer('command', ['receive', 'alex', 'Saved us a table', 'seed-5', 1002], {}, memory.api);
    const { rows, serial } = await answer('loadReplies', ['alex', 'seed-5'], {}, memory.api);
    expect(serial).toBe(3);
    expect(rows.map((row) => [row.id, row.body, row.reply])).toEqual([
      ['seed-5', 'Perfect. The little place on the corner?', ''],
      ['sent-1', 'On my way', 'seed-5'],
      ['received-3', 'Saved us a table', 'seed-5'],
    ]);
    // Each reply sits under its first message or another reply, so none quotes it
    expect(rows.map((row) => [row.endsRun, row.quoted])).toEqual([[true, ''], [true, ''], [true, '']]);
    // Once its first message is deleted, its replies remain
    await answer('command', ['delete', 'alex', 'seed-5', '', 1003], {}, memory.api);
    expect((await answer('loadReplies', ['alex', 'seed-5'], {}, memory.api)).rows.map((row) => row.id)).toEqual(['sent-1', 'received-3']);
  });

  test('a store saved before threads links each reply to the thread of the text it quotes, and drops draft replies, once', async () => {
    const memory = storage();
    await list(memory);
    // As earlier versions saved them: a reply named the text it quoted
    memory.db.query("INSERT INTO messages (conversation, position, id, body, folded, mine, at, reply, receipt, read_at) VALUES ('alex', 13, 'sent-1', 'Corner it is', 'corner it is', 1, 1000, 'Perfect. The little place on the corner?', '', 0)").run();
    memory.db.query("INSERT INTO messages (conversation, position, id, body, folded, mine, at, reply, receipt, read_at) VALUES ('alex', 14, 'sent-2', 'And pastries', 'and pastries', 1, 1001, 'Corner it is', '', 0)").run();
    memory.db.query("INSERT INTO messages (conversation, position, id, body, folded, mine, at, reply, receipt, read_at) VALUES ('alex', 15, 'sent-3', 'Lost', 'lost', 1, 1002, 'Never said', '', 0)").run();
    memory.db.query("ALTER TABLE conversations ADD COLUMN reply TEXT NOT NULL DEFAULT ''").run();
    memory.db.query("UPDATE conversations SET draft = 'More', reply = 'And pastries' WHERE id = 'alex'").run();
    memory.db.query('PRAGMA user_version = 0').run();
    const relaunched = fresh(memory);
    const rows = (await transcript(relaunched, 'alex')).rows.slice(-3);
    expect(rows.map((row) => [row.id, row.reply])).toEqual([['sent-1', 'seed-5'], ['sent-2', 'seed-5'], ['sent-3', '']]);
    expect(await thread(relaunched, 'alex')).toEqual(expect.objectContaining({ draft: 'More' }));
    expect(Object.keys(await thread(relaunched, 'alex'))).not.toContain('reply');
    expect(memory.db.query('PRAGMA table_info(conversations)').all().map((column) => column.name)).not.toContain('reply');
    expect(memory.db.query('PRAGMA user_version').values()[0][0]).toBe(2n);
  });

  test('the list\'s first page reads its conversations\' latest messages ahead', async () => {
    const memory = storage();
    await list(memory);
    for (let turn = 0; turn < 100 && transcript(memory, 'jordan') instanceof Promise; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(['alex', 'priya', 'jordan'].map((id) => transcript(memory, id) instanceof Promise)).toEqual([false, false, false]);
  });

  test('the list answers a page at a time, the most recent first', async () => {
    const memory = storage();
    expect((await list(memory, 0, 2)).map((item) => item.id)).toEqual(['alex', 'priya']);
    expect((await list(memory, 2, 2)).map((item) => item.id)).toEqual(['jordan']);
  });

  test('thousands of conversations load a page at a time, each page by the index on the latest message', async () => {
    const memory = storage();
    await list(memory);
    const insert = memory.db.query("INSERT INTO conversations (id, name, short, initials, phone, email, serial, draft, latest_at, latest_body) VALUES (?, ?, ?, ?, '', '', 0, '', ?, ?)");
    memory.db.transaction(() => {
      for (let index = 0; index < 2000; index += 1) {
        insert.run(`person-${index}`, `Person ${index}`, `P${index}`, 'P', 1_700_000_000_000 + index, `Message ${index}`);
      }
    })();
    const pages = [];
    for (let offset = 0; offset < 2003; offset += 50) {
      pages.push(...(await list(memory, offset, 50)).map((item) => item.id));
    }
    expect(pages).toHaveLength(2003);
    expect(new Set(pages).size).toBe(2003);
    expect(pages.slice(0, 4)).toEqual(['alex', 'priya', 'jordan', 'person-1999']);
    const plan = memory.db.query('EXPLAIN QUERY PLAN SELECT id FROM conversations ORDER BY latest_at DESC, id LIMIT 50 OFFSET 0').all();
    expect(plan.map((step) => step.detail).join(' ')).toContain('conversations_by_latest');
  });

  test('a failed write leaves the previous conversation intact', async () => {
    const memory = storage();
    const before = await transcript(memory, 'alex');
    memory.failWrites = true;
    const reply = await answer('command', ['send', 'alex', 'Keep this draft', '', 1000], {}, memory.api);
    expect(reply.id).toBe('');
    expect(reply.error).toContain('Your draft is kept; try again.');
    memory.failWrites = false;
    expect(await transcript(memory, 'alex')).toEqual(before);
  });

  test('a fill cut short is made again from the start at the next open', async () => {
    const store = seedStore();
    store.conversations.alex.messages.unshift(...earlierMessages(2000));
    const memory = storage({ 'app:/data/conversation.json': JSON.stringify(store) });
    // The schema's transaction and the first of Alex's messages' land, then the device fails
    memory.transactionsLeft = 2;
    await expect(list(memory)).rejects.toThrow('The storage device is full');
    expect(memory.files.has('app:/data/conversation.json')).toBe(true);
    memory.transactionsLeft = Infinity;
    expect((await list(memory)).map((item) => item.id)).toEqual(['alex', 'priya', 'jordan']);
    expect(memory.db.query("SELECT count(*) AS n FROM messages WHERE conversation = 'alex'").get().n).toBe(2012n);
    expect((await transcript(memory, 'alex')).rows.at(-1).id).toBe('seed-12');
  });

  test('files of earlier versions are imported once, with their drafts, and then removed', async () => {
    const store = seedStore();
    // Earlier versions saved the text a reply quoted, which the import links to its thread
    store.conversations.priya.messages.push({ id: 'sent-1', body: 'Saved before', mine: true, at: 1_792_700_000_000, reply: 'Morning! Did the package arrive?', receipt: '' });
    store.conversations.priya.serial = 1;
    const memory = storage({
      'app:/data/conversation.json': JSON.stringify(store),
      'app:/data/drafts.json': JSON.stringify({ version: 1, drafts: { jordan: { draft: 'Half written', reply: 'Perfect, see you then!' } } }),
    });
    expect(await thread(memory, 'priya')).toMatchObject({ latestBody: 'Saved before' });
    expect((await transcript(memory, 'priya')).rows.at(-1)).toMatchObject({ reply: 'seed-1', quoted: 'Morning! Did the package arrive?' });
    expect(await thread(memory, 'jordan')).toMatchObject({ draft: 'Half written' });
    expect([...memory.files.keys()]).toEqual([]);
    expect(await answer('command', ['send', 'priya', 'Next', '', 1_792_700_010_000], {}, memory.api)).toEqual({ id: 'sent-2', error: '' });
  });

  test('unreadable saved data is preserved until an explicit reset', async () => {
    const memory = storage({ 'app:/data/conversation.json': '{invalid json' });
    await expect(list(memory)).rejects.toThrow();
    const refused = await answer('command', ['send', 'alex', 'Do not overwrite', '', 1000], {}, memory.api);
    expect(refused.error).not.toBe('');
    expect(memory.files.get('app:/data/conversation.json')).toBe('{invalid json');
    const reset = await answer('command', ['reset', 'alex', '', '', 1000], {}, memory.api);
    expect(reset.error).toBe('');
    expect(memory.files.has('app:/data/conversation.json')).toBe(false);
    expect((await transcript(memory, 'alex')).rows).toHaveLength(12);
  });

  test('prepending history is idempotent and preserves the newest messages', async () => {
    const memory = storage();
    await answer('command', ['send', 'alex', 'The newest message', '', 1000], {}, memory.api);
    await answer('command', ['history', 'alex', '', '', 1001], {}, memory.api);
    await answer('command', ['history', 'alex', '', '', 1002], {}, memory.api);
    const latest = await transcript(memory, 'alex');
    expect(latest.rows).toHaveLength(viewing);
    expect(latest.rows.at(-1).body).toBe('The newest message');
    expect(latest.hasEarlier).toBe(true);
    // The whole conversation: 240 earlier messages, 12 seeded and the one sent
    const whole = await transcript(memory, 'alex', '0|history-0', '');
    expect(whole.rows).toHaveLength(253);
    expect(whole.rows[0]).toMatchObject({ id: 'history-0', stamped: true });
    // The last of the earlier messages and the first seeded one, decorated as their neighbours say
    expect(whole.rows[239].endsRun).toBe(true);
    expect(whole.rows[240].stamped).toBe(true);
    const seam = await transcript(memory, 'alex', latest.earlier);
    expect(seam.rows[0].id).toBe(whole.rows[253 - viewing - loadMore].id);
  });

  test('a transcript opens at its latest messages and loads more at each edge, holding at most its window', async () => {
    // A conversation of more than two windows, so that loading at one edge lets go of the other
    const store = seedStore();
    const alex = store.conversations.alex;
    const older = earlierMessages(2 * kept);
    store.conversations.alex = { ...alex, messages: [...older, ...alex.messages] };
    const memory = storage({ 'app:/data/conversation.json': JSON.stringify(store) });
    const latest = await transcript(memory, 'alex');
    expect(latest.rows).toHaveLength(viewing);
    expect(latest.rows.at(-1).last).toBe(true);
    expect([latest.hasEarlier, latest.hasLater]).toEqual([true, false]);
    // Earlier and earlier: each step `loadMore` more, until the window lets go of its end
    let part = latest, start = '', end = '';
    const sizes = [];
    while (part.hasEarlier) {
      [start, end] = [part.earlier, part.earlierEnd];
      part = await transcript(memory, 'alex', start, end);
      sizes.push(part.rows.length);
      expect(part.rows.length).toBeLessThanOrEqual(kept);
    }
    expect(sizes).toEqual(sizes.map((_, index) => Math.min(viewing + (index + 1) * loadMore, kept)));
    expect(part.rows[0].id).toBe('history-0');
    expect(part.rows[0].stamped).toBe(true);
    expect(part.hasLater).toBe(true);
    // And later again, to the end, which the window then follows
    while (part.hasLater) {
      part = await transcript(memory, 'alex', part.laterStart, part.later);
      expect(part.rows.length).toBeLessThanOrEqual(kept);
    }
    expect(part.rows.at(-1).id).toBe('seed-12');
    expect(part.later).toBe('');
  });

  test('a window around a message found holds it in its middle, more before it near the end, and pages on from there', async () => {
    const store = seedStore();
    const alex = store.conversations.alex;
    store.conversations.alex = { ...alex, messages: [...earlierMessages(2 * kept), ...alex.messages] };
    const memory = storage({ 'app:/data/conversation.json': JSON.stringify(store) });
    const ids = (part) => part.rows.map((row) => row.id);
    const middle = await transcript(memory, 'alex', '', '', 'history-300');
    expect(ids(middle)).toHaveLength(viewing);
    expect(ids(middle).indexOf('history-300')).toBe(viewing / 2);
    expect([middle.hasEarlier, middle.hasLater, middle.around]).toEqual([true, true, 'history-300']);
    const earlier = await transcript(memory, 'alex', middle.earlier, middle.earlierEnd);
    expect(ids(earlier)[0]).toBe(`history-${300 - viewing / 2 - loadMore}`);
    expect(ids(earlier)).toContain('history-300');
    const later = await transcript(memory, 'alex', middle.laterStart, middle.later);
    expect(ids(later).at(-1)).toBe(`history-${300 + viewing / 2 - 1 + loadMore}`);
    expect(ids(later)).toContain('history-300');
    // The latest messages held for the list neither answer a window around a message nor take its place
    const latest = await transcript(memory, 'alex');
    expect(ids(await transcript(memory, 'alex', '', '', 'history-300'))).toEqual(ids(middle));
    expect(await transcript(memory, 'alex')).toBe(latest);
    // Near either end it takes more from the other side, and at the conversation's end it follows new messages
    const end = await transcript(memory, 'alex', '', '', 'seed-11');
    expect(ids(end)).toHaveLength(viewing);
    expect(ids(end).at(-1)).toBe('seed-12');
    expect(end.later).toBe('');
    const start = await transcript(memory, 'alex', '', '', 'history-1');
    expect(ids(start).slice(0, 2)).toEqual(['history-0', 'history-1']);
    expect(ids(start)).toHaveLength(viewing);
    // A message no longer there opens at the latest
    const gone = await transcript(memory, 'alex', '', '', 'deleted');
    expect(ids(gone).at(-1)).toBe('seed-12');
    expect([gone.hasLater, gone.around, latest.around]).toEqual([false, 'deleted', '']);
  });

  test('a window whose first message was deleted begins at the one sent before it', async () => {
    const memory = storage();
    await answer('command', ['history', 'alex', '', '', 1000], {}, memory.api);
    const latest = await transcript(memory, 'alex');
    const start = latest.earlier, id = start.slice(start.indexOf('|') + 1);
    const before = await transcript(memory, 'alex', start);
    expect(before.rows[0].id).toBe(id);
    await answer('command', ['delete', 'alex', id, '', 1001], {}, memory.api);
    const after = await transcript(memory, 'alex', start);
    expect(after.rows[0].id).not.toBe(id);
    expect(after.rows[0].at).toBeLessThanOrEqual(before.rows[0].at);
  });

  test('each person has a conversation, the most recent first, and its latest message follows a send and a delete', async () => {
    const memory = storage();
    await answer('command', ['send', 'jordan', 'On my way', '', 1_792_700_000_000], {}, memory.api);
    const after = await list(memory);
    expect(after.map((item) => item.id)).toEqual(['jordan', 'alex', 'priya']);
    expect(after[0]).toMatchObject({ latestBody: 'On my way', latestAt: 1_792_700_000_000 });
    await answer('command', ['delete', 'jordan', 'sent-1', '', 1_792_700_001_000], {}, memory.api);
    expect((await list(memory)).map((item) => item.id)).toEqual(['alex', 'priya', 'jordan']);
    expect(await thread(memory, 'jordan')).toMatchObject({ latestBody: 'Perfect, see you then!' });
  });

  test('the list carries a long latest message\'s first 280 characters', async () => {
    const memory = storage();
    const long = '🙂'.repeat(300);
    await answer('command', ['send', 'jordan', long, '', 1_792_700_000_000], {}, memory.api);
    expect((await thread(memory, 'jordan')).latestBody).toBe('🙂'.repeat(280));
    expect((await transcript(memory, 'jordan')).rows.at(-1).body).toBe(long);
  });

  test('a draft is saved with its conversation alone, and a reset leaves the others', async () => {
    const memory = storage();
    await answer('command', ['draft', 'priya', 'Half written', '', 1000], {}, memory.api);
    expect(await thread(fresh(memory), 'priya')).toMatchObject({ draft: 'Half written' });
    expect((await transcript(memory, 'priya')).thread).toMatchObject({ draft: 'Half written' });
    await answer('command', ['send', 'alex', 'Hello', '', 1001], {}, memory.api);
    expect(await thread(memory, 'priya')).toMatchObject({ draft: 'Half written' });
    expect(await thread(memory, 'alex')).toMatchObject({ draft: '' });
    await answer('command', ['reset', 'priya', '', '', 1002], {}, memory.api);
    expect(await thread(memory, 'priya')).toMatchObject({ draft: '' });
    expect((await transcript(memory, 'priya')).rows).toHaveLength(seedConversation('priya').messages.length);
    expect(await thread(memory, 'alex')).toMatchObject({ latestBody: 'Hello' });
  });

  test('writes that overlap are applied in turn', async () => {
    const memory = storage();
    await Promise.all([
      answer('command', ['draft', 'alex', 'Typing', '', 1000], {}, memory.api),
      answer('command', ['send', 'alex', 'Sent', '', 1001], {}, memory.api),
    ]);
    const alex = await transcript(memory, 'alex');
    expect(alex.thread.draft).toBe('Typing');
    expect(alex.rows.at(-1).body).toBe('Sent');
  });

  test('a file of the first version becomes the conversation with Alex', async () => {
    const first = seedConversation('alex');
    first.messages.push({ id: 'sent-1', body: 'Kept', mine: true, at: 1000, reply: '', stamp: '', receipt: '' });
    first.serial = 1;
    const memory = storage({ 'app:/data/conversation.json': JSON.stringify(first) });
    expect((await transcript(memory, 'alex')).rows.at(-1).body).toBe('Kept');
    expect(await thread(memory, 'priya')).toBeDefined();
  });

  test('a send shows in its conversation before it is saved, under the id it is saved with', async () => {
    const memory = storage();
    const write = { id: 1, mutation: 'changed', source: 'command', args: ['send', 'priya', 'On my way', '', 1_792_700_000_000], answered: false, keep() {} };
    const shown = overlay('loadInbox', [0, 50], await list(memory), [write]);
    expect(shown[0]).toMatchObject({ id: 'priya', latestBody: 'On my way', latestAt: 1_792_700_000_000 });
    // A later page of the list leaves it where the store has it
    expect(overlay('loadInbox', [50, 50], await list(memory), [write])).toBeUndefined();
    // In the transcript's latest messages and a window that reaches the end, and not in one that does not
    const latest = overlay('loadTranscript', ['priya', '', '', ''], await transcript(memory, 'priya'), [write]);
    expect(latest.rows.at(-1)).toMatchObject({ id: 'sent-1', body: 'On my way', mine: true, last: true });
    expect(latest.rows.at(-2).last).toBe(false);
    const part = await transcript(memory, 'priya', '0|seed-1');
    const windowed = overlay('loadTranscript', ['priya', '0|seed-1', '', ''], part, [write]);
    expect(windowed.rows.at(-1)).toMatchObject({ id: 'sent-1', last: true });
    // A window short of the end shows no row for it, but counts its number, as a send after it will
    const short = overlay('loadTranscript', ['priya', '0|seed-1', '', ''], { ...part, hasLater: true }, [write]);
    expect([short.rows, short.serial]).toEqual([part.rows, 1]);
    // A receive in flight takes a number and shows immediately so hiding typing and adding the reply stay atomic
    const receive = { ...write, args: ['receive', 'priya', 'Hi', '', 1_792_700_000_000] };
    const received = overlay('loadTranscript', ['priya', '', '', ''], await transcript(memory, 'priya'), [receive]);
    expect(received.serial).toBe(1);
    expect(received.rows.at(-1)).toMatchObject({ id: 'received-1', body: 'Hi', mine: false, last: true });
    expect(overlay('loadInbox', [0, 50], await list(memory), [receive])[0]).toMatchObject({ id: 'priya', latestBody: 'Hi' });
    expect(await answer('command', write.args, {}, memory.api)).toEqual({ id: 'sent-1', error: '' });
    // A later send counts on the saved number, as the save will
    const next = { ...write, id: 2, args: ['send', 'priya', 'Almost there', '', 1_792_700_060_000] };
    const later = overlay('loadTranscript', ['priya', '', '', ''], await transcript(memory, 'priya'), [next]);
    expect(later.rows.at(-1)).toMatchObject({ id: 'sent-2', body: 'Almost there' });
    expect(await answer('command', next.args, {}, memory.api)).toEqual({ id: 'sent-2', error: '' });
    // Once an answer asked after the reply has it, the answer shows alone
    expect(overlay('loadInbox', [0, 50], await list(memory), [{ ...write, answered: true }])).toBeUndefined();
  });

  test('a reply shows in its thread before it is saved, numbered after every send in flight in its conversation', async () => {
    const memory = storage();
    const outside = { id: 1, mutation: 'changed', source: 'command', args: ['send', 'priya', 'Not in the thread', '', 1_792_700_000_000], answered: false, keep() {} };
    const inside = { ...outside, id: 2, mutation: 'replied', args: ['send', 'priya', 'It fits!', 'seed-1', 1_792_700_001_000] };
    const shown = overlay('loadReplies', ['priya', 'seed-1'], await answer('loadReplies', ['priya', 'seed-1'], {}, memory.api), [outside, inside]);
    expect(shown.serial).toBe(2);
    expect(shown.rows.map((row) => [row.id, row.body, row.quoted, row.last])).toEqual([['seed-1', 'Morning! Did the package arrive?', '', false], ['sent-2', 'It fits!', '', true]]);
    // Another thread shows none, and the saves take the numbers the rows were shown under
    expect(overlay('loadReplies', ['priya', 'seed-2'], await answer('loadReplies', ['priya', 'seed-2'], {}, memory.api), [outside, inside])).toBeUndefined();
    expect(await answer('command', outside.args, {}, memory.api)).toEqual({ id: 'sent-1', error: '' });
    expect(await answer('command', inside.args, {}, memory.api)).toEqual({ id: 'sent-2', error: '' });
  });

  test('a conversation not in the list is refused without a write', async () => {
    const memory = storage();
    const reply = await answer('command', ['send', 'nobody', 'Hello', '', 1000], {}, memory.api);
    expect(reply.error).toContain('no longer in the list');
    expect((await transcript(memory, 'nobody')).rows).toEqual([]);
  });
});

describe('search', () => {
  test('a short message is whole, its match apart in its own case', () => {
    expect(snippet('Great, I’ll bring snacks.', 'SNACKS')).toEqual({ before: 'Great, I’ll bring ', match: 'snacks', after: '.' });
    expect(snippet('Great, I’ll bring snacks.', 'chips')).toBeNull();
  });

  test('a long message keeps the whole words within 100 characters of its match, an ellipsis where it was cut', () => {
    const words = Array.from({ length: 80 }, (_, index) => `word${index}`);
    words[40] = 'needle';
    const part = snippet(words.join(' '), 'needle');
    expect(part.match).toBe('needle');
    expect(part.before.startsWith('…')).toBe(true);
    expect(part.after.endsWith('…')).toBe(true);
    // Whole words only, each side about half the 200-character window
    expect(part.before.slice(1).split(' ').every((word) => word === '' || words.includes(word))).toBe(true);
    expect(part.after.slice(0, -1).split(' ').every((word) => word === '' || words.includes(word))).toBe(true);
    expect(Math.abs(part.before.length - 100)).toBeLessThan(10);
    expect(Math.abs(part.after.length - 100)).toBeLessThan(10);
  });

  test('a search finds conversations by name and messages in every conversation, the newest first, and an empty one finds none', async () => {
    const memory = storage();
    const results = await answer('searchMessages', ['YOU'], {}, memory.api);
    expect(results.threads).toEqual([]);
    expect(results.found.length).toBeGreaterThan(1);
    expect(results.found.every((result) => result.match.toLowerCase() === 'you')).toBe(true);
    expect(results.found.map((result) => result.at)).toEqual(results.found.map((result) => result.at).toSorted((a, b) => b - a));
    expect(new Set(results.found.map((result) => result.thread)).size).toBe(3);
    expect((await answer('searchMessages', ['pri'], {}, memory.api)).threads.map((item) => item.id)).toEqual(['priya']);
    await answer('command', ['send', 'jordan', 'ÉCLAIRS for later', '', 1_792_700_000_000], {}, memory.api);
    expect((await answer('searchMessages', ['éclairs'], {}, memory.api)).found.map((result) => result.match)).toEqual(['ÉCLAIRS']);
    expect(await answer('searchMessages', ['  '], {}, memory.api)).toEqual({ query: '', threads: [], found: [] });
  });
});

/**
 * The data module's storage: a SQLite database in memory as `storage.sqlite` opens it, integers as `bigint`, with the
 * text of each read (`read`), and files by path. `failWrites` fails every write, and `transactionsLeft` every
 * transaction after that many.
 */
function storage(files = {}) {
  const db = new Database(':memory:', { safeIntegers: true });
  const memory = { files: new Map(Object.entries(files)), failWrites: false, transactionsLeft: Infinity, read: [], db, api: undefined };
  const run = (sql, params = []) => {
    if (memory.failWrites) {
      throw new Error('The storage device is full');
    }
    const { changes, lastInsertRowid } = db.query(sql).run(...params);
    return { changes, lastInsertRowid: BigInt(lastInsertRowid) };
  };
  const handle = {
    async execute(sql, params) {
      return run(sql, params);
    },
    async query(sql, params = []) {
      memory.read.push(sql);
      const statement = db.query(sql);
      return { columns: statement.columnNames, rows: statement.values(...params) };
    },
    async transaction(commands) {
      if (memory.transactionsLeft-- <= 0) {
        throw new Error('The storage device is full');
      }
      return db.transaction(() => commands.map(({ sql, params }) => run(sql, params)))();
    },
    async close() {},
  };
  memory.api = {
    sqlite: {
      async open(path) {
        expect(path).toBe('app:/data/chat.db');
        return handle;
      },
    },
    fs: {
      async readFile(path) {
        if (!memory.files.has(path)) {
          throw Object.assign(new Error('No such file has been saved'), { code: 'ENOENT' });
        }
        return new TextEncoder().encode(memory.files.get(path)).buffer;
      },
      async rm(path) {
        if (!memory.files.delete(path)) {
          throw Object.assign(new Error('No such file has been saved'), { code: 'ENOENT' });
        }
      },
    },
  };
  return memory;
}

/** The same database as `memory`, opened again as a new launch opens it. */
function fresh(memory) {
  const again = storage();
  again.api.sqlite = memory.api.sqlite;
  return again;
}

describe('replies', () => {
  test('a reply quotes the message it answers only where the row above is not in its thread', () => {
    const at = (minutes, reply = '') => ({ id: `m${minutes}`, body: `m${minutes}`, mine: true, at: minutes * 60_000, reply, quoted: `quote of ${reply}`, receipt: '' });
    const rows = present([at(0), at(1, 'm0'), at(2, 'm0'), at(3), at(4, 'm3'), at(5, 'm0'), at(6, 'm0')], 1);
    expect(rows.map((row) => [row.id, row.quoted])).toEqual([['m1', ''], ['m2', ''], ['m3', ''], ['m4', ''], ['m5', 'quote of m0'], ['m6', '']]);
  });
});
