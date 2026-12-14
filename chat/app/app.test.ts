// The data module (`app.ts`) against a `snapback6 dev` of the pinned Snapback 6, seeded by `backend/seed.mjs` and put
// back to the seed before each test. Each test launches the module afresh, with an empty SQLite database and secret
// store, and its origin routed to that server. An `exactStream` request is followed as Exact follows one: each event
// the server sends reaches the request's mapper in order. A test waits for what the server has by asking the change
// poll, whose first answer syncs at once and whose later ones answer when the server moves.

import { Database as Sqlite } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import process from 'node:process';
import { startDev, type DevServerHandle } from '@expo/snapback6/test';
import { COMPILED_MANIFEST, createServiceApi, createTypedApi } from './backend/generated.ts';
import { startMockOpenAI } from './backend/mock-openai/server.mjs';
import { seed } from './backend/seed.mjs';
import { startAgent } from './backend/workers/agent.mjs';
import type { Thread, Window } from './model';

const backend = new URL('./backend/', import.meta.url).pathname;
const appOrigin = 'http://127.0.0.1:4400';
const realFetch = globalThis.fetch;
const streams = new Set<AbortController>();
let dev: DevServerHandle;
// Off: the app's requests fail as they do when its server cannot be reached
let reachable = true;
let requests = 0;
let launches = 0;

type App = typeof import('./app.ts');
type Launched = { app: App; ask: (source: string, args: unknown[]) => Promise<any> };

beforeAll(async () => {
  dev = await startDev({ schema: 'schema.ts', cwd: backend, bin: `${backend}.snapback6/checkout/target/release/snapback6`, manifest: COMPILED_MANIFEST, timeoutMs: 20_000 });
  await seed({ service: dev.serviceApi(createServiceApi), person: id => dev.api(id, createTypedApi) });
  await dev.snapshot('seeded');
  globalThis.fetch = routed as typeof fetch;
}, 20_000);

beforeEach(async () => {
  reachable = true;
  requests = 0;
  await dev.restoreSnapshot('seeded');
});

afterEach(() => {
  for (const stream of streams) {
    stream.abort();
  }
  streams.clear();
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await dev?.stop();
});

describe('the list', () => {
  test('each person\'s conversations, the most recent first, with who they are with, their latest message and drafts', async () => {
    const { ask } = await launch();
    const sam = await ask('loadInbox', ['sam', 0, 50, 0]);
    expect(sam.map((t: any) => [t.id, t.name, t.isAgent, t.seen])).toEqual([
      ['alex', 'Alex Morgan', false, true], ['weekend', 'Weekend Plans', false, true], ['priya', 'Priya Shah', false, true],
      ['jordan', 'Jordan Lee', false, true], ['nova', 'Nova', true, true],
    ]);
    expect([sam[0].latestBody, sam[0].phone, sam[0].email]).toEqual(['See you there 🙂', '+1-415-555-0101', 'alex.morgan@mail.example']);
    expect(await ask('command', ['sam', 'draft', 'priya', 'Half written', '', '', 1, ''])).toEqual({ id: '', error: '' });
    expect((await ask('loadInbox', ['sam', 2, 1, 0])).map((t: any) => [t.id, t.draft])).toEqual([['priya', 'Half written']]);
    // Alex has their own side: Sam's conversation, read through Sam's last message, and no draft of Sam's
    const alex = await ask('loadInbox', ['alex', 0, 50, 0]);
    expect(alex.map((t: any) => [t.id, t.draft])).toEqual([['sam', ''], ['weekend', ''], ['jordan', ''], ['priya', '']]);
    expect((await ask('loadPeople', ['sam', 0])).map((p: any) => p.id).sort()).toEqual(['alex', 'jordan', 'nova', 'priya', 'sam']);
    expect(sam.find((thread: Thread): boolean => thread.isAgent)).toMatchObject({
      id: 'nova', name: 'Nova', bio: expect.stringContaining('search messages'),
    });
  });

  test('a relaunch reads both panes without a request, then the poll brings in a newer message', async (): Promise<void> => {
    const first = await launch();
    await first.ask('loadInbox', ['sam', 0, 50, 0]);
    const server = dev.serviceApi(createServiceApi);
    expect((await server.ops.importMessage('sam-alex', {
      key: 'away', sender: 'alex', body: 'I found a table', formatting: null, mentions: null, at: Date.now(),
    })).accepted).toBe(true);

    const again = await launch(first);
    const panes = async (position: number): Promise<string[]> => {
      const [inbox, recent]: [Thread[], Window] = await Promise.all([
        again.ask('loadInbox', ['sam', 0, 50, position]),
        again.ask('loadTranscript', ['sam', 'alex', '', '', '', position]),
      ]);
      return [inbox[0].latestBody, recent.rows.at(-1)!.body];
    };
    const before = requests;
    expect(await panes(0)).toEqual(['See you there 🙂', 'See you there 🙂']);
    expect(requests).toBe(before);
    const update = await again.ask('changes', ['sam', 0]);
    expect(update.ok).toBe(true);
    expect(await panes(update.durable)).toEqual(['I found a table', 'I found a table']);
  });

  test('a launch with no server answers from the device\'s store, and says the server cannot be reached', async () => {
    const first = await launch();
    await first.ask('loadInbox', ['sam', 0, 50, 0]);
    reachable = false;
    const again = await launch(first);
    expect((await again.ask('loadInbox', ['sam', 0, 50, 0])).map((t: any) => t.id)).toEqual(['alex', 'weekend', 'priya', 'jordan', 'nova']);
    expect((await again.ask('loadTranscript', ['sam', 'jordan', '', '', '', 0])).rows.at(-1).body).toBe('Perfect, see you then!');
    const feed = await again.ask('changes', ['sam', 0]);
    expect([feed.ok, feed.backoffMs, feed.error.includes('could not be reached')]).toEqual([false, 1000, true]);
  });
});

describe('a transcript', () => {
  test('opens at its latest messages, loads more at each edge, and answers synchronously from the open store', async () => {
    const { app, ask } = await launch();
    const latest = await ask('loadTranscript', ['sam', 'jordan', '', '', '', 0]);
    expect([latest.rows.length, latest.rows[0].id, latest.rows.at(-1).id, latest.hasEarlier, latest.hasLater]).toEqual([50, 'history-194', 'seed-4', true, false]);
    const filled = await ask('loadTranscript', ['sam', 'jordan', '0', '', '', 0]);
    expect([filled.rows.length, filled.rows[0].id, filled.rows.at(-1).id, filled.hasEarlier, filled.hasLater]).toEqual([244, 'history-0', 'seed-4', false, false]);
    const earlier = await ask('loadTranscript', ['sam', 'jordan', latest.earlier, latest.earlierEnd, '', 0]);
    expect([earlier.rows[0].id, earlier.rows.at(-1).id, earlier.hasLater]).toEqual(['history-144', 'seed-4', false]);
    expect(app.answer('loadTranscript', ['sam', 'priya', '', '', '', 0], {} as never, {} as never)).not.toBeInstanceOf(Promise);
  });

  test('the full window keeps quotes from outside it and pages back to the same end', async () => {
    const service = dev.serviceApi(createServiceApi);
    // Extend the 244 seeded messages just past the window's 300, then reply to the first one
    const now = Date.now();
    for (let i = 0; i < 58; i++) {
      const added = await service.ops.importMessage('sam-jordan', {
        key: `more-${i}`, sender: 'jordan', body: `Message ${i}`, formatting: null, mentions: null, at: now - 58 + i,
      });
      expect(added.accepted).toBe(true);
    }
    const { ask } = await launch();
    const page = (start: string, end: string): Promise<Window> => ask('loadTranscript', ['sam', 'jordan', start, end, '', 0]);
    await ask('command', ['sam', 'send', 'jordan', 'I remember!', '', 'history-0', 1, 'reply-1']);
    const latest = await page('0', '');
    expect([latest.rows.length, latest.rows[0].id, latest.hasLater]).toEqual([300, 'history-3', false]);
    const older = await page(latest.earlier, latest.earlierEnd);
    expect([older.rows.length, older.rows[0].id, older.hasEarlier, older.hasLater]).toEqual([300, 'history-0', false, true]);
    expect(latest.rows.at(-1)).toMatchObject({ id: 'reply-1', quoted: older.rows[0].body });
    const newer = await page(older.laterStart, older.later);
    expect(newer.rows.map((row): string => row.id)).toEqual(latest.rows.map((row): string => row.id));
  });

  test('around a message a search found holds it in its middle, more before it near the end, and pages on from there', async () => {
    const { ask } = await launch();
    const around = (found: string): Promise<any> => ask('loadTranscript', ['sam', 'jordan', '', '', found, 0]);
    const ids = (part: any): string[] => part.rows.map((row: any) => row.id);
    const middle = await around('history-100');
    expect([ids(middle).length, ids(middle).indexOf('history-100'), middle.hasEarlier, middle.hasLater, middle.around]).toEqual([50, 25, true, true, 'history-100']);
    expect(ids(await ask('loadTranscript', ['sam', 'jordan', middle.earlier, middle.earlierEnd, '', 0]))[0]).toBe('history-25');
    expect(ids(await ask('loadTranscript', ['sam', 'jordan', middle.laterStart, middle.later, '', 0])).at(-1)).toBe('history-174');
    const end = await around('seed-3');
    expect([ids(end).length, ids(end).at(-1), end.later]).toEqual([50, 'seed-4', '']);
    expect(ids(await around('history-1')).slice(0, 2)).toEqual(['history-0', 'history-1']);
    // A message no longer there opens at the latest, and a window not asked around one names none
    const gone = await around('deleted');
    expect([ids(gone).at(-1), gone.hasLater, gone.around]).toEqual(['seed-4', false, 'deleted']);
    expect((await ask('loadTranscript', ['sam', 'jordan', '', '', '', 0])).around).toBe('');
  });
});

describe('sending', () => {
  test('a group names each speaker and sends only room members as mentions', async (): Promise<void> => {
    const { ask } = await launch();
    const timeline: Window = await ask('loadTranscript', ['sam', 'weekend', '', '', '', 0]);
    expect(timeline.rows.map((m): string => m.author)).toEqual(['Priya Shah', 'Alex Morgan', '', 'Priya Shah']);
    const body = 'Hi @Priya, @priya! @jordan @sam person@alex.example';
    expect(await ask('command', ['sam', 'send', 'weekend', body, '', 'seed-1', 1, 'hi'])).toEqual({ id: 'hi', error: '' });
    const alex = await dev.api('alex', createTypedApi);
    await alex.client.sync();
    expect(alex.read.messages('weekend').find(m => m._key === 'hi')?.mentions).toEqual(['priya']);
  });

  test('a send is saved under its key, Delivered once the other person\'s app has it, and Read once they have read it', async () => {
    const { ask } = await launch();
    expect(await ask('command', ['sam', 'send', 'alex', 'On my way', '', '', 1, 'sent-1'])).toEqual({ id: 'sent-1', error: '' });
    expect((await ask('loadTranscript', ['sam', 'alex', '', '', '', 0])).rows.at(-1)).toMatchObject({ id: 'sent-1', body: 'On my way', mine: true, receipt: '' });
    await ask('changes', ['alex', 0]);
    // Alex's device has synced. No transcript or preview needs to be open.
    const receipt = async (): Promise<string> => (await ask('loadTranscript', ['sam', 'alex', '', '', '', 0])).rows.at(-1).receipt;
    expect(await until(ask, 'sam', async () => await receipt() === 'Delivered')).toBe(true);
    const inbox = await ask('loadInbox', ['alex', 0, 50, 0]);
    expect(inbox.find((thread: { id: string }): boolean => thread.id === 'sam')).toMatchObject({ seen: false });
    expect((await ask('loadTranscript', ['alex', 'sam', '', '', '', 0])).rows.at(-1)).toMatchObject({ id: 'sent-1', mine: false });
    expect(await ask('command', ['alex', 'read', 'sam', '', '', '', 2, ''])).toEqual({ id: '', error: '' });
    expect(await until(ask, 'sam', async () => await receipt() === 'Read')).toBe(true);
    expect((await ask('command', ['sam', 'send', 'alex', 'Again', '', '', 3, 'sent-1'])).error).toContain('KEY_TAKEN');
    expect((await ask('command', ['sam', 'send', 'alex', '  ', '', '', 3, 'sent-2'])).error).toBe('Write a message before sending.');
    expect((await ask('command', ['sam', 'send', 'nobody', 'Hi', '', '', 3, 'sent-3'])).error).toContain('You have no conversation “nobody”');
  });

  test('a reply joins its thread, named by its first message\'s key, quoting it, and the thread lists it unquoted, from its send', async () => {
    const { app, ask } = await launch();
    const write = { id: 1, mutation: 'replied', source: 'command', args: ['sam', 'send', 'priya', 'It fits!', '', 'seed-3', 1, 'sent-1'], answered: false, keep() {} };
    // In flight, it shows in its thread under its key, and in no other thread
    const shown = app.overlay('loadReplies' as never, ['sam', 'priya', 'seed-3'] as never, await ask('loadReplies', ['sam', 'priya', 'seed-3']), [write] as never) as any;
    expect(shown.rows.map((m: any) => [m.id, m.quoted, m.last])).toEqual([['seed-3', '', false], ['sent-1', '', true]]);
    expect(app.overlay('loadReplies' as never, ['sam', 'priya', 'seed-1'] as never, await ask('loadReplies', ['sam', 'priya', 'seed-1']), [write] as never)).toBeUndefined();
    await ask('command', write.args);
    expect((await ask('loadTranscript', ['sam', 'priya', '', '', '', 0])).rows.at(-1)).toMatchObject({ id: 'sent-1', reply: 'seed-3', quoted: 'Yay 🎉 Let me know if it fits.' });
    expect((await ask('loadReplies', ['sam', 'priya', 'seed-3'])).rows.map((m: any) => [m.id, m.reply, m.quoted])).toEqual([['seed-3', '', ''], ['sent-1', 'seed-3', '']]);
  });

  test('a send with no server is kept, shown without a word, and goes when the server is back', async () => {
    const { ask } = await launch();
    await ask('loadInbox', ['sam', 0, 50, 0]);
    reachable = false;
    expect(await ask('command', ['sam', 'send', 'alex', 'Later', '', '', 1, 'sent-1'])).toEqual({ id: 'sent-1', error: '' });
    expect((await ask('loadTranscript', ['sam', 'alex', '', '', '', 0])).rows.at(-1)).toMatchObject({ id: 'sent-1', body: 'Later', mine: true });
    expect((await ask('changes', ['sam', 0])).queued).toBe(1);
    reachable = true;
    expect(await ask('changes', ['sam', 1])).toMatchObject({ ok: true, queued: 0 });
    const alex = await dev.api('alex', createTypedApi);
    await alex.client.sync();
    expect(alex.read.messages('sam-alex').find(m => m._key === 'sent-1')?.body).toBe('Later');
  });

  test('a person signs in again when the server no longer knows their session', async () => {
    const { ask } = await launch();
    await ask('loadInbox', ['sam', 0, 50, 0]);
    await dev.restoreSnapshot('seeded');
    expect(await ask('command', ['sam', 'send', 'alex', 'Still here', '', '', 1, 'sent-1'])).toEqual({ id: 'sent-1', error: '' });
  });
});

describe('a conversation', () => {
  test('a message or the whole conversation deleted is gone for the person who deleted it alone', async () => {
    const { ask } = await launch();
    await ask('command', ['sam', 'delete', 'priya', 'seed-1\nseed-2', '', '', 1, '']);
    expect((await ask('loadTranscript', ['sam', 'priya', '', '', '', 0])).rows.map((m: any) => m.id)).toEqual(['seed-3', 'seed-4']);
    await ask('command', ['sam', 'clear', 'alex', '', '', '', 1, '']);
    expect((await ask('loadTranscript', ['sam', 'alex', '', '', '', 0])).rows).toEqual([]);
    expect((await ask('loadTranscript', ['alex', 'sam', '', '', '', 0])).rows).toHaveLength(12);
  });

  test('the other person typing shows, and stops showing when they stop', async () => {
    const { ask } = await launch();
    await ask('command', ['sam', 'theirTyping', 'alex', '1', '', '', 1, '']);
    expect((await ask('loadTyping', ['sam', 'alex', 0, 0])).people).toEqual(['alex']);
    await ask('command', ['sam', 'theirTyping', 'alex', '', '', '', 2, '']);
    expect((await ask('loadTyping', ['sam', 'alex', 0, 0])).people).toEqual([]);
  });

  test('a like, a vote and a card\'s choice show on the message they are for, a like from its press', async () => {
    const { app, ask } = await launch();
    const press = { id: 1, mutation: 'reacted', source: 'command', args: ['sam', 'react', 'weekend', 'seed-2', 'love', '', 1, ''], answered: false, keep() {} };
    const before = await ask('loadTranscript', ['sam', 'weekend', '', '', '', 0]);
    const shown = app.overlay('loadTranscript' as never, ['sam', 'weekend', '', '', '', 0] as never, before, [press] as never) as any;
    expect([before.rows.find((m: any) => m.id === 'seed-2').liked, shown.rows.find((m: any) => m.id === 'seed-2').liked]).toEqual([false, true]);
    expect(await ask('command', press.args)).toEqual({ id: 'seed-2', error: '' });
    await dev.serviceApi(createServiceApi).ops.agentPoll('weekend', { key: 'poll-1', question: 'Which trail?', choices: ['Ridge', 'Lake'], multiple: false, run: null });
    await ask('changes', ['sam', 0]);
    const inbox: Thread[] = await ask('loadInbox', ['sam', 0, 50, 0]);
    expect(inbox.find((thread): boolean => thread.id === 'weekend')).toMatchObject({ latestKind: 'poll', latestBody: 'Which trail?' });
    // A vote shows from its press too, counted
    const vote = { ...press, id: 2, args: ['sam', 'votePoll', 'weekend', 'poll-1', '1', '1', 2, ''] };
    const voting = app.overlay('loadTranscript' as never, ['sam', 'weekend', '', '', '', 0] as never, await ask('loadTranscript', ['sam', 'weekend', '', '', '', 0]), [vote] as never) as any;
    expect(voting.rows.find((m: any) => m.id === 'poll-1').pollChoices.map((c: any) => [c.votes, c.voted])).toEqual([[0, false], [1, true]]);
    expect(await ask('command', vote.args)).toEqual({ id: 'poll-1', error: '' });
    const rows = (await ask('loadTranscript', ['sam', 'weekend', '', '', '', 0])).rows;
    expect(rows.find((m: any) => m.id === 'seed-2').liked).toBe(true);
    expect(rows.find((m: any) => m.id === 'poll-1')).toMatchObject({ pollQuestion: 'Which trail?', pollTotalVotes: 1 });
    const peek = await ask('loadPeek', ['sam', 'weekend', 0]);
    expect(peek.rows.at(-1)).toMatchObject({
      title: 'Which trail?', kind: 'poll',
      lines: [{ text: 'Ridge', checked: false, value: '0%' }, { text: 'Lake', checked: true, value: '100%' }],
    });
    expect(rows.find((m: any) => m.id === 'poll-1').pollChoices.map((c: any) => [c.text, c.votes, c.voted])).toEqual([['Ridge', 0, false], ['Lake', 1, true]]);
  });

  test('a fact forgotten, Nova\'s question answered and asking first show in its state from the press', async () => {
    const { app, ask } = await launch();
    const base = await ask('loadAgentState', ['sam', 'nova', 0]);
    const state = { ...base, memory: [{ key: 'trail', value: 'starts at 8' }], pendingStepId: 'step-1', pendingLabel: 'Create a poll', requireApproval: false };
    const at = (id: number, args: unknown[]) => ({ id, mutation: 'agentActed', source: 'command', args, answered: false, keep() {} });
    const shown = app.overlay('loadAgentState' as never, ['sam', 'nova', 0] as never, state, [
      at(1, ['sam', 'forget', 'nova', '', '', '', 1, 'trail']),
      at(2, ['sam', 'configureAgent', 'nova', '{"enabled":true,"mode":"mention","requireApproval":true}', '', '', 2, '']),
      at(3, ['sam', 'approveStep', 'nova', 'step-1', '', '', 3, '']),
    ] as never) as any;
    expect([shown.memory, shown.requireApproval, shown.pendingStepId]).toEqual([[], true, '']);
    expect(app.overlay('loadAgentState' as never, ['sam', 'nova', 0] as never, state, [] as never)).toBeUndefined();
  });

  test('a search finds conversations by name and messages by the start of each word, the newest first', async () => {
    const { ask } = await launch();
    const found = await ask('searchMessages', ['sam', ' pri ', 0]);
    expect([found.query, found.threads.map((t: any) => t.id)]).toEqual(['pri', ['priya']]);
    expect(await ask('searchMessages', ['sam', '  ', 0])).toEqual({ query: '', threads: [], found: [] });
    const words = await ask('searchMessages', ['sam', 'bring SNACK', 0]);
    expect(words.found.map((f: any) => [f.key, f.before, f.match, f.after])).toEqual([['jordan/seed-3', 'Great, I’ll ', 'bring snack', 's.']]);
    expect((await ask('searchMessages', ['sam', 'nothing like this', 0])).found).toEqual([]);
  });
});

describe('the agent', () => {
  test('only a paused run offers an approval in the conversation', async (): Promise<void> => {
    const { ask } = await launch();
    const service = dev.serviceApi(createServiceApi);
    await ask('command', ['sam', 'send', 'nova', 'Make a poll', '', '', 1, 'poll']);
    const paused = await service.ops.awaitApproval('nova-sam', {
      run: 'poll.run', position: 0, tool: 'create_poll', label: 'Create poll “Lunch?”',
    });
    expect(paused.accepted).toBe(true);
    await ask('changes', ['sam', 0]);
    const state = await ask('loadAgentState', ['sam', 'nova', 0]);
    expect(state).toMatchObject({
      activeStatus: 'awaiting_approval', pendingStepId: 'poll.run/0', pendingLabel: 'Create poll “Lunch?”',
    });
    await ask('command', ['sam', 'cancelAgent', 'nova', state.activeRunId, '', '', 2, '']);
    expect(await ask('loadAgentState', ['sam', 'nova', 0])).toMatchObject({
      activeStatus: 'cancelled', pendingStepId: '', pendingLabel: '',
    });
  });

  test('a message to Nova runs it, and its reply and run show, with its draft while it writes', async () => {
    const mock = await startMockOpenAI({ port: 0, delayMs: 20 });
    const provider = { AGENT_BASE_URL: mock.v1Url, AGENT_MODEL: 'mock-gpt-5-thinking', AGENT_API_KEY: '' };
    const previous = Object.keys(provider).map((key): [string, string | undefined] => [key, process.env[key]]);
    Object.assign(process.env, provider);
    const agent = startAgent({ service: dev.service, projectDir: backend, waitMs: 200, onError: () => {} });
    try {
      const { ask } = await launch();
      await ask('loadInbox', ['sam', 0, 50, 0]);
      const drafts: string[] = [];
      void ask('watchRoom', ['sam', 'nova']);
      expect(await ask('command', ['sam', 'send', 'nova', 'Share a TypeScript code example', '', '', 1, 'ask-1'])).toEqual({ id: 'ask-1', error: '' });
      let reply;
      for (let durable = 1; reply === undefined; durable++) {
        await ask('changes', ['sam', durable]);
        const state = await ask('loadAgentState', ['sam', 'nova', durable, 0, 'seed-1']);
        if (state.streaming) {
          drafts.push(state.streamStatus);
        }
        reply = (await ask('loadTranscript', ['sam', 'nova', '', '', '', 0])).rows.find((m: any) => m.id === 'ask-1.reply');
      }
      expect([reply.mine, reply.agentRun, reply.blocks.length > 0, reply.model]).toEqual([false, 'ask-1.run', true, 'mock-gpt-5-thinking']);
      expect((await ask('loadTranscript', ['sam', 'nova', '', '', '', 0])).rows.find((m: any) => m.id === 'ask-1').receipt).toBe('Read');
      // Let the stream clear and the store sync before the transcript gets
      // the saved reply. The same row survives both events.
      const pending = await ask('loadAgentState', ['sam', 'nova', 0, 0, 'seed-1']);
      expect([pending.streamKey, pending.streamRunId, pending.streaming]).toEqual([reply.id, reply.agentRun, false]);
      const state = await ask('loadAgentState', ['sam', 'nova', 0, 0, reply.id]);
      expect(state.streamKey).toBe('');
      expect([state.streaming, state.activeRunId, state.activeStatus, state.mode]).toEqual([false, 'ask-1.run', 'completed', 'always']);
    } finally {
      await agent.stop();
      await mock.close();
      for (const [key, value] of previous) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  }, 20_000);
});

// Whether `done` comes true, asked again each time the person's change poll answers: its first answer syncs at once,
// and a later one comes when the server has moved
async function until(ask: Launched['ask'], persona: string, done: () => Promise<boolean>): Promise<boolean> {
  for (let tick = 0; tick < 5; tick++) {
    await ask('changes', [persona, tick]);
    if (await done()) {
      return true;
    }
  }
  return false;
}

// The module launched afresh: with the SQLite database and secrets of `after`, as a relaunch has, else empty ones
async function launch(after?: Launched): Promise<Launched> {
  const app = (await import(`./app.ts?launch=${++launches}`)) as App;
  const storage = after === undefined ? database() : (after as Launched & { storage: unknown }).storage;
  const store = after === undefined ? secrets() : (after as Launched & { store: unknown }).store;
  const launched = { app, ask: (source: string, args: unknown[]) => Promise.resolve(app.answer(source as never, args as never, store as never, storage as never)), storage, store };
  return launched;
}

// The app's origin goes to the dev server; an `exactStream` request hands each server-sent event to its mapper and
// answers with the first one's value
async function routed(input: string | URL, init?: RequestInit & { exactStream?: (event: unknown) => unknown }): Promise<unknown> {
  const url = String(input);
  if (!url.startsWith(appOrigin)) {
    return realFetch(input, init);
  }
  requests += 1;
  if (!reachable) {
    throw new TypeError('fetch failed');
  }
  const target = `${dev.url}${url.slice(appOrigin.length)}`;
  if (init?.exactStream === undefined) {
    return realFetch(target, init);
  }
  const stop = new AbortController();
  streams.add(stop);
  const response = await realFetch(target, { ...init, signal: stop.signal });
  const reader = response.body!.getReader();
  const mapper = init.exactStream;
  return new Promise((resolve, reject) => {
    let buffered = '';
    let answered = false;
    void (async (): Promise<void> => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            return;
          }
          buffered += new TextDecoder().decode(value);
          for (let end = buffered.indexOf('\n\n'); end !== -1; end = buffered.indexOf('\n\n')) {
            const data = buffered.slice(0, end).split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n');
            buffered = buffered.slice(end + 2);
            const mapped = await mapper({ type: 'message', data, lastEventId: '', coalesced: 0 });
            if (!answered) {
              answered = true;
              resolve(mapped);
            }
          }
        }
      } catch (e) {
        if (!answered) {
          reject(e);
        }
      }
    })();
  });
}

// Exact's SQLite over an in-memory database
function database(): { sqlite: { open: (path: string) => Promise<unknown> } } {
  const db = new Sqlite(':memory:');
  const run = (sql: string, params: unknown[] = []): { changes: number; lastInsertRowid: bigint } => {
    const { changes, lastInsertRowid } = db.query(sql).run(...(params as never[]));
    return { changes, lastInsertRowid: BigInt(lastInsertRowid) };
  };
  const handle = {
    execute: async (sql: string, params?: unknown[]) => run(sql, params),
    query: async (sql: string, params: unknown[] = []) => {
      const statement = db.query(sql);
      return { columns: statement.columnNames, rows: statement.values(...(params as never[])) };
    },
    transaction: async (commands: Array<{ sql: string; params?: unknown[] }>) => db.transaction(() => commands.map(({ sql, params }) => run(sql, params)))(),
    close: async () => {},
  };
  return {
    sqlite: {
      open: async (path: string) => {
        expect(path).toBe('app:/data/chat.db');
        return handle;
      },
    },
  };
}

// Exact's secret store
function secrets(): { get: (name: string) => string | null; set: (name: string, value: string) => void } {
  const kept = new Map<string, string>();
  return { get: name => kept.get(name) ?? null, set: (name, value) => void kept.set(name, value) };
}
