import { SnapbackClient, SnapbackHttpError, applyStreamFrame, matchesWordsPrefix, beginStreamReconnect, createStreamSessionState, getPartitionStreams, type ActionOutcome, type StreamFrame, type StreamSessionState } from '@expo/snapback6';
import type { Answer, Database, Overlay, Result, Sources, Storage } from './app.contract.d.ts';
import { filterCatalog } from './catalog';
import { applyCardState } from './blocks';
import { saveDrops } from './board';
import { parseFormatting } from './formatting';
import { peekMessage, summary } from './preview';
import {
  append, emptyAgentState, emptyThread, kept, latestFirst, loadMore, matched, parseLiveBlocks, present, searchLimit, sending, viewing,
  windowOf, type AgentInfo, type AgentMemoryInfo, type AgentRunInfo, type AgentState, type Found, type Person, type PollChoiceInfo,
  type Message, type Replies, type SavedMessage, type Thread, type Window,
} from './model';
import { ExactPort, portSchema } from './port';
import { COMPILED_MANIFEST, createTypedApi, partitions } from './server.generated';

export const appId = 'com.example.chat';
/**
 * The chat's backend: Snapback 6 as `bun dev.mjs` runs it in `backend/`. A build for another server sets
 * `EXACT_BACKEND_ORIGIN`, which replaces this origin and its grant at bake time.
 */
export const origin = 'http://127.0.0.1:4400';
export const grants = [
  `net.fetch ${origin}`,
  'sqlite.open app:/data/chat.db',
  'device.microphone purpose.microphone',
  'device.speech-recognition purpose.recognition',
].join('\n');

/** Each person's Snapback 6 store on this device (`port.ts`) */
const database = 'app:/data/chat.db';

/** The agent's account, the sender of its messages */
const AGENT = 'service:agent';

type Api = ReturnType<typeof createTypedApi>;
type MessageRow = ReturnType<Api['read']['messages']>[number];
type ProfileRow = ReturnType<Api['read']['profiles']>[number];

/** A person signed in on this device: their client, their account, and their rooms' members as last read */
interface Session {
  persona: string;
  api: Api;
  me: string;
  members: Map<string, { at: number; accounts: string[] }>;
  storage: Storage;
}

const sessions = new Map<string, Promise<Session>>();
/** Sessions once open, so that an answer that needs nothing from the server answers at once */
const opened = new Map<string, Session>();

const sources: Sources = {
  loadPeople: async ([persona, durable], _store, storage): Promise<Result<'loadPeople'>> => {
    const session = await fresh(persona, durable, storage);
    return session.api.read.profiles().map(personOf);
  },

  loadAgents: async ([persona, durable], _store, storage): Promise<Result<'loadAgents'>> => {
    const session = await fresh(persona, durable, storage);
    const profiles = session.api.read.profiles();
    return session.api.read.agents().map((row): AgentInfo => {
      const profile = profiles.find((item): boolean => item._key === row.account);
      return {
        principal: row.account, handle: row._key, name: profile?.name ?? row._key, short: profile?.short ?? row._key,
        initials: profile?.initials ?? '', bio: profile?.bio ?? '', model: row.model, tools: row.tools ?? [],
        defaultMode: row.default_mode, requireApproval: row.require_approval,
      };
    });
  },

  loadCatalog: ([domain, query]): Result<'loadCatalog'> => filterCatalog(domain, query),

  loadInbox: async ([persona, offset, limit, durable], _store, storage): Promise<Result<'loadInbox'>> => {
    const session = await fresh(persona, durable, storage);
    await everyRoom(session);
    return latestFirst(rooms(session).map((room): Thread => threadOf(session, room))).slice(offset, offset + limit);
  },

  loadPeek: ([persona, contact, durable], _store, storage): Result<'loadPeek'> | Promise<Result<'loadPeek'>> =>
    readConversation(persona, contact, durable, storage, (session, room): Result<'loadPeek'> => peek(session, room, contact)),

  loadTranscript: ([persona, contact, start, end, found, durable], _store, storage): Result<'loadTranscript'> | Promise<Result<'loadTranscript'>> =>
    contact === '' ? windowOf(emptyThread(), [], [], []) : readConversation(persona, contact, durable, storage,
      (session, room): Window => transcript(session, room, contact, start, end, found)),

  // A thread: its first message, then its latest replies, the oldest first
  loadReplies: async ([persona, contact, root], _store, storage): Promise<Result<'loadReplies'>> => {
    const session = await connect(persona, storage);
    const room = await required(session, contact);
    const history = historyOf(session, room);
    const thread = history.rows.filter((row): boolean => row._key === root || row.thread === root);
    const rows = thread[0]?._key === root ? [thread[0], ...thread.slice(1).slice(-kept)] : thread.slice(-kept);
    return { rows: present(messagesOf(session, room, history, rows)) };
  },

  searchMessages: async ([persona, query, durable], _store, storage): Promise<Result<'searchMessages'>> => {
    const q = query.trim().slice(0, 100);
    if (q === '') {
      return { query: '', threads: [], found: [] };
    }
    const session = await fresh(persona, durable, storage);
    await everyRoom(session);
    const all = rooms(session).map((room): { thread: Thread; messages: SavedMessage[] } => {
      const history = historyOf(session, room);
      return { thread: threadOf(session, room, history), messages: messagesOf(session, room, history, history.rows) };
    });
    const needle = q.toLowerCase();
    const threads = latestFirst(all.map((item): Thread => item.thread)).filter((item): boolean => item.name.toLowerCase().includes(needle)).slice(0, searchLimit);
    const found = all
      .flatMap(({ thread, messages }): Found[] => messages.flatMap((item): Found[] => {
        // A message matches when each word of the query begins a word of it, as the server's search does
        const part = matchesWordsPrefix(item.body, q) ? matched(item.body, q) : null;
        return part === null ? [] : [{ key: `${thread.id}/${item.id}`, thread: thread.id, name: thread.name, initials: thread.initials, message: item.id, at: item.at, mine: item.mine, ...part }];
      }))
      .sort((a, b): number => b.at - a.at)
      .slice(0, searchLimit);
    return { query: query.trim(), threads, found };
  },

  // The open conversation's live stream: the agent's drafts and who is present, while the conversation is open
  watchRoom: async ([persona, contact], _store, storage): Promise<Result<'watchRoom'>> => {
    const session = await connect(persona, storage);
    const partition = partitionKey(await required(session, contact));
    const state = liveState(persona, partition);
    beginStreamReconnect(state.streams);
    return fetch(`${origin}/v1/stream?watch=${encodeURIComponent(partition)}&include_presence=1`, {
      headers: { authorization: `Bearer ${session.api.client.getAuthState().bearerToken ?? ''}` },
      exactStream: (event): Result<'watchRoom'> => {
        if (event.type === 'message' && typeof event.data === 'string' && event.data !== '') {
          const frame = JSON.parse(event.data) as StreamFrame | { kind: 'presence' };
          if (frame.kind === 'presence') {
            state.presence += 1;
          } else if (applyStreamFrame(state.streams, frame).changed) {
            state.drafts += 1;
          }
        }
        return { presence: state.presence, streams: state.drafts };
      },
    });
  },

  loadTyping: async ([persona, contact], _store, storage): Promise<Result<'loadTyping'>> => {
    typingAnswers += 1;
    if (contact === '') {
      return { people: [], answer: typingAnswers };
    }
    const session = await connect(persona, storage);
    const room = await required(session, contact);
    const now = Date.now();
    const { entries } = await session.api.client.getPresence(partitions.chats(room), { topic: 'typing' });
    const typists = entries.filter((entry): boolean => entry.account_id !== session.me && entry.expires_at_ms > now && (entry.payload as { typing?: boolean } | null)?.typing === true);
    return { people: typists.map((entry): string => contactName(session, entry.account_id)), answer: typingAnswers };
  },

  loadAgentState: async ([persona, contact, durable, , newestTheirs], _store, storage): Promise<Result<'loadAgentState'>> => {
    if (contact === '') {
      return emptyAgentState();
    }
    const session = await fresh(persona, durable, storage);
    const room = await required(session, contact);
    const { read } = session.api;
    const steps = read.agentSteps(room);
    const runs = read.agentRuns(room)
      .map((row): AgentRunInfo => ({
        id: row._key, agent: 'nova', triggerMessage: row.trigger_message, requestedBy: contactName(session, row.requested_by), status: row.status,
        model: row.model ?? '', summary: row.summary ?? '', thinking: row.thinking ?? '', thinkingMs: row.thinking_ms ?? 0,
        replyMessage: row.reply_message ?? '', error: row.error ?? '', promptTokens: row.prompt_tokens ?? 0,
        completionTokens: row.completion_tokens ?? 0, reasoningTokens: row.reasoning_tokens ?? 0, startedAt: row.started_at,
        finishedAt: row.finished_at ?? 0,
        steps: steps.filter((step): boolean => step.run === row._key).sort((a, b): number => a.position - b.position).map((step) => ({
          id: step._key, position: step.position, kind: step.kind, tool: step.tool ?? '', label: step.label ?? '', status: step.status,
          at: step.at, finishedAt: step.finished_at ?? 0,
        })),
      }))
      .sort((a, b): number => b.startedAt - a.startedAt);
    const config = read.agentConfig(room)[0];
    const memory = read.agentMemory(room).map((row): AgentMemoryInfo => ({ key: row._key, value: row.value, updatedBy: contactName(session, row.updated_by), updatedAt: row.updated_at }));
    const finished = (status: string): boolean => status === 'completed' || status === 'cancelled' || status === 'failed';
    // The worker clears the stream in the same transaction that saves its
    // reply. The stream event, local sync and rendered transcript can each
    // arrive first. Keep the visible draft until its replacement is on screen.
    const partition = partitionKey(room);
    const live = liveState(persona, partition);
    const streams = Object.values(getPartitionStreams<Draft>(live.streams, partition));
    const messages = live.shown || streams.length > 0 ? read.messages(room) : [];
    const saved = new Map(messages.map((row): [string, number] => [row._key, row.ordinal]));
    const current = streams.find((item): boolean => {
      const status = runs.find((run): boolean => run.id === item.key)?.status ?? '';
      return item.messageKey ? !saved.has(item.messageKey) && status !== 'cancelled' && status !== 'failed' : !item.done && !finished(status);
    });
    const pending = live.shown;
    const run = pending && runs.find((item): boolean => item.id === pending.key);
    const waitingForReply = pending?.messageKey && run && run.status !== 'awaiting_approval' && (
      !finished(run.status) || (run.status === 'completed' && (saved.get(pending.messageKey) ?? 0) > (saved.get(newestTheirs) ?? 0))
    );
    const entry = current ?? (waitingForReply ? pending : undefined);
    live.shown = entry;
    const draft = entry?.payload;
    const active = runs.find((run): boolean => !finished(run.status)) ?? runs[0];
    const waiting = runs.flatMap((run) => run.steps).find((step): boolean => step.kind === 'approval' && step.status === 'waiting');
    const state: AgentState = {
      contact,
      streaming: current !== undefined,
      streamStatus: draft?.status ?? '',
      streamLabel: draft?.label ?? '',
      streamThinking: draft?.thinking ?? '',
      streamBody: draft?.body ?? '',
      streamStartedAt: draft?.startedAt ?? 0,
      streamKey: entry?.messageKey ?? '',
      streamBlocks: draft?.body ? parseLiveBlocks(draft.body) : [],
      activeRunId: active?.id ?? '',
      activeStatus: active?.status ?? '',
      activeSummary: active?.summary ?? '',
      pendingStepId: waiting?.id ?? '',
      pendingTool: waiting?.tool ?? '',
      pendingLabel: waiting?.label ?? '',
      enabled: config?.enabled ?? true,
      mode: config?.mode ?? 'mention',
      instructions: config?.instructions ?? '',
      requireApproval: config?.require_approval ?? false,
      canAdd: config === undefined && read.chats(room)[0]?.kind === 'group',
      runs,
      memory,
    };
    return state;
  },

  // Waits for the server to have changes past what the device has synced (`GET /v1/hint`), syncs them, and answers
  // with the position synced to; the contract asks again as each answer comes, and later after a failure. The first
  // answers at once. A later one is held, up to 25 s, so no clock waits on it (`exactHeld`), and goes beside the app's
  // ordered requests (`exactIndependentHttp`), since a native host sends a write only after those before it settle.
  changes: async ([persona], _store, storage): Promise<Result<'changes'>> => {
    feedAnswers += 1;
    let session: Session | undefined;
    try {
      session = await connect(persona, storage);
      const { client } = session.api;
      const after = client.getPosition();
      const held = polled.has(persona) && failures === 0;
      polled.add(persona);
      // Show new messages as soon as the poll answers. The next poll
      // acknowledges them before it waits. Use the cursor from before
      // these writes so that messages synced with them still wake the poll.
      if (held) {
        await acknowledgeDeliveries(session);
      }
      const hint = await fetch(`${origin}/v1/hint?after=${after}&timeout_ms=${held ? 25000 : 0}`, {
        headers: { authorization: `Bearer ${client.getAuthState().bearerToken ?? ''}` },
        exactHeld: held,
        exactIndependentHttp: { maxResponseBytes: 4096 },
      });
      if (!hint.ok && hint.status !== 401) {
        throw new Error(`HTTP ${hint.status}`);
      }
      // A wait that ends with nothing new answers with no body
      const text = hint.ok ? await hint.text() : '';
      const { position } = (text === '' ? {} : JSON.parse(text)) as { position?: number | string };
      if (!held || hint.status === 401 || (position !== undefined && BigInt(position) > after) || client.getOfflineStatus().pendingActions > 0) {
        await synced(session);
        // On launch or reconnect, confirm the server is reachable first.
        // Offline, a receipt should not join the user's unsent messages.
        if (!held) {
          await acknowledgeDeliveries(session);
        }
      }
      failures = 0;
      return { ok: true, error: '', answer: feedAnswers, durable: Number(client.getPosition()), queued: client.getOfflineStatus().pendingActions, backoffMs: 0 };
    } catch (e) {
      failures += 1;
      return {
        ok: false,
        error: `The chat's server could not be reached (${e instanceof Error ? e.message : String(e)}). The app shows what it has and tries again.`,
        answer: feedAnswers,
        durable: Number(session?.api.client.getPosition() ?? 0),
        queued: session?.api.client.getOfflineStatus().pendingActions ?? 0,
        backoffMs: Math.min(5000, 1000 * 2 ** (failures - 1)),
      };
    }
  },

  // A command the server refuses for an unknown session (a development server put back) signs in again and sends
  // what the client kept to send; one that kept nothing runs again
  command: async (args, _store, storage): Promise<Result<'command'>> => {
    try {
      return await perform(args, storage);
    } catch (e) {
      if (!(e instanceof SnapbackHttpError && e.status === 401)) {
        return { id: '', error: e instanceof Error ? e.message : String(e) };
      }
      try {
        const session = await connect(args[0], storage);
        const kept = session.api.client.getOfflineStatus().pendingActions > 0;
        await signIn(session);
        await synced(session);
        return kept ? { id: args[7] !== '' ? args[7] : args[3], error: '' } : await perform(args, storage);
      } catch (again) {
        return { id: '', error: again instanceof Error ? again.message : String(again) };
      }
    }
  },
};

/** What a command does; it throws what the server refused */
async function perform([persona, operation, contact, body, reply, replyKey, at, key]: Parameters<Sources['command']>[0], storage: Storage): Promise<Result<'command'>> {
  {
    {
      const session = await connect(persona, storage);
      const { ops } = session.api;
      if (operation === 'openAgent') {
        const room = `nova-${session.me}`;
        if (!rooms(session).includes(room)) {
          settle(await ops.openAgentChat({ rootId: room }), 'open a conversation with Nova');
          await synced(session);
        }
        return { id: 'nova', error: '' };
      }
      const room = await required(session, contact);
      switch (operation) {
        case 'draft':
          settle(await ops.saveDraft({ chat: room, body: body === '' ? null : body, replyKey: null }), 'save the draft');
          return { id: '', error: '' };
        case 'widget': {
          const [slot, value] = cardEdit(body, reply);
          settle(await ops.saveCardState({ key: `${room}/${slot}`, value }), 'keep what you chose');
          return { id: body, error: '' };
        }
        case 'send':
        case 'askAgent': {
          if (body.trim() === '') {
            return { id: '', error: 'Write a message before sending.' };
          }
          await typing(session, room, false).catch((): void => {});
          // One the server cannot take now (`sent.pending`) waits in the client's outbox, shown in its conversation, and
          // goes once the server is back, without a word, as the platform's messages do
          settle(await send(session, room, key, body.trim(), replyKey, operation === 'askAgent'), 'send the message');
          return { id: key, error: '' };
        }
        case 'receive': {
          // While developing, the other person sends: their app received and read what came before, and answers it
          const them = await connect(otherPersona(session, room), storage);
          await required(them, contactName(them, session.me));
          await typing(them, room, false).catch((): void => {});
          const last = lastOrdinal(them, room);
          if (last > 0) {
            settle(await them.api.ops.markSeen(room, { through: last }), 'mark the conversation read');
          }
          settle(await send(them, room, key || `received-${Math.round(at * 1000)}`, body, '', false), 'send their message');
          await synced(session);
          return { id: key, error: '' };
        }
        case 'typing':
          await typing(session, room, body !== '');
          return { id: '', error: '' };
        case 'theirTyping':
          // While developing, the other person types: renewed by the app each second while the + menu's toggle is on
          await typing(await connect(otherPersona(session, room), storage), room, body !== '');
          return { id: '', error: '' };
        case 'delete':
          for (const message of body.split('\n').filter((item): boolean => item !== '')) {
            settle(await ops.hideMessage({ chat: room, message }), 'delete the message');
          }
          return { id: '', error: '' };
        case 'clear':
          settle(await ops.deleteConversation({ chat: room, upTo: lastOrdinal(session, room) }), 'delete the conversation');
          return { id: '', error: '' };
        case 'read': {
          const through = lastOrdinal(session, room);
          if (through > 0) {
            settle(await ops.markSeen(room, { through }), 'mark the conversation read');
            settle(await ops.markRead({ chat: room, through }), 'mark the conversation read');
          }
          return { id: '', error: '' };
        }
        case 'approveStep':
        case 'denyStep':
          settle(await ops.decideAgentStep(room, { step: body, approved: operation === 'approveStep', reason: reply === '' ? null : reply }), 'answer Nova');
          return { id: body, error: '' };
        case 'cancelAgent':
          settle(await ops.cancelAgentRun(room, { run: body }), 'stop Nova');
          return { id: body, error: '' };
        case 'configureAgent': {
          const asked = JSON.parse(body) as { enabled?: boolean; mode?: 'mention' | 'always' | 'off'; instructions?: string | null; requireApproval?: boolean };
          settle(await ops.configureAgent(room, { enabled: asked.enabled ?? true, mode: asked.mode ?? 'mention', instructions: asked.instructions ?? null, requireApproval: asked.requireApproval ?? false }), 'change Nova\'s settings');
          return { id: '', error: '' };
        }
        case 'setAgentModel': {
          const config = session.api.read.agentConfig(room)[0];
          const rest = String(config?.instructions ?? '').replace(/\s*\[model:[^\]]+\]\s*/g, ' ').trim();
          const instructions = body !== '' ? `${rest ? `${rest} ` : ''}[model:${body}]` : (rest || null);
          settle(await ops.configureAgent(room, { enabled: config?.enabled ?? true, mode: config?.mode ?? 'always', instructions, requireApproval: config?.require_approval ?? false }), 'change Nova\'s model');
          return { id: body, error: '' };
        }
        case 'remember':
          settle(await ops.rememberFact(room, { key, value: body }), 'save the fact');
          return { id: key, error: '' };
        case 'forget':
          settle(await ops.forgetFact(room, { key }), 'forget the fact');
          return { id: key, error: '' };
        case 'addAgent':
          settle(await ops.addAgent(room, { key: key || `event-agent-${Math.round(at * 1000)}` }), 'add Nova');
          return { id: 'nova', error: '' };
        case 'react':
          settle(reply === 'clear'
            ? await ops.unreact(room, { message: body })
            : await ops.react(room, { message: body, kind: (reply || 'love') as 'love', emoji: null }), 'react to the message');
          return { id: body, error: '' };
        case 'votePoll':
          settle(await ops.vote(room, { message: body, choice: Number(reply), on: replyKey !== '0' }), 'vote');
          return { id: body, error: '' };
        default:
          return { id: '', error: `This conversation action (${operation}) is unavailable. Choose another action.` };
      }
    }
  }
}

export const answer: Answer = (source, args, store, storage, native): ReturnType<Answer> =>
  sources[source](args, store, storage, native);

/**
 * What a person does shows from the moment they do it, before the server has it, and the server's answer then agrees.
 * A sent message shows in its conversation under the key the send gives it, so the transcript makes room for it at
 * once and its balloon flies to its row: in a transcript's window that reaches the conversation's end, in its thread's
 * replies, and as its conversation's latest message at the top of the list's first page. A like, a poll vote and a
 * card's choice show on their message in any window; a fact forgotten, an answer to Nova's question and whether Nova
 * asks first show in Nova's state. A press the server refuses is in no answer, so it goes when the answer asked after
 * it comes.
 */
export const overlay: Overlay = (source, args, answer, writes): ReturnType<Overlay> => {
  if (source !== 'loadTranscript' && source !== 'loadReplies' && source !== 'loadAgentState' && (source !== 'loadInbox' || args[1] !== 0)) {
    return undefined;
  }
  const persona = String(args[0]);
  // The person's presses in flight, in the order they made them
  const presses = writes
    .filter((write): boolean => !write.answered && write.source === 'command' && write.args[0] === persona)
    .map((write): Press => write.args as Press);
  if (presses.length === 0) {
    return undefined;
  }
  if (source === 'loadAgentState') {
    const state = answer as AgentState;
    return agentPressed(state, presses.filter((press): boolean => press[2] === state.contact && state.contact === args[1])) as never;
  }
  const pending = new Map<string, SavedMessage[]>();
  for (const [, operation, contact, body, , replyKey, at, key] of presses) {
    if ((operation !== 'send' && operation !== 'askAgent' && operation !== 'receive') || body.trim() === '') {
      continue;
    }
    // The other person's message, while developing, shows as soon as it is asked for too, so that it takes the typing
    // indicator's place in one scroll adjustment
    const row = sending(key, body, at, replyKey);
    pending.set(contact, [...pending.get(contact) ?? [], operation === 'receive' ? { ...row, mine: false } : row]);
  }
  const unsaved = (contact: string, rows: { id: string }[]): SavedMessage[] =>
    (pending.get(contact) ?? []).filter((item): boolean => !rows.some((row): boolean => row.id === item.id));
  if (source === 'loadTranscript') {
    const part = answer as Window;
    if (part.contact !== args[1]) {
      return undefined;
    }
    const onRows = presses.filter((press): boolean => press[2] === part.contact && rowPresses.has(press[1]));
    const rows = onRows.length === 0 ? part.rows : part.rows.map((row): Message => pressed(row, onRows));
    // A reply quotes its thread's first message; sends show where the window reaches the conversation's end
    const shown = part.hasLater ? [] : unsaved(part.contact, part.rows).map((item): SavedMessage =>
      item.reply === '' ? item : { ...item, quoted: part.rows.find((row): boolean => row.id === item.reply)?.body ?? '' });
    if (shown.length === 0 && onRows.length === 0) {
      return undefined;
    }
    return { ...part, rows: shown.reduce(append, rows) } as never;
  }
  if (source === 'loadReplies') {
    // A thread shows the sends in flight that reply in it
    const thread = answer as Replies;
    const shown = unsaved(String(args[1]), thread.rows).filter((item): boolean => item.reply === args[2]);
    return shown.length === 0 ? undefined : { rows: shown.reduce(append, thread.rows) } as never;
  }
  const threads = answer as Thread[];
  if (!threads.some((item): boolean => (pending.get(item.id)?.length ?? 0) > 0)) {
    return undefined;
  }
  return latestFirst(threads.map((item): Thread => {
    const latest = pending.get(item.id)?.at(-1);
    return latest === undefined ? item : { ...item, latestAt: latest.at, latestBody: latest.body, latestKind: '' };
  })) as never;
};

/** A command's arguments: who, the operation, the conversation, then the operation's own */
type Press = Parameters<Sources['command']>[0];

// Both the optimistic edit and the saved move use the original design's
// slot and state so a game can continue on either version of the app.
function cardEdit(key: string, value: string): [string, string] {
  return key.startsWith('drop:') ? ['design:' + key.slice(5), saveDrops(value)] : [key, value];
}

/** The presses that change a message's row: a like (`react`), a vote, a card's choice (`widget`) */
const rowPresses = new Set(['react', 'votePoll', 'widget']);

/**
 * The row as the presses in flight leave it, in order: a like (its kind in `reply`), a vote (the poll's message, the
 * choice in `reply`, `replyKey` "0" to take it back) and what is set in a card (its key `<kind>:<message>:<part>` in
 * `body`, the value in `reply`)
 */
function pressed(row: Message, presses: Press[]): Message {
  let next = row;
  const cards = new Map<string, string>();
  for (const [, operation, , body, reply, replyKey] of presses) {
    if (operation === 'widget' && body.split(':')[1] === row.id) {
      cards.set(...cardEdit(body, reply));
    } else if (body !== row.id) {
      continue;
    } else if (operation === 'react') {
      next = { ...next, liked: reply === 'love' || reply === 'like' };
    } else if (operation === 'votePoll') {
      next = voted(next, Number(reply), replyKey !== '0');
    }
  }
  return cards.size > 0 && next.blocks.length > 0 ? { ...next, blocks: applyCardState(next.blocks, row.id, cards) } : next;
}

/** The poll with the person's vote for `choice` given or taken back: in a single-choice poll a vote replaces theirs */
function voted(row: Message, choice: number, on: boolean): Message {
  const choices = row.pollChoices.map((item): PollChoiceInfo => {
    if (item.position === choice) {
      return item.voted === on ? item : { ...item, voted: on, votes: item.votes + (on ? 1 : -1) };
    }
    return on && !row.pollMultiple && item.voted ? { ...item, voted: false, votes: item.votes - 1 } : item;
  });
  return { ...row, pollChoices: choices, pollTotalVotes: choices.reduce((total, item): number => total + item.votes, 0) };
}

/**
 * Nova's state as the presses in flight leave it: a fact forgotten (its key in `key`), whether Nova asks first (the
 * settings in `body`), and its question answered (the step in `body`); unchanged, none
 */
function agentPressed(state: AgentState, presses: Press[]): AgentState | undefined {
  let next = state;
  for (const [, operation, , body, , , , key] of presses) {
    if (operation === 'forget') {
      next = { ...next, memory: next.memory.filter((fact): boolean => fact.key !== key) };
    } else if (operation === 'configureAgent') {
      const settings = JSON.parse(body) as { enabled?: boolean; mode?: string; requireApproval?: boolean };
      next = { ...next, enabled: settings.enabled ?? next.enabled, mode: settings.mode ?? next.mode, requireApproval: settings.requireApproval ?? next.requireApproval };
    } else if ((operation === 'approveStep' || operation === 'denyStep') && body === next.pendingStepId) {
      next = { ...next, pendingStepId: '', pendingTool: '', pendingLabel: '' };
    }
  }
  return next === state ? undefined : next;
}

// ---------------------------------------------------------------------------
// Sessions: one Snapback 6 client for each person signed in on this device
// ---------------------------------------------------------------------------

let feedAnswers = 0;
let typingAnswers = 0;
let failures = 0;
/** The people whose change poll has answered once */
const polled = new Set<string>();

/** The person's session, made once: its client opened from its store, signed in, and synced where the server answers */
function connect(persona: string, storage: Storage): Promise<Session> {
  let made = sessions.get(persona);
  if (made === undefined) {
    made = start(persona, storage);
    sessions.set(persona, made);
    made.then((session): void => {
      opened.set(persona, session);
    }, (): void => {
      sessions.delete(persona);
    });
  }
  return made;
}

async function start(persona: string, storage: Storage): Promise<Session> {
  const client = new SnapbackClient({ baseUrl: origin, manifest: COMPILED_MANIFEST, offlinePort: new ExactPort(<T>(work: (db: Database) => Promise<T>): Promise<T> => withDatabase(storage, work), persona) });
  await client.open();
  // The client's store keeps the session it signed in with, and this database the members last read
  const session: Session = { persona, api: createTypedApi(client), me: client.getAuthState().accountId ?? persona, members: new Map(), storage };
  const known = await withDatabase(storage, (db) => db.query('SELECT room, at, accounts FROM room_members WHERE owner = ?', [persona]));
  for (const [room, at, accounts] of known.rows) {
    session.members.set(String(room), { at: Number(at), accounts: JSON.parse(String(accounts)) as string[] });
  }
  if (client.getAuthState().bearerToken === null) {
    await signIn(session);
  }
  // Offline, the person's store answers until the server is back
  await synced(session).catch((e: unknown): void => {
    if (e instanceof SnapbackHttpError) {
      throw e;
    }
  });
  await everyRoom(session).catch((): void => {});
  return session;
}

/** Signs the person in as the development server's persona of that name; the client's store keeps the session */
async function signIn(session: Session): Promise<void> {
  const auth = await session.api.client.mintDevPersona(session.persona);
  session.me = auth.accountId ?? session.persona;
}

/** Syncs the session, signing in again when the server no longer knows its session (a reset development server) */
async function synced(session: Session): Promise<void> {
  try {
    await session.api.client.sync();
  } catch (e) {
    if (!(e instanceof SnapbackHttpError && e.status === 401)) {
      throw e;
    }
    await signIn(session);
    await session.api.client.sync();
  }
}

/** The session, synced to `durable` when the change poll has heard of more than it has */
async function fresh(persona: string, durable: number, storage: Storage): Promise<Session> {
  const session = await connect(persona, storage);
  if (behind(session, durable)) {
    await synced(session).catch((): void => {});
  }
  return session;
}

const behind = (session: Session, durable: number): boolean => BigInt(Math.trunc(durable || 0)) > session.api.client.getPosition();

const prepared = new WeakSet<Storage>();
let opening: Promise<unknown> = Promise.resolve();

/**
 * Runs `work` on the database, open only while it runs: Exact refuses to open a database another handle holds, so the
 * people's stores take turns
 */
function withDatabase<T>(storage: Storage, work: (db: Database) => Promise<T>): Promise<T> {
  const run = opening.then(async (): Promise<T> => {
    const db = await storage.sqlite.open(database);
    try {
      if (!prepared.has(storage)) {
        await db.transaction([...portSchema, { sql: 'CREATE TABLE IF NOT EXISTS room_members (owner TEXT NOT NULL, room TEXT NOT NULL, at INTEGER NOT NULL, accounts TEXT NOT NULL, PRIMARY KEY (owner, room)) WITHOUT ROWID' }]);
        prepared.add(storage);
      }
      return await work(db);
    } finally {
      await db.close();
    }
  });
  opening = run.catch((): void => {});
  return run;
}

// ---------------------------------------------------------------------------
// Rooms, as the person's list names them
// ---------------------------------------------------------------------------

/** The person's rooms */
function rooms(session: Session): string[] {
  return session.api.roots.chats.list().map((room): string => room.rootId);
}

/**
 * The room's members, read from the server once for each version of the person's directory and kept in the database,
 * which answers while the server cannot be reached: the client syncs no members (expo/snapback6#6)
 */
async function membersOf(session: Session, room: string): Promise<string[]> {
  const at = Number(session.api.client.getDirectory().find((entry): boolean => entry.partition.kind === 'Root' && entry.partition.rootId === room)?.dirPos ?? 0);
  const known = session.members.get(room);
  if (known !== undefined && known.at === at) {
    return known.accounts;
  }
  let accounts: string[];
  try {
    accounts = (await session.api.roots.chats.members(room)).map((member): string => member.accountId);
  } catch (e) {
    if (known === undefined || e instanceof SnapbackHttpError) {
      throw e;
    }
    return known.accounts;
  }
  session.members.set(room, { at, accounts });
  await withDatabase(session.storage, (db) => db.execute('INSERT OR REPLACE INTO room_members (owner, room, at, accounts) VALUES (?, ?, ?, ?)', [session.persona, room, at, JSON.stringify(accounts)]));
  return accounts;
}

/** What the person's list calls the room: the other person's handle, `nova` for the agent, else the room's own key */
function contactOf(session: Session, room: string): string {
  const chat = session.api.read.chats(room)[0];
  if (chat?.kind === 'agent') {
    return 'nova';
  }
  if (chat?.kind === 'direct') {
    const other = session.members.get(room)?.accounts.find((account): boolean => account !== session.me);
    return other === undefined ? room : contactName(session, other);
  }
  return room;
}

function roomOf(session: Session, contact: string): string | undefined {
  return contact === '' ? undefined : rooms(session).find((room): boolean => contactOf(session, room) === contact);
}

// A menu and a conversation both need their content in the first frame.
// Read synchronously when the session has caught up to the change poll.
function readConversation<T>(persona: string, contact: string, durable: number, storage: Storage, read: (session: Session, room: string) => T): T | Promise<T> {
  const ready = opened.get(persona);
  const room = ready === undefined || behind(ready, durable) ? undefined : roomOf(ready, contact);
  if (ready !== undefined && room !== undefined && ready.members.has(room)) {
    return read(ready, room);
  }
  return (async (): Promise<T> => {
    const session = await fresh(persona, durable, storage);
    const asked = await required(session, contact);
    return read(session, asked);
  })();
}

/** Reads the members of each of the person's rooms the session has not */
async function everyRoom(session: Session): Promise<void> {
  for (const room of rooms(session)) {
    await membersOf(session, room);
  }
}

/** The room the list calls `contact`, with every room's members read */
async function required(session: Session, contact: string): Promise<string> {
  await everyRoom(session);
  const room = roomOf(session, contact);
  if (room === undefined) {
    throw new Error(`You have no conversation “${contact}” on this server. Go back to the list and choose another.`);
  }
  return room;
}

/** The persona that is the other person in a direct conversation, for what the app does for them while developing */
function otherPersona(session: Session, room: string): string {
  const other = session.members.get(room)?.accounts.find((account): boolean => account !== session.me && account !== AGENT);
  if (other === undefined) {
    throw new Error('Only a conversation with another person can show them typing or sending.');
  }
  return other;
}

/** The handle the app knows an account by */
function contactName(session: Session, account: string): string {
  return account === AGENT ? 'nova' : session.api.read.profiles().find((row): boolean => row._key === account)?.handle ?? account;
}

function personOf(row: ProfileRow): Person {
  return {
    id: row._key === AGENT ? 'nova' : row.handle, name: row.name, short: row.short, initials: row.initials,
    phone: row.phone ?? '', email: row.email ?? '', isAgent: row.is_agent,
  };
}

/** The room as the list shows it, from its members as the session last read them */
function threadOf(session: Session, room: string, history: RoomHistory = historyOf(session, room)): Thread {
  const accounts = session.members.get(room)?.accounts ?? [];
  const { read } = session.api;
  const chat = read.chats(room)[0];
  const profiles = read.profiles();
  const profile = (account: string): ProfileRow | undefined => profiles.find((row): boolean => row._key === account);
  const others = accounts.filter((account): boolean => account !== session.me);
  const other = others[0] === undefined ? undefined : profile(others[0]);
  let person: Person;
  if (chat?.kind === 'agent') {
    const nova = profile(AGENT);
    person = nova === undefined ? { id: 'nova', name: 'Nova', short: 'Nova', initials: 'NV', phone: '', email: '', isAgent: true } : personOf(nova);
  } else if (chat?.kind === 'direct' && other !== undefined) {
    person = personOf(other);
  } else {
    const names = others.map((account): string => profile(account)?.short ?? account);
    const name = chat?.title ?? (names.length > 0 ? names.join(', ') : 'Group');
    const initials = name.split(/\s+/u).filter((word): boolean => word !== '').slice(0, 2).map((word): string => [...word][0]!.toUpperCase()).join('');
    person = { id: room, name, short: chat?.title ?? names[0] ?? name, initials, phone: '', email: '', isAgent: false };
  }
  const latest = previewRows(history).at(-1);
  const formatting = parseFormatting(latest?.formatting);
  const preview = latest && summary(textOf(session, latest), history.polls.get(latest._key)?.question ?? formatting.pollQuestion, formatting.blocks, !!latest.agent_run);
  const readThrough = read.chatSettings().find((row): boolean => row._key === room)?.read_through ?? 0;
  return {
    ...person, id: contactOf(session, room),
    members: chat?.kind === 'group' ? accounts.map((account): string => contactName(session, account)) : [],
    draft: read.drafts().find((row): boolean => row._key === room)?.body ?? '',
    latestAt: history.rows.at(-1)?.at ?? 0, latestBody: preview?.title ?? '', latestKind: preview?.kind ?? '',
    seen: !history.rows.some((row): boolean => row.sender !== session.me && row.ordinal > readThrough),
  };
}

const partitionKey = (room: string): string => `root:chats:${room}`;

function lastOrdinal(session: Session, room: string): number {
  return session.api.read.chats(room)[0]?.last_ordinal ?? 0;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

interface RoomHistory {
  rows: MessageRow[];
  all: MessageRow[];
  polls: Map<string, ReturnType<Api['read']['polls']>[number]>;
}

/** Read the room once. Quotes can refer to messages outside the visible window. */
function historyOf(session: Session, room: string): RoomHistory {
  const { read } = session.api;
  const floor = read.chatSettings().find((row): boolean => row._key === room)?.cleared_through ?? 0;
  const hidden = new Set(read.hidden().filter((row): boolean => row.chat === room).map((row): string => row.message));
  const all = read.messages(room);
  const rows = all.filter((row): boolean => row.ordinal > floor && !hidden.has(row._key)).sort((a, b): number => a.ordinal - b.ordinal);
  const polls = new Map(read.polls(room).map((row): [string, typeof row] => [row._key, row]));
  return { rows, all, polls };
}

// A poll and Nova’s confirmation are separate messages in the same run.
// Keep the poll in both previews without hiding a later conversation turn.
function previewRows(history: RoomHistory): MessageRow[] {
  return history.rows.slice(-4).filter((row, index, tail): boolean => {
    const previous = tail[index - 1];
    return !previous || !row.agent_run || row.agent_run !== previous.agent_run || !history.polls.has(previous._key) || history.polls.has(row._key);
  }).slice(-2);
}

function peek(session: Session, room: string, contact: string): Result<'loadPeek'> {
  const history = historyOf(session, room);
  const rows = messagesOf(session, room, history, previewRows(history)).map(peekMessage);
  return { contact, rows };
}

/** Build receipts, cards and formatting only for the rows the caller needs. */
function messagesOf(session: Session, room: string, history: RoomHistory, rows: MessageRow[]): SavedMessage[] {
  const { read } = session.api;
  const accounts = session.members.get(room)?.accounts ?? [];
  const group = read.chats(room)[0]?.kind === 'group';
  const authors = group ? new Map(read.profiles().map((profile): [string, string] => [profile._key, profile.name])) : undefined;
  const { polls } = history;
  // The agent is not a member, but keeps receipts where its runs read
  const others = read.memberStates(room).filter((state): boolean => state._key !== session.me && (accounts.includes(state._key) || state._key === AGENT));
  const reactions = read.reactions(room);
  const votes = read.votes(room);
  const cards = new Map(read.cardStates().filter((row): boolean => row._key.startsWith(`${room}/`)).map((row): [string, string] => [row._key.slice(room.length + 1), row.value]));
  const bodies = rows.some((row): boolean => !!row.thread)
    ? new Map(history.all.map((row): [string, string] => [row._key, row.body ?? '']))
    : undefined;
  return rows.map((row): SavedMessage => {
    const mine = row.sender === session.me;
    const readers = others.filter((state): boolean => state.seen_ordinal >= row.ordinal);
    const delivered = others.some((state): boolean => state.delivered_ordinal >= row.ordinal);
    const formatting = parseFormatting(row.formatting ?? '');
    const poll = polls.get(row._key);
    const pollVotes = votes.filter((vote): boolean => vote.poll === row._key);
    const pollChoices: PollChoiceInfo[] = poll === undefined
      ? formatting.pollChoices
      : poll.choices.map((text, position): PollChoiceInfo => ({
        position, text, votes: pollVotes.filter((vote): boolean => vote.choice === position).length,
        voted: pollVotes.some((vote): boolean => vote.choice === position && vote.account === session.me),
      }));
    return {
      id: row._key, ordinal: row.ordinal, body: poll?.question ?? textOf(session, row), mine, at: row.at,
      sender: row.sender,
      author: authors && !mine && row.kind !== 'event' ? authors.get(row.sender) ?? (row.sender === AGENT ? 'Nova' : 'Group member') : '',
      reply: row.thread ?? '', quoted: row.thread ? bodies?.get(row.thread) ?? '' : '',
      receipt: mine ? (readers.length > 0 ? 'Read' : delivered ? 'Delivered' : '') : '',
      readAt: mine ? Math.max(0, ...readers.map((state): number => state.seen_at ?? 0)) : 0,
      agentRun: row.agent_run ?? '',
      blocks: cards.size > 0 && formatting.blocks.length > 0 ? applyCardState(formatting.blocks, row._key, cards) : formatting.blocks,
      thinking: formatting.thinking, thinkingMs: formatting.thinkingMs, model: formatting.model, steps: formatting.steps,
      // A card with its own next step needs no generic starter prompts.
      followups: formatting.blocks.some((block): boolean => (block.kind === 'card' && block.text !== '') || block.lines.some((line): boolean =>
        line.leaves.some((part): boolean => part.kind === 'button' && part.template !== ''))) ? [] : formatting.followups,
      liked: reactions.some((item): boolean => item.message === row._key && item.account === session.me && (item.kind === 'love' || item.kind === 'like')),
      pollQuestion: poll?.question ?? formatting.pollQuestion, pollClosed: poll?.closed ?? formatting.pollClosed, pollMultiple: poll?.multiple ?? false,
      pollTotalVotes: poll === undefined ? formatting.pollTotalVotes : pollVotes.length, pollChoices,
    };
  });
}

/** What a message says: its text, or what an event changed */
function textOf(session: Session, row: MessageRow): string {
  if (row.kind !== 'event') {
    return row.body ?? '';
  }
  const event = JSON.parse(row.event ?? '{}') as { type?: string; account?: string };
  const name = (account: string | undefined): string =>
    session.api.read.profiles().find((item): boolean => item._key === account)?.short ?? (account === AGENT ? 'Nova' : account ?? '');
  return event.type === 'added' ? `${name(row.sender)} added ${name(event.account)} to the conversation.` : `${name(row.sender)} changed the conversation.`;
}

/**
 * The window of the room's messages from cursor `start` to cursor `end` (`model.ts`): the latest `viewing` where both
 * are empty; from `start` to the end, at most `kept` (a `~` cursor starts `loadMore` before its message); up to `end`
 * from `loadMore` before it; or between the two, at most `kept`
 */
function transcript(session: Session, room: string, contact: string, start: string, end: string, found = ''): Window {
  const history = historyOf(session, room);
  const all = history.rows;
  const at = (ordinal: number): number => {
    const index = all.findIndex((item): boolean => item.ordinal >= ordinal);
    return index === -1 ? all.length : index;
  };
  let from: number;
  let to: number;
  const middle = start === '' && end === '' && found !== '' ? all.findIndex((item): boolean => item._key === found) : -1;
  if (middle !== -1) {
    // `viewing` messages with the one found in their middle, away from an edge where a page lands: more before it
    // where the conversation ends sooner
    from = Math.max(0, Math.min(middle - viewing / 2, all.length - viewing));
    to = Math.min(all.length, from + viewing);
  } else if (start === '' && end === '') {
    // The latest messages, also for a message found that is no longer there
    to = all.length;
    from = Math.max(0, to - viewing);
  } else if (start === '') {
    to = at(Number(end) + 1);
    from = Math.max(0, to - loadMore);
  } else {
    from = start.startsWith('~') ? Math.max(0, at(Number(start.slice(1))) - loadMore) : at(Number(start));
    to = end === '' ? all.length : Math.min(at(Number(end) + 1), from + kept);
    from = end === '' ? Math.max(from, to - kept) : from;
  }
  // Include a page on either side so windowOf can compute the next cursors and group the end balloons
  const first = Math.max(0, from - loadMore);
  const rows = messagesOf(session, room, history, all.slice(first, to + loadMore + 1));
  const thread = { ...threadOf(session, room, history), id: contact };
  const part = windowOf(thread, rows.slice(from - first, to - first), rows.slice(0, from - first), rows.slice(to - first));
  // A window asked for around a message names it, so the app knows the answer to its request from another window
  return start === '' && end === '' && found !== '' ? { ...part, around: found } : part;
}

/** Delivery belongs to the receiving device. Opening a conversation marks it read separately. */
async function acknowledgeDeliveries(session: Session): Promise<void> {
  const { read, ops } = session.api;
  for (const room of rooms(session)) {
    const delivered = read.memberStates(room).find((state): boolean => state._key === session.me)?.delivered_ordinal ?? 0;
    if (lastOrdinal(session, room) <= delivered) {
      continue;
    }
    const through = read.messages(room).reduce((latest, row): number =>
      row.sender === session.me ? latest : Math.max(latest, row.ordinal), delivered);
    if (through > delivered) {
      await ops.markReceived(room, { through }).catch((): void => {});
    }
  }
}

/** Sends a text: it mentions the members whose handles it names, and asks the agent when it names `@nova` */
function send(session: Session, room: string, key: string, body: string, replyKey: string, askAgent: boolean): Promise<ActionOutcome> {
  const handles = new Set([...body.matchAll(/(?:^|[\s([{"“])@([a-z0-9_]+)(?![\p{L}\p{N}_@])/giu)].map((found): string => found[1]!.toLowerCase()));
  const mentions = (session.members.get(room)?.accounts ?? []).filter((account): boolean => account !== session.me && account !== AGENT && handles.has(contactName(session, account).toLowerCase()));
  return session.api.ops.send(room, {
    key, body, formatting: null, replyTo: replyKey === '' ? null : replyKey, thread: replyKey === '' ? null : replyKey,
    mentions: mentions.length > 0 ? mentions : null, askAgent: askAgent || handles.has('nova'), hasLink: /https?:\/\//iu.test(body),
  });
}

/** Says the person is typing in the room, or no longer is */
async function typing(session: Session, room: string, on: boolean): Promise<void> {
  await session.api.client.postPresence(partitions.chats(room), { typing: on }, { topic: 'typing', ttlMs: on ? 4000 : 1 });
}

/** The outcome when the server took the op or it waits to be sent, else an error saying what could not be done */
function settle(outcome: ActionOutcome, what: string): ActionOutcome {
  if (!outcome.accepted && !outcome.pending) {
    throw new Error(`Could not ${what}: the server refused it (${outcome.code ?? outcome.reasonName ?? 'refused'}${outcome.detail ? `: ${outcome.detail}` : ''}).`);
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// The open conversation's live stream
// ---------------------------------------------------------------------------

/** The agent's draft of its reply, as its worker streams it */
type Draft = { status?: string; label?: string; thinking?: string; body?: string; startedAt?: number };

/** A room's live stream for a person: the agent's drafts in it, and how many times it has told of presence and drafts */
type LiveState = {
  streams: StreamSessionState;
  presence: number;
  drafts: number;
  shown?: { key: string; messageKey: string | null; payload: Draft };
};

const lives = new Map<string, LiveState>();

function liveState(persona: string, partition: string): LiveState {
  const key = `${persona}\0${partition}`;
  let state = lives.get(key);
  if (state === undefined) {
    state = { streams: createStreamSessionState(), presence: 0, drafts: 0 };
    lives.set(key, state);
  }
  return state;
}
