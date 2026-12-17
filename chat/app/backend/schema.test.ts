// The server's rules (`schema.ts`), each op and read against a `snapback6 dev` of the pinned Snapback 6, emptied
// before each test. The agent's worker has its own tests (`agent.test.ts`).

import { describe, expect, test } from 'bun:test';
import { COMPILED_MANIFEST, EFFECTS, orThrow, partitions } from './generated';
import { AGENT } from './schema';
import { chat, people, synced, text, useDev, type Api } from './test/dev';

const harness = useDev();

describe('who may do what', () => {
  test('only the service may call the service\'s ops', async () => {
    const [sam] = await people(harness, 'sam');
    await chat(harness, 'room', 'group', 'sam');
    const serviceOps = ops().filter(op => op.caller_policy === 'ServiceOnly');
    expect(serviceOps.length).toBeGreaterThan(0);
    for (const op of serviceOps) {
      expect([op.name, await codeOf(sam, op, partitionFor(op, 'room', 'sam'))]).toEqual([op.name, 'FORBIDDEN']);
    }
  });

  test('only a conversation\'s members may act in it or read it', async () => {
    const [, priya] = await people(harness, 'sam', 'priya');
    await chat(harness, 'room', 'group', 'sam');
    const roomOps = ops().filter(op => op.caller_policy !== 'ServiceOnly' && groupOf(op) === 'chats' && !createsRoot(op));
    expect(roomOps.length).toBeGreaterThan(0);
    for (const op of roomOps) {
      expect([op.name, await codeOf(priya, op, partitions.chats('room'))]).toEqual([op.name, 'FORBIDDEN']);
    }
    await synced(priya, 'room');
    expect(priya.read.chats('room')).toEqual([]);
  });

  test('each person\'s own settings, deletions, drafts and cards are theirs alone, to read and to write', async () => {
    const [sam, alex] = await people(harness, 'sam', 'alex');
    orThrow(await sam.ops.markRead({ chat: 'room', through: 1 }));
    orThrow(await sam.ops.hideMessage({ chat: 'room', message: 'm1' }));
    orThrow(await sam.ops.saveDraft({ chat: 'room', body: 'Half a thought' }));
    orThrow(await sam.ops.saveCardState({ key: 'card-1', value: '{"checked":[0]}' }));
    await harness.dev.assertIsolated(alex.client, sam.client.accountId!, { collections: ['chatSettings', 'hidden', 'drafts', 'cardStates'] });
    const personalOps = ops().filter(op => groupOf(op) === 'personal');
    expect(personalOps.length).toBeGreaterThan(0);
    for (const op of personalOps) {
      expect([op.name, await codeOf(alex, op, { kind: 'Account', accountId: sam.client.accountId! })]).toEqual([op.name, 'FORBIDDEN']);
    }
  });

  test('rooms start only through ops, and a direct conversation or one with the agent cannot take more people', async () => {
    const [sam] = await people(harness, 'sam');
    expect((await sam.client.createRoot({ group: 'chats', rootId: 'mine' })).accepted).toBe(false);
    await chat(harness, 'direct-sam-alex', 'direct', 'sam', 'alex');
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    for (const room of ['direct-sam-alex', 'nova-sam']) {
      expect([room, (await sam.tryRoots.chats.grant(room, 'priya', 'member')).code]).toEqual([room, 'FULL']);
    }
  });
});

describe('the directory', () => {
  test('everyone sees people and agents, and a handle is one person\'s whatever its case', async () => {
    orThrow(await harness.service.ops.putProfile({ id: 'sam', name: 'Sam Rivera', short: 'Sam', initials: 'SR', handle: 'sam', isAgent: false }));
    orThrow(await harness.service.ops.putAgent({ handle: 'nova', model: 'local', systemPrompt: 'Be brief.', tools: ['remember'], requireApproval: false, enabled: true }));
    expect((await harness.service.ops.putProfile({ id: 'samuel', name: 'Samuel', short: 'Sam', initials: 'S', handle: 'SAM', isAgent: false })).code).toBe('HANDLE_TAKEN');
    const [alex] = await people(harness, 'alex');
    await alex.client.sync();
    expect(alex.read.profiles().map(p => [p._key, p.handle])).toEqual([['sam', 'sam']]);
    expect(alex.read.agents().map(a => [a._key, a.account, a.default_mode])).toEqual([['nova', 'service:agent', 'mention']]);
  });
});

describe('conversations and messages', () => {
  test('a person\'s conversation with the agent is theirs alone, under nova-<account>, with the agent always answering', async () => {
    const [sam, alex] = await people(harness, 'sam', 'alex');
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    expect((await sam.tryOps.openAgentChat({ rootId: 'nova-sam' })).code).toBe('EXISTS');
    expect((await alex.tryOps.openAgentChat({ rootId: 'nova-sam' })).ok).toBe(false);
    expect((await alex.tryOps.openAgentChat({ rootId: 'nova-priya' })).code).toBe('NOT_YOUR_AGENT_CHAT');
    expect((await harness.dev.service.getMembers(partitions.chats('nova-sam'))).map(m => [m.accountId, m.role])).toEqual([['sam', 'Owner']]);
    await synced(sam, 'nova-sam');
    expect(sam.read.chats('nova-sam').map(c => [c.kind, c.created_by, c.last_ordinal])).toEqual([['agent', 'sam', 0]]);
    expect(sam.read.agentConfig('nova-sam').map(c => [c._key, c.enabled, c.mode])).toEqual([['nova', true, 'always']]);
  });

  test('messages count up from 1 under the keys their senders\' apps give them, and keep what was sent', async () => {
    const [sam, alex] = await people(harness, 'sam', 'alex');
    await chat(harness, 'room', 'group', 'sam', 'alex');
    orThrow(await sam.ops.send('room', text('m1', 'Hi')));
    orThrow(await alex.ops.send('room', { ...text('m2', '@sam hi'), formatting: '{"version":1}', replyTo: 'm1', thread: 'm1', mentions: ['sam'] }));
    expect((await sam.tryOps.send('room', text('m1', 'again'))).code).toBe('KEY_TAKEN');
    expect((await sam.tryOps.send('room', text('m3', ''))).ok).toBe(false);

    await synced(sam, 'room');
    expect(sam.read.chats('room')[0]!.last_ordinal).toBe(2);
    expect(sam.read.messages('room').map(m => [m._key, m.ordinal, m.sender, m.kind, m.reply_to ?? null, m.thread ?? null, m.mentions ?? null, m.formatting ?? null]))
      .toEqual([['m1', 1, 'sam', 'text', null, null, null, null], ['m2', 2, 'alex', 'text', 'm1', 'm1', ['sam'], '{"version":1}']]);
  });

  test('every send notifies, a send with a link asks for its preview, and a send starts the agent\'s run only as its configuration says', async () => {
    const [sam] = await people(harness, 'sam');
    await chat(harness, 'room', 'group', 'sam');
    await chat(harness, 'direct', 'direct', 'sam', 'alex');
    orThrow(await sam.ops.send('room', { ...text('m1', '@nova there?'), askAgent: true }));
    expect((await sam.tryOps.addAgent('direct', { key: 'e0' })).code).toBe('NOT_A_GROUP');
    expect((await sam.tryOps.addAgent('room', { key: 'm1' })).code).toBe('KEY_TAKEN');
    orThrow(await sam.ops.addAgent('room', { key: 'e1' }));
    expect((await sam.tryOps.addAgent('room', { key: 'e2' })).code).toBe('ALREADY_MEMBER');
    const configs = [
      { key: 'm2', ask: false, config: null },
      { key: 'm3', ask: true, config: null },
      { key: 'm4', ask: false, config: { enabled: true, mode: 'always' as const } },
      { key: 'm5', ask: true, config: { enabled: true, mode: 'off' as const } },
      { key: 'm6', ask: true, config: { enabled: false, mode: 'mention' as const } },
    ];
    for (const { key, ask, config } of configs) {
      if (config) {
        orThrow(await sam.ops.configureAgent('room', { ...config, requireApproval: false }));
      }
      orThrow(await sam.ops.send('room', { ...text(key, `@nova ${key} https://example.com`), askAgent: ask, hasLink: key === 'm2' }));
    }
    expect(await effects(EFFECTS.AGENT_RUN)).toEqual([{ chat: 'room', run: 'm3.run', mode: 'start' }, { chat: 'room', run: 'm4.run', mode: 'start' }]);
    expect(await effects(EFFECTS.CHAT_UNFURL)).toEqual([{ chat: 'room', key: 'm2' }]);
    expect((await effects(EFFECTS.CHAT_NOTIFY)).map(p => (p as { key: string }).key)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
    await synced(sam, 'room');
    expect(sam.read.messages('room').filter(m => m.kind === 'event').map(m => [m._key, m.ordinal, m.event])).toEqual([['e1', 2, '{"type":"added","account":"service:agent"}']]);
    expect(sam.read.agentRuns('room').map(r => [r._key, r.status, r.trigger_message, r.requested_by])).toEqual([['m3.run', 'queued', 'm3', 'sam'], ['m4.run', 'queued', 'm4', 'sam']]);
  });
});

describe('receipts and each person\'s settings', () => {
  test('receipts only rise, as far as the last message, and seeing stamps when; the agent keeps its own', async () => {
    const [sam, alex] = await people(harness, 'sam', 'alex');
    await chat(harness, 'room', 'direct', 'sam', 'alex');
    orThrow(await sam.ops.send('room', text('m1', 'One')));
    orThrow(await sam.ops.send('room', text('m2', 'Two')));
    expect((await alex.tryOps.markReceived('room', { through: 3 })).code).toBe('PAST_LAST_MESSAGE');
    expect((await alex.tryOps.markSeen('room', { through: 3 })).code).toBe('PAST_LAST_MESSAGE');
    orThrow(await alex.ops.markReceived('room', { through: 1 }));
    orThrow(await alex.ops.markSeen('room', { through: 2 }));
    orThrow(await alex.ops.markReceived('room', { through: 1 }));
    orThrow(await alex.ops.markSeen('room', { through: 1 }));
    expect((await harness.service.ops.agentSeen('room', { through: 3 })).code).toBe('PAST_LAST_MESSAGE');
    orThrow(await harness.service.ops.agentSeen('room', { through: 2 }));
    orThrow(await harness.service.ops.agentSeen('room', { through: 1 }));
    await synced(sam, 'room');
    expect(sam.read.memberStates('room').map(s => [s._key, s.delivered_ordinal, s.seen_ordinal, typeof s.seen_at]).sort()).toEqual([['alex', 2, 2, 'number'], [AGENT, 2, 2, 'number']]);
  });

  test('reading only rises, and deleting a conversation raises its floor, unpins it and keeps the floor before', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam.ops.markRead({ chat: 'room', through: 4 }));
    orThrow(await sam.ops.markRead({ chat: 'room', through: 2 }));
    orThrow(await sam.ops.deleteConversation({ chat: 'room', upTo: 3 }));
    orThrow(await sam.ops.deleteConversation({ chat: 'room', upTo: 2 }));
    orThrow(await sam.ops.deleteConversation({ chat: 'room', upTo: 5 }));
    await sam.client.sync();
    const [settings] = sam.read.chatSettings();
    expect([settings!._key, settings!.read_through, settings!.marked_unread, settings!.cleared_through, settings!.restore_through, settings!.pinned_at ?? null, typeof settings!.deleted_at])
      .toEqual(['room', 4, false, 5, 3, null, 'number']);
  });

  test('a person deletes a message once, and keeps a draft and a card\'s state', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam.ops.hideMessage({ chat: 'room', message: 'm1' }));
    orThrow(await sam.ops.hideMessage({ chat: 'room', message: 'm1' }));
    orThrow(await sam.ops.saveDraft({ chat: 'room', body: 'Half a thought', replyKey: 'm1' }));
    orThrow(await sam.ops.saveCardState({ key: 'card-1', value: '{"checked":[0]}' }));
    await sam.client.sync();
    expect(sam.read.hidden().map(h => [h._key, h.chat, h.message])).toEqual([['room/m1', 'room', 'm1']]);
    expect(sam.read.drafts().map(d => [d._key, d.body, d.reply_key])).toEqual([['room', 'Half a thought', 'm1']]);
    expect(sam.read.cardStates().map(c => [c._key, c.value])).toEqual([['card-1', '{"checked":[0]}']]);
  });
});

describe('reactions and polls', () => {
  test('each person and the agent react once per message, and an emoji reaction names its emoji', async () => {
    const [sam, alex] = await people(harness, 'sam', 'alex');
    await chat(harness, 'room', 'direct', 'sam', 'alex');
    orThrow(await sam.ops.send('room', text('m1', 'Lunch?')));
    expect((await alex.tryOps.react('room', { message: 'm9', kind: 'love' })).code).toBe('NOT_FOUND');
    expect((await alex.tryOps.react('room', { message: 'm1', kind: 'emoji' })).code).toBe('REACTION');
    expect((await alex.tryOps.react('room', { message: 'm1', kind: 'love', emoji: '🌮' })).code).toBe('REACTION');
    expect((await harness.service.ops.agentReact('room', { message: 'm1', kind: 'emoji' })).code).toBe('REACTION');
    expect((await harness.service.ops.agentReact('room', { message: 'm9', kind: 'like' })).code).toBe('NOT_FOUND');
    orThrow(await alex.ops.react('room', { message: 'm1', kind: 'love' }));
    orThrow(await alex.ops.react('room', { message: 'm1', kind: 'emoji', emoji: '🌮' }));
    orThrow(await sam.ops.react('room', { message: 'm1', kind: 'like' }));
    orThrow(await sam.ops.unreact('room', { message: 'm1' }));
    orThrow(await sam.ops.unreact('room', { message: 'm1' }));
    orThrow(await harness.service.ops.agentReact('room', { message: 'm1', kind: 'laugh' }));
    await synced(sam, 'room');
    expect(sam.read.reactions('room').map(r => [r._key, r.account, r.kind, r.emoji ?? null]).sort())
      .toEqual([['m1/alex', 'alex', 'emoji', '🌮'], ['m1/service:agent', 'service:agent', 'laugh', null]]);
  });

  test('a poll of one choice keeps one vote each, and a poll of several keeps each choice', async () => {
    const [sam, alex] = await people(harness, 'sam', 'alex');
    await chat(harness, 'room', 'group', 'sam', 'alex');
    orThrow(await harness.service.ops.agentPoll('room', { key: 'p1', question: 'Lunch?', choices: ['Tacos', 'Ramen'], multiple: false }));
    orThrow(await harness.service.ops.agentPoll('room', { key: 'p2', question: 'Which days?', choices: ['Sat', 'Sun'], multiple: true }));
    expect((await harness.service.ops.agentPoll('room', { key: 'p1', question: 'Again?', choices: ['Yes', 'No'], multiple: false })).code).toBe('KEY_TAKEN');
    expect((await alex.tryOps.vote('room', { message: 'p9', choice: 0, on: true })).code).toBe('NOT_FOUND');
    expect((await alex.tryOps.vote('room', { message: 'p1', choice: 12, on: true })).code).toBe('NO_SUCH_CHOICE');
    for (const [message, choice, on] of [['p1', 0, true], ['p1', 1, true], ['p1', 0, false], ['p2', 0, true], ['p2', 1, true], ['p2', 0, false]] as const) {
      orThrow(await alex.ops.vote('room', { message, choice, on }));
    }
    await synced(sam, 'room');
    expect(sam.read.votes('room').map(v => [v._key, v.choice]).sort()).toEqual([['p1/alex', 1], ['p2/alex/1', 1]]);
    expect(sam.read.messages('room').map(m => [m._key, m.ordinal, m.sender, m.kind, m.body])).toEqual([['p1', 1, 'service:agent', 'poll', 'Lunch?'], ['p2', 2, 'service:agent', 'poll', 'Which days?']]);
    expect(sam.read.polls('room').map(p => [p._key, p.choices, p.multiple, p.closed])).toEqual([['p1', ['Tacos', 'Ramen'], false, false], ['p2', ['Sat', 'Sun'], true, false]]);
  });
});

describe('the agent\'s runs', () => {
  test('members configure the agent once it is in the conversation, and they and the agent keep and forget its memory', async () => {
    const [sam] = await people(harness, 'sam');
    await chat(harness, 'room', 'group', 'sam');
    expect((await sam.tryOps.configureAgent('room', { enabled: true, mode: 'always', requireApproval: false })).code).toBe('NO_AGENT');
    orThrow(await sam.ops.addAgent('room', { key: 'e1' }));
    orThrow(await sam.ops.configureAgent('room', { enabled: true, mode: 'always', instructions: 'Be brief.', requireApproval: true }));
    orThrow(await sam.ops.rememberFact('room', { key: 'diet', value: 'vegetarian' }));
    orThrow(await harness.service.ops.rememberFact('room', { key: 'city', value: 'Lisbon' }));
    orThrow(await sam.ops.forgetFact('room', { key: 'city' }));
    orThrow(await harness.service.ops.forgetFact('room', { key: 'city' }));
    await synced(sam, 'room');
    expect(sam.read.agentConfig('room').map(c => [c.mode, c.instructions, c.require_approval, c.updated_by])).toEqual([['always', 'Be brief.', true, 'sam']]);
    expect(sam.read.agentMemory('room').map(m => [m._key, m.value, m.updated_by])).toEqual([['diet', 'vegetarian', 'sam']]);
  });

  test('the agent records a run\'s steps and status, keeping what it leaves out, until the run is cancelled', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    orThrow(await sam.ops.send('nova-sam', text('m1', 'Plan my week')));
    orThrow(await harness.service.ops.updateAgentRun('nova-sam', { run: 'm1.run', status: 'thinking', model: 'local', thinking: 'Hmm', promptTokens: 5 }));
    orThrow(await harness.service.ops.updateAgentRun('nova-sam', { run: 'm1.run', status: 'tool_use', summary: 'Searching…' }));
    orThrow(await harness.service.ops.recordAgentStep('nova-sam', { run: 'm1.run', position: 0, kind: 'tool_call', tool: 'search_messages', input: '{"query":"week"}', status: 'running' }));
    orThrow(await harness.service.ops.recordAgentStep('nova-sam', { run: 'm1.run', position: 0, kind: 'tool_call', output: '{"count":0}', status: 'succeeded' }));
    expect((await harness.service.ops.recordAgentStep('nova-sam', { run: 'm9.run', position: 0, kind: 'thought', status: 'succeeded' })).code).toBe('NOT_FOUND');
    expect((await harness.service.ops.updateAgentRun('nova-sam', { run: 'm9.run', status: 'thinking' })).code).toBe('NOT_FOUND');
    expect((await sam.tryOps.cancelAgentRun('nova-sam', { run: 'm9.run' })).code).toBe('NOT_FOUND');
    orThrow(await sam.ops.cancelAgentRun('nova-sam', { run: 'm1.run' }));
    expect((await harness.service.ops.updateAgentRun('nova-sam', { run: 'm1.run', status: 'responding' })).code).toBe('RUN_CANCELLED');
    expect((await harness.service.ops.recordAgentStep('nova-sam', { run: 'm1.run', position: 1, kind: 'thought', status: 'succeeded' })).code).toBe('RUN_CANCELLED');

    await synced(sam, 'nova-sam');
    const [run] = sam.read.agentRuns('nova-sam');
    expect([run!.status, run!.summary, run!.model, run!.thinking, run!.prompt_tokens, run!.cancelled_by, typeof run!.finished_at]).toEqual(['cancelled', 'Searching…', 'local', 'Hmm', 5, 'sam', 'number']);
    const [step] = sam.read.agentSteps('nova-sam');
    expect([step!._key, step!.tool, step!.input, step!.output, step!.status, typeof step!.finished_at]).toEqual(['m1.run/0', 'search_messages', '{"query":"week"}', '{"count":0}', 'succeeded', 'number']);
  });

  test('a run that has ended stays as it ended, and finishing stamps when', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    orThrow(await sam.ops.send('nova-sam', text('m1', 'Hi')));
    orThrow(await harness.service.ops.updateAgentRun('nova-sam', { run: 'm1.run', status: 'failed', error: 'model unavailable' }));
    orThrow(await sam.ops.cancelAgentRun('nova-sam', { run: 'm1.run' }));
    await synced(sam, 'nova-sam');
    expect(sam.read.agentRuns('nova-sam').map(r => [r.status, r.error, r.cancelled_by ?? null, typeof r.finished_at])).toEqual([['failed', 'model unavailable', null, 'number']]);
  });

  test('the agent pauses a run for approval in one commit, and a member\'s decision resumes it once', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    for (const key of ['m1', 'm2', 'm3']) {
      orThrow(await sam.ops.send('nova-sam', text(key, 'Make a poll')));
      orThrow(await harness.service.ops.awaitApproval('nova-sam', { run: `${key}.run`, position: 0, tool: 'create_poll', label: 'Create poll “Lunch?”', thinking: 'A poll fits.' }));
    }
    expect((await harness.service.ops.awaitApproval('nova-sam', { run: 'm1.run', position: 0, tool: 'create_poll', label: 'Again' })).code).toBe('STEP_TAKEN');
    expect((await harness.service.ops.awaitApproval('nova-sam', { run: 'm9.run', position: 0, tool: 'create_poll', label: 'Again' })).code).toBe('NOT_FOUND');
    orThrow(await sam.ops.cancelAgentRun('nova-sam', { run: 'm3.run' }));
    expect((await harness.service.ops.awaitApproval('nova-sam', { run: 'm3.run', position: 1, tool: 'create_poll', label: 'Again' })).code).toBe('RUN_CANCELLED');

    orThrow(await sam.ops.decideAgentStep('nova-sam', { step: 'm1.run/0', approved: true }));
    orThrow(await sam.ops.decideAgentStep('nova-sam', { step: 'm2.run/0', approved: false, reason: 'Not now' }));
    expect((await sam.tryOps.decideAgentStep('nova-sam', { step: 'm1.run/0', approved: false })).code).toBe('NOT_WAITING');
    expect((await sam.tryOps.decideAgentStep('nova-sam', { step: 'm3.run/0', approved: true })).code).toBe('RUN_NOT_WAITING');
    expect((await sam.tryOps.decideAgentStep('nova-sam', { step: 'm9.run/0', approved: true })).code).toBe('NOT_FOUND');
    expect((await harness.service.ops.recordAgentStep('nova-sam', { run: 'm1.run', position: 0, kind: 'approval', status: 'waiting' })).code).toBe('STEP_DECIDED');

    const resumed = (await effects(EFFECTS.AGENT_RUN)).filter(p => (p as { mode: string }).mode === 'resume');
    expect(resumed).toEqual([
      { chat: 'nova-sam', run: 'm1.run', step: 'm1.run/0', mode: 'resume', approved: true, reason: '' },
      { chat: 'nova-sam', run: 'm2.run', step: 'm2.run/0', mode: 'resume', approved: false, reason: 'Not now' },
    ]);
    await synced(sam, 'nova-sam');
    expect(sam.read.agentRuns('nova-sam').map(r => [r._key, r.status, r.thinking ?? null])).toEqual([['m1.run', 'tool_use', 'A poll fits.'], ['m2.run', 'responding', 'A poll fits.'], ['m3.run', 'cancelled', 'A poll fits.']]);
    expect(sam.read.agentSteps('nova-sam').map(s => [s._key, s.kind, s.status, s.decided_by ?? null])).toEqual([['m1.run/0', 'approval', 'approved', 'sam'], ['m2.run/0', 'approval', 'denied', 'sam'], ['m3.run/0', 'approval', 'waiting', null]]);
  });
});

describe('what the agent posts', () => {
  test('the agent\'s reply completes its run, and asks for a preview when it has a link', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    orThrow(await sam.ops.send('nova-sam', text('m1', 'Hi')));
    orThrow(await sam.ops.send('nova-sam', text('m2', 'And?')));
    orThrow(await harness.service.ops.agentReply('nova-sam', { run: 'm1.run', key: 'm1.reply', body: 'See https://example.com', formatting: '{"version":1}', hasLink: true, thinkingMs: 40, completionTokens: 12 }));
    expect((await harness.service.ops.agentReply('nova-sam', { run: 'm2.run', key: 'm1.reply', body: 'Again', hasLink: false })).code).toBe('KEY_TAKEN');
    expect((await harness.service.ops.agentReply('nova-sam', { run: 'm9.run', key: 'm9.reply', body: 'Hi', hasLink: false })).code).toBe('NOT_FOUND');
    orThrow(await sam.ops.cancelAgentRun('nova-sam', { run: 'm2.run' }));
    expect((await harness.service.ops.agentReply('nova-sam', { run: 'm2.run', key: 'm2.reply', body: 'Late', hasLink: false })).code).toBe('RUN_CANCELLED');

    expect(await effects(EFFECTS.CHAT_UNFURL)).toEqual([{ chat: 'nova-sam', key: 'm1.reply' }]);
    await synced(sam, 'nova-sam');
    expect(sam.read.messages('nova-sam').sort((a, b) => a.ordinal - b.ordinal).map(m => [m._key, m.ordinal, m.sender, m.agent_run ?? null])).toEqual([['m1', 1, 'sam', null], ['m2', 2, 'sam', null], ['m1.reply', 3, 'service:agent', 'm1.run']]);
    expect(sam.read.agentRuns('nova-sam').map(r => [r._key, r.status, r.reply_message ?? null, r.thinking_ms ?? null, r.completion_tokens ?? null])).toEqual([['m1.run', 'completed', 'm1.reply', 40, 12], ['m2.run', 'cancelled', null, null, null]]);
  });

  test('a message the agent holds goes into the conversation once its delay has passed, and only once', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    expect((await harness.service.ops.agentSchedule('nova-sam', { key: 's0', body: 'Too soon', delayMs: 999 })).code).toBe('DELAY');
    orThrow(await harness.service.ops.agentSchedule('nova-sam', { key: 's1', body: 'Stand up and stretch', delayMs: 60_000 }));
    expect((await harness.service.ops.agentSchedule('nova-sam', { key: 's1', body: 'Twice', delayMs: 60_000 })).code).toBe('KEY_TAKEN');
    orThrow(await harness.service.ops.agentSchedule('nova-sam', { key: 's2', body: 'Taken meanwhile', delayMs: 60_000 }));
    orThrow(await sam.ops.send('nova-sam', text('s2', 'A key the held message wanted')));
    expect((await harness.service.ops.sendScheduled('nova-sam', { key: 's2' })).code).toBe('KEY_TAKEN');
    expect((await harness.dev.service.leaseEffects({ opTags: [EFFECTS.AGENT_SCHEDULED] })).effects).toEqual([]);

    await harness.dev.advanceTime(61_000);
    const { effects: due } = await harness.dev.service.leaseEffects({ opTags: [EFFECTS.AGENT_SCHEDULED] });
    expect(due.map(e => e.payload)).toEqual([{ chat: 'nova-sam', key: 's1' }, { chat: 'nova-sam', key: 's2' }]);
    orThrow(await harness.service.ops.sendScheduled('nova-sam', { key: 's1' }, { ackEffectId: due[0]!.effectId, leaseToken: due[0]!.leaseToken }));
    expect((await harness.service.ops.sendScheduled('nova-sam', { key: 's1' })).code).toBe('NOT_FOUND');
    await synced(sam, 'nova-sam');
    expect(sam.read.messages('nova-sam').sort((a, b) => a.ordinal - b.ordinal).map(m => [m._key, m.ordinal, m.sender, m.body]))
      .toEqual([['s2', 1, 'sam', 'A key the held message wanted'], ['s1', 2, 'service:agent', 'Stand up and stretch']]);
    expect(sam.read.scheduled('nova-sam').map(s => s._key)).toEqual(['s2']);
  });

  test('a message takes one link preview, whatever redelivers it', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    orThrow(await sam.ops.send('nova-sam', { ...text('m1', 'See https://example.com'), hasLink: true }));
    orThrow(await harness.service.ops.attachPreview('nova-sam', { key: 'm1', preview: '{"title":"Example"}' }));
    expect((await harness.service.ops.attachPreview('nova-sam', { key: 'm1', preview: '{"title":"Other"}' })).code).toBe('HAS_PREVIEW');
    expect((await harness.service.ops.attachPreview('nova-sam', { key: 'm9', preview: '{}' })).code).toBe('NOT_FOUND');
    await synced(sam, 'nova-sam');
    expect(sam.read.messages('nova-sam').map(m => m.link)).toEqual(['{"title":"Example"}']);
  });
});

describe('importing history', () => {
  test('the service imports messages as their senders sent them, when they did, in order, notifying no one and starting no run', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    orThrow(await harness.service.ops.importMessage('nova-sam', { key: 'h1', sender: 'service:agent', body: 'Welcome', formatting: '{"version":1}', at: 1_000 }));
    orThrow(await harness.service.ops.importMessage('nova-sam', { key: 'h2', sender: 'sam', body: 'Thanks', at: 2_000 }));
    expect((await harness.service.ops.importMessage('nova-sam', { key: 'h1', sender: 'sam', body: 'Again', at: 3_000 })).code).toBe('KEY_TAKEN');
    expect([await effects(EFFECTS.CHAT_NOTIFY), await effects(EFFECTS.AGENT_RUN)]).toEqual([[], []]);
    await synced(sam, 'nova-sam');
    expect(sam.read.messages('nova-sam').map(m => [m._key, m.ordinal, m.sender, m.body, m.formatting ?? null, m.at])).toEqual([['h1', 1, 'service:agent', 'Welcome', '{"version":1}', 1000], ['h2', 2, 'sam', 'Thanks', null, 2000]]);
  });
});

describe('reads', () => {
  test('the agent reads a run\'s whole context in one call, its status alone, and a room\'s matches', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await harness.service.ops.putProfile({ id: 'sam', name: 'Sam Rivera', short: 'Sam', initials: 'SR', handle: 'sam', isAgent: false }));
    orThrow(await harness.service.ops.putAgent({ handle: 'nova', model: 'local', systemPrompt: 'Be brief.', tools: [], requireApproval: false, enabled: true }));
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    for (let i = 1; i <= 32; i++) {
      orThrow(await sam.ops.send('nova-sam', text(`m${i}`, i === 7 ? 'Pack the tent' : `Note ${i}`)));
    }
    orThrow(await sam.ops.rememberFact('nova-sam', { key: 'diet', value: 'vegetarian' }));
    orThrow(await harness.service.ops.recordAgentStep('nova-sam', { run: 'm32.run', position: 0, kind: 'thought', label: 'Hmm', status: 'succeeded' }));
    orThrow(await harness.service.ops.agentPoll('nova-sam', { key: 'p1', question: 'Lunch?', choices: ['A', 'B'], multiple: false }));

    const { data } = await harness.dev.service.queryFn<Record<string, any>>('agentContext', { chat: 'nova-sam', run: 'm32.run' });
    expect([data.chat.kind, data.agent.system_prompt, data.config.mode, data.run.trigger_message]).toEqual(['agent', 'Be brief.', 'always', 'm32']);
    expect([data.steps.map((s: any) => s._key), data.memory.map((m: any) => m._key), data.polls.map((p: any) => p._key), data.profiles.map((p: any) => p._key)])
      .toEqual([['m32.run/0'], ['diet'], ['p1'], ['sam']]);
    expect(data.recent.rows.map((m: any) => m.ordinal)).toEqual(Array.from({ length: 30 }, (_, i) => 33 - i));

    const { data: status } = await harness.dev.service.queryFn<{ row: { status: string } }>('runStatus', { partition: 'root:chats:nova-sam', run: 'm32.run' });
    expect(status.row.status).toBe('queued');
    const { data: found } = await harness.dev.service.queryFn<{ rows: Array<{ _key: string }> }>('searchRoom', { partition: 'root:chats:nova-sam', q: 'tent' });
    expect(found.rows.map(r => r._key)).toEqual(['m7']);
  });

  test('a person\'s search finds words in the conversations they are in, and nowhere else', async () => {
    const [sam, alex] = await people(harness, 'sam', 'alex');
    await chat(harness, 'ours', 'direct', 'sam', 'alex');
    await chat(harness, 'mine', 'group', 'sam');
    orThrow(await sam.ops.send('ours', text('m1', 'Trail mix for the hike')));
    orThrow(await sam.ops.send('mine', text('m2', 'Hike alone at dawn')));
    orThrow(await sam.ops.send('mine', text('m3', 'Nothing to see')));
    const hits = async (api: Api): Promise<string[]> => (await api.queries.searchMessages({ q: 'hik' })).data.rows.map(r => r._key).sort();
    expect(await hits(sam)).toEqual(['m1', 'm2']);
    expect(await hits(alex)).toEqual(['m1']);
  });
});

type Op = (typeof COMPILED_MANIFEST.operations)[keyof typeof COMPILED_MANIFEST.operations];

function ops(): Op[] {
  return Object.values(COMPILED_MANIFEST.operations);
}

function groupOf(op: Op): string {
  const collection = op.writes_collections[0]!;
  return Object.entries(COMPILED_MANIFEST.schema.groups).find(([, group]) => collection in group.collections)![0];
}

function createsRoot(op: Op): boolean {
  return JSON.stringify(op).includes('BindNewRoot');
}

// The partition an op runs in for a person: a new room for one that starts a room, else its group's
function partitionFor(op: Op, room: string, account: string): unknown {
  if (createsRoot(op)) {
    return partitions.chats(`new-${op.name}`);
  }
  const group = groupOf(op);
  return group === 'chats' ? partitions.chats(room) : group === 'personal' ? { kind: 'Account', accountId: account } : { kind: 'Everyone' };
}

// The refusal code of a call to `op` with arguments of the right types
async function codeOf(api: Api, op: Op, partition: unknown): Promise<string | undefined> {
  const args = op.params.map((type, i) => {
    if ((op as { param_nullable?: boolean[] }).param_nullable?.[i]) {
      return { kind: 'Null' };
    }
    switch (type) {
      case 'Text':
        return { kind: 'Text', value: 'x' };
      case 'Int':
        return { kind: 'Int', value: 1n };
      case 'Bool':
        return { kind: 'Bool', value: true };
      case 'TextList':
        return { kind: 'Text', value: '[]' };
      default:
        return { kind: 'Enum', tag: 1 };
    }
  });
  const outcome = await api.client.callOp({ partitions: [partition as never], opId: op.op_id, args: args as never });
  return outcome.accepted ? 'ACCEPTED' : outcome.code;
}

describe('voice calls', () => {
  test('a person calls Nova only in their own conversation, and the voice worker answers and ends the call, which leaves no offer or answer', async () => {
    const [sam, alex] = await people(harness, 'sam', 'alex');
    orThrow(await sam.ops.openAgentChat({ rootId: 'nova-sam' }));
    await chat(harness, 'room', 'group', 'sam', 'alex');
    const offer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
    expect((await sam.tryOps.callNova('room', { key: 'c0', offer })).code).toBe('NOT_YOUR_AGENT_CHAT');
    expect((await alex.tryOps.callNova('nova-sam', { key: 'c0', offer })).ok).toBe(false);
    expect((await sam.tryOps.callNova('nova-sam', { key: 'c0', offer: 'x'.repeat(20001) })).code).toBe('OFFER_SIZE');
    orThrow(await sam.ops.callNova('nova-sam', { key: 'c1', offer }));
    expect((await sam.tryOps.callNova('nova-sam', { key: 'c1', offer })).code).toBe('KEY_TAKEN');
    expect(await effects(EFFECTS.VOICE_CALL)).toEqual([{ chat: 'nova-sam', key: 'c1' }]);
    expect((await harness.service.queries.voiceCall({ partition: partitions.chats('nova-sam'), key: 'c1' })).data?.row).toMatchObject({ started_by: 'sam', status: 'connecting', offer });

    orThrow(await harness.service.ops.voiceAnswered('nova-sam', { key: 'c1', answer: 'v=0' }));
    expect((await harness.service.ops.voiceAnswered('nova-sam', { key: 'c1', answer: 'v=0' })).code).toBe('NOT_CONNECTING');
    await synced(sam, 'nova-sam');
    expect(sam.read.voiceCalls('nova-sam').map(c => [c._key, c.status, c.offer ?? null, c.answer])).toEqual([['c1', 'live', null, 'v=0']]);

    orThrow(await sam.ops.endNovaCall('nova-sam', { key: 'c1' }));
    expect((await sam.tryOps.endNovaCall('nova-sam', { key: 'c1' })).code).toBe('ENDED');
    expect(await effects(EFFECTS.VOICE_END)).toEqual([{ chat: 'nova-sam', key: 'c1' }]);
    expect((await harness.service.ops.voiceEnded('nova-sam', { key: 'c1', failed: false, error: null })).code).toBe('ENDED');
    await synced(sam, 'nova-sam');
    expect(sam.read.voiceCalls('nova-sam').map(c => [c.status, c.offer ?? null, c.answer ?? null, c.ended_at! > 0])).toEqual([['ended', null, null, true]]);

    orThrow(await sam.ops.callNova('nova-sam', { key: 'c2', offer }));
    orThrow(await harness.service.ops.voiceEnded('nova-sam', { key: 'c2', failed: true, error: 'OpenAI is busy.' }));
    expect((await harness.service.ops.voiceAnswered('nova-sam', { key: 'c2', answer: 'v=0' })).code).toBe('NOT_CONNECTING');
    await synced(sam, 'nova-sam');
    expect(sam.read.voiceCalls('nova-sam').filter(c => c._key === 'c2').map(c => [c.status, c.error, c.offer ?? null])).toEqual([['failed', 'OpenAI is busy.', null]]);
  });
});

describe('apps', () => {
  test('the agent saves an app once under its key, within its sizes, which members read and the agent revises from the newest', async () => {
    const [, alex] = await people(harness, 'sam', 'alex');
    await chat(harness, 'room', 'group', 'sam', 'alex');
    const app = { key: 'a1', title: 'Snake', program: 'component App\n  view\n    text "Snake"', plan: 'AAEC', script: '', logic: '', receipt: '' };
    expect((await harness.service.ops.saveApp('room', { ...app, title: '' })).code).toBe('TITLE_SIZE');
    expect((await harness.service.ops.saveApp('room', { ...app, program: 'x'.repeat(16001) })).code).toBe('PROGRAM_SIZE');
    expect((await harness.service.ops.saveApp('room', { ...app, plan: 'A'.repeat(32001) })).code).toBe('PLAN_SIZE');
    expect((await harness.service.ops.saveApp('room', { ...app, script: 'x'.repeat(8001) })).code).toBe('SCRIPT_SIZE');
    expect((await harness.service.ops.saveApp('room', { ...app, logic: 'A'.repeat(12001) })).code).toBe('LOGIC_SIZE');
    expect((await harness.service.ops.saveApp('room', { ...app, receipt: '{'.repeat(2001) })).code).toBe('RECEIPT_SIZE');
    orThrow(await harness.service.ops.saveApp('room', app));
    expect((await harness.service.ops.saveApp('room', app)).code).toBe('KEY_TAKEN');
    // A revision comes minutes later, never in the same millisecond
    await harness.dev.advanceTime(60_000);
    // The revision has TypeScript: its script, bytecode and receipt travel with it
    const scripted = { ...app, key: 'a2', title: 'Snake, faster', script: 'export const grants = "";', logic: 'xBg=', receipt: '{"abi":1}' };
    orThrow(await harness.service.ops.saveApp('room', scripted));
    const last = (await harness.service.queries.lastApp({ partition: partitions.chats('room') })).data?.rows;
    expect(last?.map(row => [row._key, row.script])).toEqual([['a2', scripted.script]]);
    await synced(alex, 'room');
    expect(alex.read.apps('room').map(row => [row._key, row.title, row.plan, row.logic, row.receipt])).toEqual([
      ['a1', 'Snake', 'AAEC', '', ''],
      ['a2', 'Snake, faster', 'AAEC', 'xBg=', '{"abi":1}'],
    ]);
  });
});

// The payloads of the effects of a type the server holds, in the order they were emitted
async function effects(type: string): Promise<unknown[]> {
  return (await harness.dev.service.listEffects({ opTags: [type], state: 'all' })).map(e => e.payload);
}
