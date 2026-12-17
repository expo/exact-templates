// The chat's Snapback 6 schema: the people and agents everyone sees, each conversation as a room its members
// share, and each person's own settings for their conversations.
//
// A conversation's messages count up from 1 (`ordinal`), which receipts, windows and deletions count by: each
// send reads the room's `last_ordinal` and writes the next. Typing and the agent's reply while it streams are not
// rows: typing is presence (`postPresence`, topic `typing`), and the agent's draft is an ephemeral stream under
// the run's key (`/service/stream`), which its reply's op clears.
//
// `bun snapback6.mjs` makes the pinned Snapback 6 ready, `bun run test` regenerates `generated.ts` and runs the tests,
// and `bun run verify` checks, audits, proves, simulates and benchmarks this file. It simulates 100 traces of 200
// steps, which the agent's runs need to reach every callback: 30 such traces already reach them all.

import { collection, defineCustomQuery, defineEnum, defineQuery, defineSchema, e, f, group } from '@expo/snapback6/schema';

/** The agent's account: the sender of its messages and the author of its runs' steps */
export const AGENT = 'service:agent';

/** The key of a room's agent configuration row */
export const NOVA = 'nova';

export const app = defineSchema({
  releaseId: 1,
  allowGuests: false,
  opsOnly: true,
  enums: {
    ChatKind: defineEnum(['direct', 'group', 'agent']),
    MessageKind: defineEnum(['text', 'poll', 'event']),
    ReactionKind: defineEnum(['love', 'like', 'dislike', 'laugh', 'emphasize', 'question', 'emoji']),
    AgentMode: defineEnum(['mention', 'always', 'off']),
    RunStatus: defineEnum(['queued', 'thinking', 'tool_use', 'awaiting_approval', 'responding', 'completed', 'cancelled', 'failed']),
    VoiceCallStatus: defineEnum(['connecting', 'live', 'ended', 'failed']),
    StepKind: defineEnum(['thought', 'tool_call', 'tool_result', 'approval', 'citation']),
    StepStatus: defineEnum(['running', 'waiting', 'approved', 'denied', 'succeeded', 'failed']),
  },
  groups: {
    // What everyone sees: people by account, and the agents they can talk to
    directory: group({
      audience: 'Everyone',
      collections: {
        profiles: collection({
          fields: {
            name: f.text({ minChars: 1, maxChars: 80, required: true }),
            short: f.text({ minChars: 1, maxChars: 40, required: true }),
            initials: f.text({ minChars: 1, maxChars: 3, required: true }),
            handle: f.text({ minChars: 3, maxChars: 20, format: 'handle', unique: { mode: 'global_ci', code: 'HANDLE_TAKEN' }, required: true }),
            bio: f.text({ maxChars: 240 }),
            // How the app's contact menu calls and mails them
            phone: f.text({ maxChars: 32 }),
            email: f.text({ maxChars: 254 }),
            is_agent: f.bool({ required: true }),
          },
        }),
        agents: collection({
          fields: {
            account: f.account({ required: true }),
            model: f.text({ minChars: 1, maxChars: 80, required: true }),
            system_prompt: f.text({ minChars: 1, maxChars: 2000, required: true }),
            tools: f.textList({ maxItems: 20, maxItemChars: 40 }),
            default_mode: f.enum('AgentMode', { required: true }),
            require_approval: f.bool({ required: true }),
            enabled: f.bool({ required: true }),
          },
        }),
      },
    }),

    // One conversation: a direct one between two people, a group, or a person's conversation with the agent
    chats: group({
      audience: 'Members',
      byRoot: true,
      rootCollection: 'chats',
      memberCap: 32,
      conditionalMemberCaps: [
        { when: { field: 'kind', eq: 'direct' }, max: 2 },
        { when: { field: 'kind', eq: 'agent' }, max: 1 },
      ],
      // Rooms start only through ops (`openAgentChat`, `startChat`), which write their first rows and members in
      // the same commit
      createRoot: { caller: 'Disabled' },
      collections: {
        chats: collection({
          fields: {
            kind: f.enum('ChatKind', { required: true }),
            title: f.text({ maxChars: 80 }),
            background: f.text({ maxChars: 40 }),
            created_by: f.account({ required: true }),
            created_at: f.int({ required: true, default: 'nowMs' }),
            last_ordinal: f.int({ min: 0, required: true }),
          },
        }),
        // A message under the key its sender's app gave it. A reply names the key it answers and its thread's
        // first message; an `event` message records a change to the conversation in `event` (JSON).
        messages: collection({
          fields: {
            sender: f.account({ required: true }),
            ordinal: f.int({ min: 1, required: true }),
            kind: f.enum('MessageKind', { required: true }),
            body: f.text({ maxChars: 4000, fts: true }),
            formatting: f.text({ maxLen: 8000 }),
            reply_to: f.text({ maxChars: 64 }),
            thread: f.text({ maxChars: 64 }),
            mentions: f.textList({ maxItems: 32, maxItemChars: 128 }),
            link: f.text({ maxLen: 4000 }),
            event: f.text({ maxLen: 1000 }),
            agent_run: f.text({ maxChars: 128 }),
            at: f.int({ required: true, default: 'nowMs' }),
          },
          orderBy: ['ordinal'],
          indexes: [['ordinal']],
        }),
        // Each member's receipts, under their account: how far their devices have received and they have seen
        // (seen only where they send read receipts). The ops that write them only raise them.
        memberStates: collection({
          fields: {
            delivered_ordinal: f.int({ min: 0, required: true }),
            seen_ordinal: f.int({ min: 0, required: true }),
            seen_at: f.int(),
          },
        }),
        // One reaction per person per message, under `<message>/<account>`
        reactions: collection({
          fields: {
            message: f.text({ minChars: 1, maxChars: 64, required: true }),
            account: f.account({ required: true }),
            kind: f.enum('ReactionKind', { required: true }),
            emoji: f.text({ minChars: 1, maxChars: 32 }),
            at: f.int({ required: true, default: 'nowMs' }),
          },
        }),
        // A poll, under its message's key
        polls: collection({
          fields: {
            question: f.text({ minChars: 1, maxChars: 200, required: true }),
            choices: f.textList({ maxItems: 12, maxItemChars: 80, required: true }),
            multiple: f.bool({ required: true }),
            closed: f.bool({ required: true }),
          },
        }),
        // A vote, under `<poll>/<account>` in a poll of one choice, or `<poll>/<account>/<choice>` in a poll of several
        votes: collection({
          fields: {
            poll: f.text({ minChars: 1, maxChars: 64, required: true }),
            account: f.account({ required: true }),
            choice: f.int({ min: 0, max: 11, required: true }),
            at: f.int({ required: true, default: 'nowMs' }),
          },
        }),
        // How the agent takes part, under `nova`: present once the agent is in the conversation
        agentConfig: collection({
          fields: {
            enabled: f.bool({ required: true }),
            mode: f.enum('AgentMode', { required: true }),
            instructions: f.text({ maxChars: 1000 }),
            require_approval: f.bool({ required: true }),
            updated_by: f.account({ required: true }),
            updated_at: f.int({ required: true, default: 'nowMs' }),
          },
        }),
        // One run of the agent, under `<trigger message>.run`
        agentRuns: collection({
          fields: {
            trigger_message: f.text({ minChars: 1, maxChars: 64, required: true }),
            requested_by: f.account({ required: true }),
            status: f.enum('RunStatus', { required: true }),
            model: f.text({ maxChars: 80 }),
            summary: f.text({ maxChars: 400 }),
            thinking: f.text({ maxChars: 4000 }),
            thinking_ms: f.int({ min: 0 }),
            reply_message: f.text({ maxChars: 64 }),
            error: f.text({ maxChars: 400 }),
            prompt_tokens: f.int({ min: 0 }),
            completion_tokens: f.int({ min: 0 }),
            reasoning_tokens: f.int({ min: 0 }),
            started_at: f.int({ required: true, default: 'nowMs' }),
            finished_at: f.int(),
            cancelled_by: f.account(),
          },
        }),
        // One step of a run, under `<run>/<position>`
        agentSteps: collection({
          fields: {
            run: f.text({ minChars: 1, maxChars: 128, required: true }),
            position: f.int({ min: 0, max: 49, required: true }),
            kind: f.enum('StepKind', { required: true }),
            tool: f.text({ maxChars: 80 }),
            label: f.text({ maxChars: 200 }),
            input: f.text({ maxLen: 4000 }),
            output: f.text({ maxLen: 4000 }),
            status: f.enum('StepStatus', { required: true }),
            decided_by: f.account(),
            decided_at: f.int(),
            at: f.int({ required: true, default: 'nowMs' }),
            finished_at: f.int(),
          },
        }),
        // A fact the agent keeps for the conversation, under its key, which every member can see and forget
        agentMemory: collection({
          fields: {
            value: f.text({ minChars: 1, maxChars: 1000, required: true }),
            updated_by: f.account({ required: true }),
            updated_at: f.int({ required: true, default: 'nowMs' }),
          },
        }),
        // A message the agent will send later, under its key, until it goes
        scheduled: collection({
          fields: {
            body: f.text({ minChars: 1, maxChars: 4000, required: true }),
            send_at: f.int({ required: true }),
          },
        }),
        // Live voice calls with Nova in its conversation, under the key the caller's app gave each. The app's WebRTC
        // offer waits here for the voice worker, which writes OpenAI's answer; both go when the call ends
        voiceCalls: collection({
          fields: {
            started_by: f.account({ required: true }),
            status: f.enum('VoiceCallStatus', { required: true }),
            offer: f.text({ maxChars: 20000 }),
            answer: f.text({ maxChars: 20000 }),
            error: f.text({ maxChars: 400 }),
            started_at: f.int({ required: true, default: 'nowMs' }),
            ended_at: f.int({ min: 0 }),
          },
        }),
        // The apps Nova built for the conversation (`studio/builder.mjs`), each its Contract program and the plan
        // Exact compiled from it, in base64, which a message's card runs; an app with TypeScript, its script, the
        // bytecode baked from it, in base64, and the bake's module receipt
        apps: collection({
          fields: {
            title: f.text({ minChars: 1, maxChars: 60, required: true }),
            program: f.text({ minChars: 1, maxChars: 16000, required: true }),
            plan: f.text({ minChars: 1, maxChars: 32000, required: true }),
            script: f.text({ maxChars: 8000 }),
            logic: f.text({ maxChars: 12000 }),
            receipt: f.text({ maxChars: 2000 }),
            made_at: f.int({ required: true, default: 'nowMs' }),
          },
          orderBy: ['made_at'],
          indexes: [['made_at']],
        }),
      },
    }),

    // Each person's own: their settings for each conversation, the messages they deleted, their drafts, and the
    // state of the cards they changed
    personal: group({
      audience: 'Account',
      collections: {
        // Under the conversation's id. Messages up to `cleared_through` are deleted for them, and
        // `restore_through` is the floor before the latest deletion.
        chatSettings: collection({
          fields: {
            pinned_at: f.int(),
            read_receipts: f.bool(),
            read_through: f.int({ min: 0 }),
            marked_unread: f.bool(),
            cleared_through: f.int({ min: 0 }),
            restore_through: f.int({ min: 0 }),
            deleted_at: f.int(),
          },
        }),
        // Under `<conversation>/<message>`
        hidden: collection({
          fields: {
            chat: f.text({ minChars: 1, maxChars: 128, required: true }),
            message: f.text({ minChars: 1, maxChars: 64, required: true }),
            at: f.int({ required: true, default: 'nowMs' }),
          },
        }),
        // Under the conversation's id
        drafts: collection({
          fields: {
            body: f.text({ maxChars: 4000 }),
            reply_key: f.text({ maxChars: 64 }),
            at: f.int({ required: true, default: 'nowMs' }),
          },
        }),
        // Under the card's key: what the person chose in it, as JSON
        cardStates: collection({
          fields: {
            value: f.text({ maxLen: 4000, required: true }),
            at: f.int({ required: true, default: 'nowMs' }),
          },
        }),
      },
    }),
  },
  queries: {
    // A conversation's last messages, newest first, for the agent
    recentMessages: defineQuery({
      audience: 'Service',
      readsGroups: ['chats'],
      plan: { collection: 'messages', orderBy: { field: 'ordinal', descending: true }, defaultLimit: 30, maxLimit: 50 },
    }),
    // A message's sender, text and mentions, for the workers that notify its members and preview its link
    messageText: defineQuery({
      audience: 'Service',
      readsGroups: ['chats'],
      params: { key: 'Text' },
      plan: { collection: 'messages', keyParam: 'key', single: true, selectFields: ['sender', 'body', 'mentions'] },
    }),
    // A voice call's offer and caller, which the voice worker sends to OpenAI
    voiceCall: defineQuery({
      audience: 'Service',
      readsGroups: ['chats'],
      params: { key: 'Text' },
      plan: { collection: 'voiceCalls', keyParam: 'key', single: true, selectFields: ['started_by', 'status', 'offer'] },
    }),
    // The conversation's newest app, whose program the agent revises
    lastApp: defineQuery({
      audience: 'Service',
      readsGroups: ['chats'],
      plan: { collection: 'apps', orderBy: { field: 'made_at', descending: true }, defaultLimit: 1, maxLimit: 1 },
    }),
    // A run's status, which the agent checks while it streams to stop when someone cancels
    runStatus: defineQuery({
      audience: 'Service',
      readsGroups: ['chats'],
      params: { run: 'Text' },
      plan: { collection: 'agentRuns', keyParam: 'run', single: true, selectFields: ['status'] },
    }),
    // A conversation's messages that match words, best first, for the agent's `search_messages` tool
    searchRoom: defineQuery({
      audience: 'Service',
      readsGroups: ['chats'],
      params: { q: 'Text' },
      plan: {
        collection: 'messages',
        filters: [{ fields: ['body'], op: 'WordsPrefix', param: 'q' }],
        orderBy: { rank: true },
        defaultLimit: 10,
        maxLimit: 20,
      },
    }),
    searchMessages: defineQuery({
      audience: 'Authenticated',
      readsGroups: ['chats'],
      params: { q: 'Text' },
      plan: {
        collection: 'messages',
        filters: [{ fields: ['body'], op: 'WordsPrefix', param: 'q' }],
        orderBy: { rank: true },
        defaultLimit: 50,
        maxLimit: 100,
        acrossReadablePartitions: true,
      },
    }),
  },
  customQueries: {
    // What the agent reads for a run, in one call: the conversation, the agent and how it takes part, the run and
    // its steps, the conversation's memory, polls and last 30 messages, and everyone's profiles
    agentContext: defineCustomQuery({
      audience: 'Service',
      readsGroups: ['chats', 'directory'],
      limits: { timeoutMs: 500, maxRowsScanned: 2000, maxDbCalls: 16 },
      sourceTs: `
        export default function agentContext(ctx: any) {
          const chat = String(ctx.params.chat ?? '');
          const run = String(ctx.params.run ?? '');
          const part = 'root:chats:' + chat;
          return {
            chat: ctx.db.get('chats', part, chat),
            agent: ctx.db.get('agents', 'everyone', '${NOVA}'),
            config: ctx.db.get('agentConfig', part, '${NOVA}'),
            run: ctx.db.get('agentRuns', part, run),
            steps: ctx.db.list('agentSteps', part, { prefix: run + '/', limit: 50 }),
            memory: ctx.db.list('agentMemory', part, { limit: 100 }),
            polls: ctx.db.list('polls', part, { limit: 20 }),
            recent: ctx.db.runQuery('recentMessages', { partition: part, limit: 30 }),
            profiles: ctx.db.list('profiles', 'everyone', { limit: 500 }),
          };
        }
      `,
    }),
  },
});

// People ------------------------------------------------------------------------------------------------------------

app.op('putProfile', {
  caller: 'ServiceOnly',
  params: { id: 'Text', name: 'Text', short: 'Text', initials: 'Text', handle: 'Text', bio: 'Text?', phone: 'Text?', email: 'Text?', isAgent: 'Bool' },
})
  .reads((r, p) => [r.row('profile', { collection: 'profiles', key: p.id })])
  .writes((w, { params }) => [
    w.put('profile', {
      name: params.name,
      short: params.short,
      initials: params.initials,
      handle: params.handle,
      bio: params.bio,
      phone: params.phone,
      email: params.email,
      is_agent: params.isAgent,
    }),
  ])
  .build();

app.op('putAgent', {
  caller: 'ServiceOnly',
  params: { handle: 'Text', model: 'Text', systemPrompt: 'Text', tools: 'TextList', requireApproval: 'Bool', enabled: 'Bool' },
})
  .reads((r, p) => [r.row('agent', { collection: 'agents', key: p.handle })])
  .writes((w, { params }) => [
    w.put('agent', {
      account: AGENT,
      model: params.model,
      system_prompt: params.systemPrompt,
      tools: params.tools,
      default_mode: 'mention',
      require_approval: params.requireApproval,
      enabled: params.enabled,
    }),
  ])
  .build();

// Conversations -------------------------------------------------------------------------------------------------------

// A person's conversation with the agent, under `nova-<account>`, so that opening it again finds it
app.op('openAgentChat', { partitions: 1, caller: 'Readers', params: {} })
  .reads(r => [
    r.newRoot('chat', { partition: 0, group: 'chats', collection: 'chats' }),
    r.freshRow('config', { partition: 0, collection: 'agentConfig', key: NOVA }),
  ])
  .guards((ex, { actor }) => [[ex.eq(ex.partitionRootId(0), ex.concat('nova-', actor)), 'NOT_YOUR_AGENT_CHAT']])
  .writes((w, { actor, nowMs }) => [
    w.put('chat', { kind: 'agent', created_by: actor, created_at: nowMs, last_ordinal: 0 }),
    w.put('config', { enabled: true, mode: 'always', require_approval: false, updated_by: actor, updated_at: nowMs }),
  ])
  .build();

// Sends a text under the key the sender's app gave it; a key the conversation already has refuses. When the
// agent is in the conversation and enabled, the send starts its run in the same commit: always in `always` mode,
// and when the text addresses it (`askAgent`) unless it is `off`.
app.op('send', {
  partitions: 1,
  caller: 'Readers',
  sharedWrite: true,
  params: {
    key: 'Text',
    body: 'Text',
    formatting: 'Text?',
    replyTo: 'Text?',
    thread: 'Text?',
    mentions: 'TextList?',
    askAgent: 'Bool',
    hasLink: 'Bool',
  },
})
  .reads((r, p) => [
    r.root('chat', { collection: 'chats' }),
    r.row('message', { collection: 'messages', key: p.key, mustBeAbsent: 'KEY_TAKEN' }),
    r.row('config', { collection: 'agentConfig', key: NOVA }),
    r.row('run', { collection: 'agentRuns', key: e.concat(p.key, '.run'), mustBeAbsent: 'KEY_TAKEN' }),
  ])
  .let((ex, { rows, params }) => ({
    ordinal: rows.chat.last_ordinal.add(1),
    ref: ex.concat(ex.partitionRootId(0), '/', params.key),
    runs: ex.and(
      rows.config.exists(),
      ex.eq(rows.config.enabled, true),
      ex.or(ex.eq(rows.config.mode, 'always'), ex.and(params.askAgent, ex.ne(rows.config.mode, 'off'))),
    ),
  }))
  .guards((ex, { params }) => [[ex.gt(ex.charLen(params.body), 0), 'EMPTY']])
  .writes((w, { params, actor, nowMs, lets }) => [
    w.put('message', {
      sender: actor,
      ordinal: lets.ordinal,
      kind: 'text',
      body: params.body,
      formatting: params.formatting,
      reply_to: params.replyTo,
      thread: params.thread,
      mentions: params.mentions,
      at: nowMs,
    }),
    w.set('chat', { last_ordinal: lets.ordinal }),
    w.putIf(lets.runs, 'run', {
      trigger_message: params.key,
      requested_by: actor,
      status: 'queued',
      started_at: nowMs,
    }),
  ])
  .effects((ef, { params, ex, lets }) => [
    ef.emitIf(lets.runs, 'agent.run', { dedupeKey: lets.ref, payload: { chat: ex.partitionRootId(0), run: ex.concat(params.key, '.run'), mode: 'start' } }),
    ef.emitIf(params.hasLink, 'chat.unfurl', { dedupeKey: lets.ref, payload: { chat: ex.partitionRootId(0), key: params.key } }),
    ef.emit('chat.notify', { dedupeKey: lets.ref, payload: { chat: ex.partitionRootId(0), key: params.key } }),
  ])
  .build();

// Writes a message as it was sent at `at`, for seeding and importing history: in the order it was sent, as each
// takes the next ordinal. It notifies no one and starts no run.
app.op('importMessage', {
  partitions: 1,
  caller: 'ServiceOnly',
  params: { key: 'Text', sender: 'Text', body: 'Text', formatting: 'Text?', mentions: 'TextList?', at: 'Int' },
})
  .reads((r, p) => [
    r.root('chat', { collection: 'chats' }),
    r.row('message', { collection: 'messages', key: p.key, mustBeAbsent: 'KEY_TAKEN' }),
  ])
  .let((_, { rows }) => ({ ordinal: rows.chat.last_ordinal.add(1) }))
  .writes((w, { params, lets }) => [
    w.put('message', { sender: params.sender, ordinal: lets.ordinal, kind: 'text', body: params.body, formatting: params.formatting, mentions: params.mentions, at: params.at }),
    w.set('chat', { last_ordinal: lets.ordinal }),
  ])
  .build();

// Starts a conversation with its owner and first other member; the owner grants the rest, as only a room's owner or
// admins may
app.op('startChat', {
  partitions: 1,
  caller: 'ServiceOnly',
  params: { kind: { type: 'Enum', enum: 'ChatKind' }, title: 'Text?', background: 'Text?', owner: 'Text', other: 'Text?' },
})
  .reads(r => [r.newRoot('chat', { partition: 0, group: 'chats', collection: 'chats' })])
  .writes((w, { params, nowMs, ex }) => [
    w.put('chat', { kind: params.kind, title: params.title, background: params.background, created_by: params.owner, created_at: nowMs, last_ordinal: 0 }),
    w.grantInitialMember(0, params.owner, 'Owner'),
    w.grantInitialMember({ partition: 0, account: params.other, role: 'Member', when: params.other.isNotNull() }),
  ])
  .build();

// Adds the agent to a group, saying so in the conversation
app.op('addAgent', { partitions: 1, caller: 'Readers', sharedWrite: true, params: { key: 'Text' } })
  .reads((r, p) => [
    r.root('chat', { collection: 'chats' }),
    r.row('message', { collection: 'messages', key: p.key, mustBeAbsent: 'KEY_TAKEN' }),
    r.row('config', { collection: 'agentConfig', key: NOVA, mustBeAbsent: 'ALREADY_MEMBER' }),
  ])
  .let((_, { rows }) => ({ ordinal: rows.chat.last_ordinal.add(1) }))
  .guards((ex, { rows }) => [[ex.eq(rows.chat.kind, 'group'), 'NOT_A_GROUP']])
  .writes((w, { actor, nowMs, lets }) => [
    w.put('config', { enabled: true, mode: 'mention', require_approval: false, updated_by: actor, updated_at: nowMs }),
    w.put('message', { sender: actor, ordinal: lets.ordinal, kind: 'event', event: `{"type":"added","account":"${AGENT}"}`, at: nowMs }),
    w.set('chat', { last_ordinal: lets.ordinal }),
  ])
  .build();

// Receipts ------------------------------------------------------------------------------------------------------------

// Raises how far the caller's devices have received the conversation
app.op('markReceived', { partitions: 1, caller: 'Readers', params: { through: 'Int' } })
  .reads(r => [
    r.root('chat', { collection: 'chats' }),
    r.row('me', { collection: 'memberStates', key: e.actor }),
  ])
  .guards((ex, { rows, params }) => [[ex.le(params.through, rows.chat.last_ordinal), 'PAST_LAST_MESSAGE']])
  .writes((w, { rows, params, ex }) => [
    w.put('me', {
      delivered_ordinal: ex.if(ex.gt(params.through, ex.coalesce(rows.me.delivered_ordinal, 0)), params.through, ex.coalesce(rows.me.delivered_ordinal, 0)),
      seen_ordinal: ex.coalesce(rows.me.seen_ordinal, 0),
      seen_at: rows.me.seen_at,
    }),
  ])
  .build();

// Raises how far the caller has seen the conversation, which its other members see as a read receipt; the app
// calls it only where the caller sends read receipts
app.op('markSeen', { partitions: 1, caller: 'Readers', params: { through: 'Int' } })
  .reads(r => [
    r.root('chat', { collection: 'chats' }),
    r.row('me', { collection: 'memberStates', key: e.actor }),
  ])
  .let((ex, { rows }) => ({ delivered: ex.coalesce(rows.me.delivered_ordinal, 0), seen: ex.coalesce(rows.me.seen_ordinal, 0) }))
  .guards((ex, { rows, params }) => [[ex.le(params.through, rows.chat.last_ordinal), 'PAST_LAST_MESSAGE']])
  .writes((w, { params, nowMs, ex, lets }) => [
    w.put('me', {
      delivered_ordinal: ex.if(ex.gt(params.through, lets.delivered), params.through, lets.delivered),
      seen_ordinal: ex.if(ex.gt(params.through, lets.seen), params.through, lets.seen),
      seen_at: nowMs,
    }),
  ])
  .build();

// Raises how far the agent has received and seen a conversation, as `markSeen` does for a member: the agent is not a
// member of its rooms, so its receipts are kept here, under its account, when a message starts its run
app.op('agentSeen', { partitions: 1, caller: 'ServiceOnly', params: { through: 'Int' } })
  .reads(r => [
    r.root('chat', { collection: 'chats' }),
    r.row('agent', { collection: 'memberStates', key: AGENT }),
  ])
  .let((ex, { rows }) => ({ delivered: ex.coalesce(rows.agent.delivered_ordinal, 0), seen: ex.coalesce(rows.agent.seen_ordinal, 0) }))
  .guards((ex, { rows, params }) => [[ex.le(params.through, rows.chat.last_ordinal), 'PAST_LAST_MESSAGE']])
  .writes((w, { params, nowMs, ex, lets }) => [
    w.put('agent', {
      delivered_ordinal: ex.if(ex.gt(params.through, lets.delivered), params.through, lets.delivered),
      seen_ordinal: ex.if(ex.gt(params.through, lets.seen), params.through, lets.seen),
      seen_at: nowMs,
    }),
  ])
  .build();

// Raises how far the caller has read a conversation, in their own settings, and clears its marked unread
app.op('markRead', { caller: 'Readers', params: { chat: 'Text', through: 'Int' } })
  .reads((r, p) => [r.row('settings', { collection: 'chatSettings', key: p.chat })])
  .let((ex, { rows }) => ({ read: ex.coalesce(rows.settings.read_through, 0) }))
  .writes((w, { rows, params, ex, lets }) => [
    w.put('settings', {
      pinned_at: rows.settings.pinned_at,
      read_receipts: rows.settings.read_receipts,
      read_through: ex.if(ex.gt(params.through, lets.read), params.through, lets.read),
      marked_unread: false,
      cleared_through: rows.settings.cleared_through,
      restore_through: rows.settings.restore_through,
      deleted_at: rows.settings.deleted_at,
    }),
  ])
  .build();

// Deletes a conversation's messages up to `upTo` for the caller alone and unpins it, keeping the earlier floor in
// `restore_through`
app.op('deleteConversation', { caller: 'Readers', params: { chat: 'Text', upTo: 'Int' } })
  .reads((r, p) => [r.row('settings', { collection: 'chatSettings', key: p.chat })])
  .let((ex, { rows }) => ({ floor: ex.coalesce(rows.settings.cleared_through, 0) }))
  .writes((w, { rows, params, nowMs, ex, lets }) => [
    w.putIf(ex.gt(params.upTo, lets.floor), 'settings', {
      pinned_at: null,
      read_receipts: rows.settings.read_receipts,
      read_through: rows.settings.read_through,
      marked_unread: rows.settings.marked_unread,
      cleared_through: params.upTo,
      restore_through: lets.floor,
      deleted_at: nowMs,
    }),
  ])
  .build();

// Deletes one message for the caller alone
app.op('hideMessage', { caller: 'Readers', params: { chat: 'Text', message: 'Text' } })
  .reads((r, p) => [r.row('hidden', { collection: 'hidden', key: e.concat(p.chat, '/', p.message) })])
  .writes((w, { params, nowMs }) => [w.putIfAbsent('hidden', { chat: params.chat, message: params.message, at: nowMs })])
  .build();

// Keeps the caller's unsent text for a conversation, and the message it replies to
app.op('saveDraft', { caller: 'Readers', params: { chat: 'Text', body: 'Text?', replyKey: 'Text?' } })
  .reads((r, p) => [r.row('draft', { collection: 'drafts', key: p.chat })])
  .writes((w, { params, nowMs }) => [w.put('draft', { body: params.body, reply_key: params.replyKey, at: nowMs })])
  .build();

// Keeps what the caller chose in a card, as JSON
app.op('saveCardState', { caller: 'Readers', params: { key: 'Text', value: 'Text' } })
  .reads((r, p) => [r.row('card', { collection: 'cardStates', key: p.key })])
  .writes((w, { params, nowMs }) => [w.put('card', { value: params.value, at: nowMs })])
  .build();

// Reactions and polls -------------------------------------------------------------------------------------------------

app.op('react', {
  partitions: 1,
  caller: 'Readers',
  params: { message: 'Text', kind: { type: 'Enum', enum: 'ReactionKind' }, emoji: 'Text?' },
})
  .reads((r, p) => [
    r.row('message', { collection: 'messages', key: p.message, mustExist: 'NOT_FOUND' }),
    r.row('reaction', { collection: 'reactions', key: e.concat(p.message, '/', e.actor) }),
  ])
  .guards((ex, { params }) => [[ex.eq(ex.eq(params.kind, 'emoji'), params.emoji.isNotNull()), 'REACTION']])
  .writes((w, { params, actor, nowMs }) => [
    w.put('reaction', { message: params.message, account: actor, kind: params.kind, emoji: params.emoji, at: nowMs }),
  ])
  .build();

app.op('unreact', { partitions: 1, caller: 'Readers', params: { message: 'Text' } })
  .reads((r, p) => [r.row('reaction', { collection: 'reactions', key: e.concat(p.message, '/', e.actor) })])
  .writes(w => [w.removeIfPresent('reaction')])
  .build();

// Chooses or unchooses a choice: in a poll of one choice, choosing replaces the caller's earlier choice
app.op('vote', { partitions: 1, caller: 'Readers', params: { message: 'Text', choice: 'Int', on: 'Bool' } })
  .reads((r, p) => [r.row('poll', { collection: 'polls', key: p.message, mustExist: 'NOT_FOUND' })])
  .reads((r, p, rows) => [
    r.row('vote', {
      collection: 'votes',
      key: e.if(rows.poll.multiple, e.concat(p.message, '/', e.actor, '/', p.choice), e.concat(p.message, '/', e.actor)),
    }),
  ])
  .guards((ex, { rows, params }) => [
    [ex.not(rows.poll.closed), 'POLL_CLOSED'],
    [ex.between(params.choice, 0, 11), 'NO_SUCH_CHOICE'],
  ])
  .writes((w, { rows, params, actor, nowMs, ex }) => [
    w.putIf(params.on, 'vote', { poll: params.message, account: actor, choice: params.choice, at: nowMs }),
    w.removeIf(ex.and(ex.not(params.on), rows.vote.exists(), ex.eq(rows.vote.choice, params.choice)), 'vote'),
  ])
  .build();

// The agent: what people do ----------------------------------------------------------------------------------------------

app.op('configureAgent', {
  partitions: 1,
  caller: 'Readers',
  sharedWrite: true,
  params: { enabled: 'Bool', mode: { type: 'Enum', enum: 'AgentMode' }, instructions: 'Text?', requireApproval: 'Bool' },
})
  .reads(r => [r.row('config', { collection: 'agentConfig', key: NOVA, mustExist: 'NO_AGENT' })])
  .writes((w, { params, actor, nowMs }) => [
    w.put('config', { enabled: params.enabled, mode: params.mode, instructions: params.instructions, require_approval: params.requireApproval, updated_by: actor, updated_at: nowMs }),
  ])
  .build();

app.op('rememberFact', { partitions: 1, caller: 'ReadersOrService', sharedWrite: true, params: { key: 'Text', value: 'Text' } })
  .reads((r, p) => [r.row('fact', { collection: 'agentMemory', key: p.key })])
  .writes((w, { params, actor, nowMs }) => [w.put('fact', { value: params.value, updated_by: actor, updated_at: nowMs })])
  .build();

app.op('forgetFact', { partitions: 1, caller: 'ReadersOrService', sharedWrite: true, params: { key: 'Text' } })
  .reads((r, p) => [r.row('fact', { collection: 'agentMemory', key: p.key })])
  .writes(w => [w.removeIfPresent('fact')])
  .build();

// Cancels a run that has not ended; the agent checks between steps and stops
app.op('cancelAgentRun', { partitions: 1, caller: 'Readers', sharedWrite: true, params: { run: 'Text' } })
  .reads((r, p) => [r.row('run', { collection: 'agentRuns', key: p.run, mustExist: 'NOT_FOUND' })])
  .let((ex, { rows }) => ({
    ended: ex.or(ex.eq(rows.run.status, 'completed'), ex.eq(rows.run.status, 'cancelled'), ex.eq(rows.run.status, 'failed')),
  }))
  .writes((w, { actor, nowMs, ex, lets }) => [
    w.setIf(ex.not(lets.ended), 'run', { status: 'cancelled', cancelled_by: actor, finished_at: nowMs }),
  ])
  .build();

// Approves or declines a step waiting for a person, and resumes the run. The effect's payload carries an empty
// reason rather than null: Snapback 6 refuses an op whose effect payload holds a null (`BAD_OP_ARGS`,
// expo/snapback6#2).
app.op('decideAgentStep', { partitions: 1, caller: 'Readers', sharedWrite: true, params: { step: 'Text', approved: 'Bool', reason: 'Text?' } })
  .reads((r, p) => [r.row('step', { collection: 'agentSteps', key: p.step, mustExist: 'NOT_FOUND' })])
  .reads((r, _p, rows) => [r.row('run', { collection: 'agentRuns', key: rows.step.run, mustExist: 'NOT_FOUND' })])
  .guards((ex, { rows }) => [
    [ex.and(ex.eq(rows.step.kind, 'approval'), ex.eq(rows.step.status, 'waiting')), 'NOT_WAITING'],
    [ex.eq(rows.run.status, 'awaiting_approval'), 'RUN_NOT_WAITING'],
  ])
  .writes((w, { params, actor, nowMs, ex }) => [
    w.set('step', { status: ex.if(params.approved, ex.enum('StepStatus', 'approved'), ex.enum('StepStatus', 'denied')), decided_by: actor, decided_at: nowMs, finished_at: nowMs }),
    w.set('run', { status: ex.if(params.approved, ex.enum('RunStatus', 'tool_use'), ex.enum('RunStatus', 'responding')) }),
  ])
  .effects((ef, { rows, params, ex }) => [
    ef.emit('agent.run', {
      dedupeKey: ex.concat(ex.partitionRootId(0), '/', params.step),
      payload: { chat: ex.partitionRootId(0), run: rows.step.run, step: params.step, mode: 'resume', approved: params.approved, reason: ex.coalesce(params.reason, '') },
    }),
  ])
  .build();

// The agent: what it does -------------------------------------------------------------------------------------------------

app.op('updateAgentRun', {
  partitions: 1,
  caller: 'ServiceOnly',
  params: {
    run: 'Text',
    status: { type: 'Enum', enum: 'RunStatus' },
    summary: 'Text?',
    model: 'Text?',
    thinking: 'Text?',
    thinkingMs: 'Int?',
    error: 'Text?',
    promptTokens: 'Int?',
    completionTokens: 'Int?',
    reasoningTokens: 'Int?',
  },
})
  .reads((r, p) => [r.row('run', { collection: 'agentRuns', key: p.run, mustExist: 'NOT_FOUND' })])
  .guards((ex, { rows }) => [[ex.ne(rows.run.status, 'cancelled'), 'RUN_CANCELLED']])
  .writes((w, { rows, params, nowMs, ex }) => [
    w.set('run', {
      status: params.status,
      summary: params.summary,
      model: ex.coalesce(params.model, rows.run.model),
      thinking: ex.coalesce(params.thinking, rows.run.thinking),
      thinking_ms: ex.coalesce(params.thinkingMs, rows.run.thinking_ms),
      error: params.error,
      prompt_tokens: ex.coalesce(params.promptTokens, rows.run.prompt_tokens),
      completion_tokens: ex.coalesce(params.completionTokens, rows.run.completion_tokens),
      reasoning_tokens: ex.coalesce(params.reasoningTokens, rows.run.reasoning_tokens),
      finished_at: ex.if(ex.or(ex.eq(params.status, 'completed'), ex.eq(params.status, 'failed')), nowMs, rows.run.finished_at),
    }),
  ])
  .build();

// Records a run's step under `<run>/<position>`, or updates it until a person has decided it
app.op('recordAgentStep', {
  partitions: 1,
  caller: 'ServiceOnly',
  params: {
    run: 'Text',
    position: 'Int',
    kind: { type: 'Enum', enum: 'StepKind' },
    tool: 'Text?',
    label: 'Text?',
    input: 'Text?',
    output: 'Text?',
    status: { type: 'Enum', enum: 'StepStatus' },
  },
})
  .reads((r, p) => [
    r.row('run', { collection: 'agentRuns', key: p.run, mustExist: 'NOT_FOUND' }),
    r.row('step', { collection: 'agentSteps', key: e.concat(p.run, '/', p.position) }),
  ])
  .let((ex, { params }) => ({
    done: ex.or(ex.eq(params.status, 'succeeded'), ex.eq(params.status, 'failed'), ex.eq(params.status, 'approved'), ex.eq(params.status, 'denied')),
  }))
  .guards((ex, { rows }) => [
    [ex.ne(rows.run.status, 'cancelled'), 'RUN_CANCELLED'],
    [ex.ne(rows.step.status, 'approved'), 'STEP_DECIDED'],
    [ex.ne(rows.step.status, 'denied'), 'STEP_DECIDED'],
  ])
  .writes((w, { rows, params, nowMs, ex, lets }) => [
    w.put('step', {
      run: params.run,
      position: params.position,
      kind: params.kind,
      tool: ex.coalesce(params.tool, rows.step.tool),
      label: ex.coalesce(params.label, rows.step.label),
      input: ex.coalesce(params.input, rows.step.input),
      output: ex.coalesce(params.output, rows.step.output),
      status: params.status,
      decided_by: rows.step.decided_by,
      decided_at: rows.step.decided_at,
      at: ex.coalesce(rows.step.at, nowMs),
      finished_at: ex.if(lets.done, nowMs, rows.step.finished_at),
    }),
  ])
  .build();

// Pauses a run for a person's approval: records the waiting step and sets the run waiting in one commit, so no one
// sees a step to approve on a run that is not yet waiting for it
app.op('awaitApproval', {
  partitions: 1,
  caller: 'ServiceOnly',
  params: {
    run: 'Text',
    position: 'Int',
    tool: 'Text',
    label: 'Text',
    input: 'Text?',
    thinking: 'Text?',
    thinkingMs: 'Int?',
    promptTokens: 'Int?',
    completionTokens: 'Int?',
    reasoningTokens: 'Int?',
  },
})
  .reads((r, p) => [
    r.row('run', { collection: 'agentRuns', key: p.run, mustExist: 'NOT_FOUND' }),
    r.row('step', { collection: 'agentSteps', key: e.concat(p.run, '/', p.position), mustBeAbsent: 'STEP_TAKEN' }),
  ])
  .guards((ex, { rows }) => [[ex.ne(rows.run.status, 'cancelled'), 'RUN_CANCELLED']])
  .writes((w, { rows, params, nowMs, ex }) => [
    w.put('step', { run: params.run, position: params.position, kind: 'approval', tool: params.tool, label: params.label, input: params.input, status: 'waiting', at: nowMs }),
    w.set('run', {
      status: 'awaiting_approval',
      summary: ex.concat('Waiting for approval: ', params.label),
      thinking: ex.coalesce(params.thinking, rows.run.thinking),
      thinking_ms: ex.coalesce(params.thinkingMs, rows.run.thinking_ms),
      prompt_tokens: ex.coalesce(params.promptTokens, rows.run.prompt_tokens),
      completion_tokens: ex.coalesce(params.completionTokens, rows.run.completion_tokens),
      reasoning_tokens: ex.coalesce(params.reasoningTokens, rows.run.reasoning_tokens),
    }),
  ])
  .build();

// Posts the agent's reply and completes its run in one commit. The agent calls it with `clearStream` naming the
// run's stream, so the stream hands over to this message.
app.op('agentReply', {
  partitions: 1,
  caller: 'ServiceOnly',
  params: {
    run: 'Text',
    key: 'Text',
    body: 'Text',
    formatting: 'Text?',
    replyTo: 'Text?',
    thread: 'Text?',
    hasLink: 'Bool',
    thinking: 'Text?',
    thinkingMs: 'Int?',
    promptTokens: 'Int?',
    completionTokens: 'Int?',
    reasoningTokens: 'Int?',
  },
})
  .reads((r, p) => [
    r.root('chat', { collection: 'chats' }),
    r.row('run', { collection: 'agentRuns', key: p.run, mustExist: 'NOT_FOUND' }),
    r.row('message', { collection: 'messages', key: p.key, mustBeAbsent: 'KEY_TAKEN' }),
  ])
  .let((ex, { rows, params }) => ({
    ordinal: rows.chat.last_ordinal.add(1),
    ref: ex.concat(ex.partitionRootId(0), '/', params.key),
  }))
  .guards((ex, { rows }) => [[ex.ne(rows.run.status, 'cancelled'), 'RUN_CANCELLED']])
  .writes((w, { rows, params, nowMs, ex, lets }) => [
    w.put('message', {
      sender: AGENT,
      ordinal: lets.ordinal,
      kind: 'text',
      body: params.body,
      formatting: params.formatting,
      reply_to: params.replyTo,
      thread: params.thread,
      agent_run: params.run,
      at: nowMs,
    }),
    w.set('chat', { last_ordinal: lets.ordinal }),
    w.set('run', {
      status: 'completed',
      summary: null,
      thinking: ex.coalesce(params.thinking, rows.run.thinking),
      thinking_ms: ex.coalesce(params.thinkingMs, rows.run.thinking_ms),
      reply_message: params.key,
      prompt_tokens: ex.coalesce(params.promptTokens, rows.run.prompt_tokens),
      completion_tokens: ex.coalesce(params.completionTokens, rows.run.completion_tokens),
      reasoning_tokens: ex.coalesce(params.reasoningTokens, rows.run.reasoning_tokens),
      finished_at: nowMs,
    }),
  ])
  .effects((ef, { params, ex, lets }) => [
    ef.emitIf(params.hasLink, 'chat.unfurl', { dedupeKey: lets.ref, payload: { chat: ex.partitionRootId(0), key: params.key } }),
    ef.emit('chat.notify', { dedupeKey: lets.ref, payload: { chat: ex.partitionRootId(0), key: params.key } }),
  ])
  .build();

// Posts a poll the agent made, with its question as the message's text
app.op('agentPoll', {
  partitions: 1,
  caller: 'ServiceOnly',
  params: { key: 'Text', question: 'Text', choices: 'TextList', multiple: 'Bool', run: 'Text?' },
})
  .reads((r, p) => [
    r.root('chat', { collection: 'chats' }),
    r.row('message', { collection: 'messages', key: p.key, mustBeAbsent: 'KEY_TAKEN' }),
    r.row('poll', { collection: 'polls', key: p.key, mustBeAbsent: 'KEY_TAKEN' }),
  ])
  .let((_, { rows }) => ({ ordinal: rows.chat.last_ordinal.add(1) }))
  .writes((w, { params, nowMs, lets }) => [
    w.put('message', { sender: AGENT, ordinal: lets.ordinal, kind: 'poll', body: params.question, agent_run: params.run, at: nowMs }),
    w.put('poll', { question: params.question, choices: params.choices, multiple: params.multiple, closed: false }),
    w.set('chat', { last_ordinal: lets.ordinal }),
  ])
  .build();

// Holds a message the agent will send after `delayMs`; the agent sends it when the delayed effect comes due
app.op('agentSchedule', { partitions: 1, caller: 'ServiceOnly', params: { key: 'Text', body: 'Text', delayMs: 'Int' } })
  .reads((r, p) => [
    r.row('scheduled', { collection: 'scheduled', key: p.key, mustBeAbsent: 'KEY_TAKEN' }),
    r.row('message', { collection: 'messages', key: p.key, mustBeAbsent: 'KEY_TAKEN' }),
  ])
  .guards((ex, { params }) => [[ex.between(params.delayMs, 1000, 7 * 24 * 3600 * 1000), 'DELAY']])
  .writes((w, { params, nowMs }) => [w.put('scheduled', { body: params.body, send_at: nowMs.add(params.delayMs) })])
  .effects((ef, { params, ex }) => [
    ef.emitDelayed('agent.scheduled', {
      dedupeKey: ex.concat(ex.partitionRootId(0), '/', params.key),
      payload: { chat: ex.partitionRootId(0), key: params.key },
      delayMs: params.delayMs,
    }),
  ])
  .build();

// Sends a held message whose time has come
app.op('sendScheduled', { partitions: 1, caller: 'ServiceOnly', params: { key: 'Text' } })
  .reads((r, p) => [
    r.root('chat', { collection: 'chats' }),
    r.row('scheduled', { collection: 'scheduled', key: p.key, mustExist: 'NOT_FOUND' }),
    r.row('message', { collection: 'messages', key: p.key, mustBeAbsent: 'KEY_TAKEN' }),
  ])
  .let((_, { rows }) => ({ ordinal: rows.chat.last_ordinal.add(1) }))
  .writes((w, { rows, nowMs, lets }) => [
    w.put('message', { sender: AGENT, ordinal: lets.ordinal, kind: 'text', body: rows.scheduled.body, at: nowMs }),
    w.set('chat', { last_ordinal: lets.ordinal }),
    w.remove('scheduled'),
  ])
  .build();

// The agent's own reaction to a message, under `<message>/${AGENT}`
app.op('agentReact', {
  partitions: 1,
  caller: 'ServiceOnly',
  params: { message: 'Text', kind: { type: 'Enum', enum: 'ReactionKind' }, emoji: 'Text?' },
})
  .reads((r, p) => [
    r.row('message', { collection: 'messages', key: p.message, mustExist: 'NOT_FOUND' }),
    r.row('reaction', { collection: 'reactions', key: e.concat(p.message, '/', AGENT) }),
  ])
  .guards((ex, { params }) => [[ex.eq(ex.eq(params.kind, 'emoji'), params.emoji.isNotNull()), 'REACTION']])
  .writes((w, { params, nowMs }) => [
    w.put('reaction', { message: params.message, account: AGENT, kind: params.kind, emoji: params.emoji, at: nowMs }),
  ])
  .build();

// Attaches a link's preview, as JSON, to a message that has none
app.op('attachPreview', { partitions: 1, caller: 'ServiceOnly', params: { key: 'Text', preview: 'Text' } })
  .reads((r, p) => [r.row('message', { collection: 'messages', key: p.key, mustExist: 'NOT_FOUND' })])
  .guards((_, { rows }) => [[rows.message.link.isNull(), 'HAS_PREVIEW']])
  .writes((w, { params }) => [w.set('message', { link: params.preview })])
  .build();

// Voice --------------------------------------------------------------------------------------------------------------------
//
// A call's audio runs between the caller's device and OpenAI. Snapback carries only its setup: the app's WebRTC offer
// and OpenAI's answer. The voice worker (`workers/voice.mjs`) holds the API key, joins each call from the server to
// write its transcript, and ends it.

// Calls Nova in the caller's own Nova conversation with the app's WebRTC offer, under the key the app gave the call
app.op('callNova', { partitions: 1, caller: 'Readers', params: { key: 'Text', offer: 'Text' } })
  .reads((r, p) => [r.row('call', { collection: 'voiceCalls', key: p.key, mustBeAbsent: 'KEY_TAKEN' })])
  .guards((ex, { actor, params }) => [
    [ex.eq(ex.partitionRootId(0), ex.concat('nova-', actor)), 'NOT_YOUR_AGENT_CHAT'],
    [ex.between(ex.charLen(params.offer), 1, 20000), 'OFFER_SIZE'],
  ])
  .writes((w, { params, actor, nowMs }) => [w.put('call', { started_by: actor, status: 'connecting', offer: params.offer, started_at: nowMs })])
  .effects((ef, { params, ex }) => [
    ef.emit('voice.call', { dedupeKey: ex.concat(ex.partitionRootId(0), '/', params.key), payload: { chat: ex.partitionRootId(0), key: params.key } }),
  ])
  .build();

// Hangs up the caller's own call: it ends here at once, and the voice worker ends it at OpenAI
app.op('endNovaCall', { partitions: 1, caller: 'Readers', params: { key: 'Text' } })
  .reads((r, p) => [r.row('call', { collection: 'voiceCalls', key: p.key, mustExist: 'NOT_FOUND' })])
  .guards((ex, { actor, rows }) => [
    [ex.eq(rows.call.started_by, actor), 'NOT_YOUR_CALL'],
    [ex.ne(rows.call.status, ex.enum('VoiceCallStatus', 'ended')), 'ENDED'],
    [ex.ne(rows.call.status, ex.enum('VoiceCallStatus', 'failed')), 'ENDED'],
  ])
  .writes((w, { nowMs }) => [w.set('call', { status: 'ended', offer: null, answer: null, ended_at: nowMs })])
  .effects((ef, { params, ex }) => [
    ef.emit('voice.end', { dedupeKey: ex.concat(ex.partitionRootId(0), '/', params.key, '/end'), payload: { chat: ex.partitionRootId(0), key: params.key } }),
  ])
  .build();

// OpenAI's answer to a connecting call
app.op('voiceAnswered', { partitions: 1, caller: 'ServiceOnly', params: { key: 'Text', answer: 'Text' } })
  .reads((r, p) => [r.row('call', { collection: 'voiceCalls', key: p.key, mustExist: 'NOT_FOUND' })])
  .guards((ex, { rows }) => [[ex.eq(rows.call.status, ex.enum('VoiceCallStatus', 'connecting')), 'NOT_CONNECTING']])
  .writes((w, { params }) => [w.set('call', { status: 'live', answer: params.answer, offer: null })])
  .build();

// A call that ended, or never connected, with the reason a person reads
app.op('voiceEnded', { partitions: 1, caller: 'ServiceOnly', params: { key: 'Text', failed: 'Bool', error: 'Text?' } })
  .reads((r, p) => [r.row('call', { collection: 'voiceCalls', key: p.key, mustExist: 'NOT_FOUND' })])
  .guards((ex, { rows }) => [
    [ex.ne(rows.call.status, ex.enum('VoiceCallStatus', 'ended')), 'ENDED'],
    [ex.ne(rows.call.status, ex.enum('VoiceCallStatus', 'failed')), 'ENDED'],
  ])
  .writes((w, { params, ex, nowMs }) => [
    w.set('call', {
      status: ex.if(params.failed, ex.enum('VoiceCallStatus', 'failed'), ex.enum('VoiceCallStatus', 'ended')),
      error: params.error,
      offer: null,
      answer: null,
      ended_at: nowMs,
    }),
  ])
  .build();

// Saves an app the agent built for the conversation, under the key its message's card names
app.op('saveApp', {
  partitions: 1,
  caller: 'ServiceOnly',
  params: { key: 'Text', title: 'Text', program: 'Text', plan: 'Text', script: 'Text', logic: 'Text', receipt: 'Text' },
})
  .reads((r, p) => [r.row('app', { collection: 'apps', key: p.key, mustBeAbsent: 'KEY_TAKEN' })])
  .guards((ex, { params }) => [
    [ex.between(ex.charLen(params.title), 1, 60), 'TITLE_SIZE'],
    [ex.between(ex.charLen(params.program), 1, 16000), 'PROGRAM_SIZE'],
    [ex.between(ex.charLen(params.plan), 1, 32000), 'PLAN_SIZE'],
    [ex.between(ex.charLen(params.script), 0, 8000), 'SCRIPT_SIZE'],
    [ex.between(ex.charLen(params.logic), 0, 12000), 'LOGIC_SIZE'],
    [ex.between(ex.charLen(params.receipt), 0, 2000), 'RECEIPT_SIZE'],
  ])
  .writes((w, { params, nowMs }) => [
    w.put('app', {
      title: params.title,
      program: params.program,
      plan: params.plan,
      script: params.script,
      logic: params.logic,
      receipt: params.receipt,
      made_at: nowMs,
    }),
  ])
  .build();

// Effects ----------------------------------------------------------------------------------------------------------------
//
// Each effect's payload names its conversation (`chat`) and the keys its worker's ops take, so the worker calls
// them as they are, and `snapback6 sim` delivers the effects to those ops.

// A run's callbacks are not idempotent: running the model again gives other text. The worker ends a redelivered run
// that has already ended and continues one that has not.
app.effectContract('agent.run', {
  callbacks: ['updateAgentRun', 'recordAgentStep', 'awaitApproval', 'agentReply', 'agentPoll', 'agentSchedule', 'agentReact'],
  idempotentCallbacks: false,
  maxAttempts: 3,
  leaseMs: 60_000,
  description: 'workers/agent.mjs runs the agent: a send starts a run, and a decision on a waiting step resumes it',
});
app.effectContract('agent.scheduled', {
  callbacks: ['sendScheduled'],
  description: 'workers/agent.mjs sends a message the agent held, when it comes due',
});
app.effectContract('chat.unfurl', {
  callbacks: ['attachPreview'],
  description: 'workers/unfurl.mjs fetches a link\'s preview and attaches it',
});
// A call's offer goes to OpenAI again only while the call is still connecting
app.effectContract('voice.call', {
  callbacks: ['voiceAnswered', 'voiceEnded'],
  idempotentCallbacks: false,
  maxAttempts: 2,
  leaseMs: 10_000,
  description: 'workers/voice.mjs sends the offer to OpenAI, answers with its answer and joins the call to write its transcript',
});
app.effectContract('voice.end', {
  callbacks: ['voiceEnded'],
  leaseMs: 5_000,
  description: 'workers/voice.mjs hangs up a call',
});
app.effectContract('chat.notify', {
  fireAndForget: true,
  description: 'workers/notify.mjs notifies the conversation\'s other members',
});

// A callback that only adds a message, under a key that must be absent, and raises `last_ordinal` from the room it
// reads in the same commit carries nothing it read earlier, so it cannot overwrite newer state
for (const op of ['agentReply', 'agentPoll', 'sendScheduled']) {
  app.suppressAudit({ code: 'SB6-A027', target: op, reason: 'adds a message under an absent key and raises last_ordinal from the row read in the same commit' });
}
app.suppressAudit({ code: 'SB6-A027', target: 'agentReact', reason: 'writes only the agent\'s own reaction key, which holds its latest reaction' });
app.suppressAudit({ code: 'SB6-A027', target: 'awaitApproval', reason: 'adds the waiting step under an absent key and sets the run from the row read in the same commit' });

// `schema.test.ts` drives these with what the simulator cannot make up: a room named for the caller, a step that
// waits for a person, and a held message's delay
app.expectUnreachableInSim('openAgentChat', 'its room id must be nova-<caller>; schema.test.ts covers it');
app.expectUnreachableInSim('callNova', 'its conversation must be nova-<caller>; schema.test.ts covers it');
for (const op of ['endNovaCall', 'voiceAnswered', 'voiceEnded']) {
  app.expectUnreachableInSim(op, 'needs a call, which only callNova starts; schema.test.ts covers it');
}
app.expectUnreachableInSim('decideAgentStep', 'needs a step the agent left waiting for approval; schema.test.ts covers it');
app.expectUnreachableInSim('agentSchedule', 'its effect comes due only after a delay of at least a second; schema.test.ts covers it');
app.expectUnreachableInSim('sendScheduled', 'comes due only after its delay of at least a second; schema.test.ts covers it');

export default app;
