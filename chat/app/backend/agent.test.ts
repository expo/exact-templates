// The agent's worker (`workers/agent.mjs`) against a `snapback6 dev` of the pinned Snapback 6: how it streams, replies,
// uses its tools, pauses for approval, stops when cancelled, and what it does when something fails. Most tests script
// the model's turns, so the worker's own behavior is what is tested; the end-to-end tests talk to Mock GPT as to
// OpenAI, and `lib.test.ts` tests the model client itself. A test makes the dev server's ops fail or race through a
// view of its service client (`faulty`). Every wait is for an event (the worker's report of how an effect settled, a
// stream frame), bounded at 3 s.

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import type { ServiceClient, StreamFrame } from '@expo/snapback6';
import { EFFECTS, orThrow, partitions } from './generated';
import { startMockOpenAI } from './mock-openai/server.mjs';
import { chat, events, faulty as faultyOver, people, text, useDev, type Api, type Fault } from './test/dev';
import { startAgent } from './workers/agent.mjs';

const harness = useDev();
const stops: Array<() => unknown> = [];
let mock: Awaited<ReturnType<typeof startMockOpenAI>>;

beforeAll(async () => {
  mock = await startMockOpenAI({ port: 0, delayMs: 0 });
});

afterAll(async () => {
  await mock.close();
});

afterEach(async () => {
  await Promise.all(stops.splice(0).map(stop => stop()));
});

describe('a run', () => {
  test('a follow-up carries the editable source without the reader’s saved values', async (): Promise<void> => {
    const [sam] = await people(harness, 'sam');
    const room = 'nova-sam';
    orThrow(await sam!.ops.openAgentChat({ rootId: room }));
    orThrow(await sam!.ops.configureAgent(room, { enabled: true, mode: 'always', requireApproval: true }));
    const program = 's.n??=1;button(s.n,()=>s.n*=7);';
    const model = script({ text: '```ui\n' + JSON.stringify({ title: 'Seven', program }) + '\n```' }, { text: 'Ready' });
    const agent = run({ turn: model.turn });
    orThrow(await sam!.ops.send(room, text('m1', 'Make a number game')));
    expect(await agent.settled()).toBe('replied');
    await sync(sam!, room);
    expect(sam!.read.messages(room).at(-1)!.body).toBe('Seven\nInteractive design');
    orThrow(await sam!.ops.saveCardState({ key: room + '/design:m1.reply:b-0', value: '{"n":343}' }));
    orThrow(await sam!.ops.send(room, text('m2', 'Add a division button')));
    expect(await agent.settled()).toBe('replied');
    const previous = model.calls[1]!.messages.at(-2) as { content: string };
    expect(previous.content).toContain(program);
    expect(previous.content).not.toContain('343');
  });

  test('streams its thinking and reply as a draft, which hands over to the reply in the reply\'s commit', async () => {
    const [sam] = await people(harness, 'sam');
    await chat(harness, 'room', 'group', 'sam');
    orThrow(await sam!.ops.addAgent('room', { key: 'e1' }));
    const model = script({ thinking: 'They want a greeting.', text: 'Hello **there**, Sam.' });
    const agent = run({ turn: model.turn });
    const frames = watch(sam!, 'room');
    orThrow(await sam!.ops.send('room', { ...text('m1', '@nova hi'), askAgent: true, thread: 't0' }));

    expect(await agent.settled()).toBe('replied');
    const done = await frames.until(f => f.kind === 'done');
    expect(done.kind === 'done' && [done.key, done.messageKey, typeof done.settledPosition, done.payload.status, done.payload.thinking, done.payload.body])
      .toEqual(['m1.run', 'm1.reply', 'number', 'streaming', 'They want a greeting.', 'Hello **there**, Sam.']);

    await sync(sam!, 'room');
    const reply = sam!.read.messages('room').find(m => m._key === 'm1.reply')!;
    expect([reply.sender, reply.body, reply.reply_to, reply.thread, reply.agent_run]).toEqual(['service:agent', 'Hello there, Sam.', 'm1', 't0', 'm1.run']);
    expect(JSON.parse(reply.formatting!).blocks.length).toBeGreaterThan(0);
    const [runRow] = sam!.read.agentRuns('room');
    expect([runRow!.status, runRow!.thinking, runRow!.prompt_tokens, runRow!.completion_tokens, runRow!.reply_message]).toEqual(['completed', 'They want a greeting.', 10, 5, 'm1.reply']);
    expect(sam!.read.agentSteps('room').map(s => [s.kind, s.label, s.status])).toEqual([['thought', 'They want a greeting.', 'succeeded']]);
    // It read the message that started it, so its sender sees Read
    expect(sam!.read.memberStates('room').filter(s => s._key === 'service:agent').map(s => s.seen_ordinal)).toEqual([2]);
  });

  test('uses each tool on the conversation, refusing bad input, recording a step for each, and sends a held message when it comes due', async () => {
    const [sam] = await people(harness, 'sam');
    await chat(harness, 'room', 'group', 'sam');
    orThrow(await sam!.ops.addAgent('room', { key: 'e1' }));
    orThrow(await sam!.ops.send('room', text('m1', 'Pack the tent')));
    orThrow(await harness.service.ops.rememberFact('room', { key: 'city', value: 'Lisbon' }));
    const model = script(
      {
        toolCalls: [
          { name: 'search_messages', args: { query: 'tent' } },
          { name: 'summarize_thread', args: { count: 5 } },
          { name: 'get_conversation_info', args: {} },
          { name: 'remember', args: { key: 'diet', value: 'vegetarian' } },
          { name: 'forget', args: { key: 'city' } },
          { name: 'create_poll', args: { question: 'Lunch?', choices: ['Tacos', 'Ramen'] } },
          { name: 'schedule_message', args: { body: 'Stretch', delayMinutes: 1 } },
          { name: 'react_to_message', args: { messageId: 'm1', kind: 'like' } },
          { name: 'fly', args: {} },
          { name: 'remember', args: {} },
          { name: 'forget', args: {} },
          { name: 'create_poll', args: { question: 'One?', choices: ['Only'] } },
          { name: 'schedule_message', args: {} },
        ],
      },
      { text: 'Done.' },
    );
    const agent = run({ turn: model.turn });
    orThrow(await sam!.ops.send('room', { ...text('m2', '@nova help me plan'), askAgent: true }));
    expect(await agent.settled()).toBe('replied');

    const results = model.calls[1]!.toolResults as Array<{ name: string; output: any; error: string | null }>;
    expect(results.map(r => [r.name, r.error])).toEqual([
      ['search_messages', null], ['summarize_thread', null], ['get_conversation_info', null], ['remember', null], ['forget', null],
      ['create_poll', null], ['schedule_message', null], ['react_to_message', null], ['fly', 'Unknown tool fly'],
      ['remember', 'remember requires a key and a value'], ['forget', 'forget requires a key'],
      ['create_poll', 'create_poll requires a question and at least 2 choices'], ['schedule_message', 'schedule_message requires a body'],
    ]);
    expect(results[0]!.output.matches.map((m: { key: string }) => m.key)).toEqual(['m1']);
    expect(results[1]!.output.messageCount).toBe(1);
    expect(results[2]!.output.memory).toEqual([{ key: 'city', value: 'Lisbon' }]);

    await sync(sam!, 'room');
    expect(sam!.read.agentSteps('room').sort((a, b) => a.position - b.position).map(s => [s.position, s.kind, s.tool, s.status])).toEqual([
      [0, 'tool_call', 'search_messages', 'succeeded'], [1, 'citation', 'search_messages', 'succeeded'], [2, 'tool_call', 'summarize_thread', 'succeeded'],
      [3, 'tool_call', 'get_conversation_info', 'succeeded'], [4, 'tool_call', 'remember', 'succeeded'], [5, 'tool_call', 'forget', 'succeeded'],
      [6, 'tool_call', 'create_poll', 'succeeded'], [7, 'tool_call', 'schedule_message', 'succeeded'], [8, 'tool_call', 'react_to_message', 'succeeded'],
      [9, 'tool_call', 'fly', 'failed'], [10, 'tool_call', 'remember', 'failed'], [11, 'tool_call', 'forget', 'failed'],
      [12, 'tool_call', 'create_poll', 'failed'], [13, 'tool_call', 'schedule_message', 'failed'],
    ]);
    expect(sam!.read.agentMemory('room').map(m => [m._key, m.value])).toEqual([['diet', 'vegetarian']]);
    expect(sam!.read.polls('room').map(p => [p._key, p.question])).toEqual([['m2.poll', 'Lunch?']]);
    expect(sam!.read.reactions('room').map(r => [r._key, r.kind])).toEqual([['m1/service:agent', 'like']]);
    expect(sam!.read.scheduled('room').map(s => [s._key, s.body])).toEqual([['m2.later', 'Stretch']]);

    await harness.dev.advanceTime(61_000);
    expect(await agent.settled()).toBe('sent');
    await sync(sam!, 'room');
    expect(sam!.read.messages('room').find(m => m._key === 'm2.later')?.body).toBe('Stretch');
  });
});

describe('approval', () => {
  test('a tool that changes things waits for a member: approving runs it, and declining tells the model why', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    orThrow(await sam!.ops.configureAgent('nova-sam', { enabled: true, mode: 'always', requireApproval: true }));
    const poll = { name: 'create_poll', args: { question: 'Lunch?', choices: ['Tacos', 'Ramen'] } };
    const model = script({ toolCalls: [poll] }, { text: 'Poll posted.' }, { toolCalls: [poll] }, { text: 'Fine, no poll.' });
    const agent = run({ turn: model.turn });

    orThrow(await sam!.ops.send('nova-sam', text('m1', 'Make a poll')));
    expect(await agent.settled()).toBe('paused');
    await sync(sam!, 'nova-sam');
    expect(sam!.read.polls('nova-sam')).toEqual([]);
    orThrow(await sam!.ops.decideAgentStep('nova-sam', { step: 'm1.run/0', approved: true }));
    expect(await agent.settled()).toBe('replied');

    orThrow(await sam!.ops.send('nova-sam', text('m2', 'Another poll')));
    expect(await agent.settled()).toBe('paused');
    orThrow(await sam!.ops.decideAgentStep('nova-sam', { step: 'm2.run/0', approved: false, reason: 'Not now' }));
    expect(await agent.settled()).toBe('replied');

    expect(model.calls[3]!.toolResults).toEqual([{ name: 'create_poll', args: poll.args, denied: true, reason: 'Not now' }]);
    await sync(sam!, 'nova-sam');
    expect(sam!.read.polls('nova-sam').map(p => p._key)).toEqual(['m1.poll']);
    expect(sam!.read.agentRuns('nova-sam').map(r => [r._key, r.status])).toEqual([['m1.run', 'completed'], ['m2.run', 'completed']]);
  });
});

describe('stopping', () => {
  test('cancelling while the model streams stops the model, ends the run with no reply, and its draft goes', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    const release = Promise.withResolvers<void>();
    const agent = run({ turn: script({ text: 'A long plan for the week', hold: release.promise, streamUntilStopped: true }).turn });
    const frames = watch(sam!, 'nova-sam');
    orThrow(await sam!.ops.send('nova-sam', text('m1', 'Plan my week')));

    await frames.until(f => f.kind === 'snapshot' || f.kind === 'delta');
    orThrow(await sam!.ops.cancelAgentRun('nova-sam', { run: 'm1.run' }));
    release.resolve();
    expect(await agent.settled()).toBe('cancelled');
    await frames.until(f => f.kind === 'cleared' && f.key === 'm1.run');
    expect(await liveDrafts('sam', 'nova-sam')).toEqual([]);
    await sync(sam!, 'nova-sam');
    expect(sam!.read.messages('nova-sam').map(m => m._key)).toEqual(['m1']);
    expect(sam!.read.agentRuns('nova-sam').map(r => r.status)).toEqual(['cancelled']);
  });

  test('a run that ended before the worker took it is left as it ended', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    orThrow(await sam!.ops.send('nova-sam', text('m1', 'Hi')));
    orThrow(await sam!.ops.cancelAgentRun('nova-sam', { run: 'm1.run' }));
    const model = script();
    expect(await run({ turn: model.turn }).settled()).toBe('ended');
    expect(model.calls).toEqual([]);
  });

  test('a model that fails marks the run failed with why, and clears its draft', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    const agent = run({ turn: script({ text: 'Starting to', fail: 'The model is unavailable' }).turn });
    orThrow(await sam!.ops.send('nova-sam', text('m1', 'Hi')));
    expect(await agent.settled()).toBe('failed: The model is unavailable');
    expect(await liveDrafts('sam', 'nova-sam')).toEqual([]);
    await sync(sam!, 'nova-sam');
    expect(sam!.read.agentRuns('nova-sam').map(r => [r.status, r.error])).toEqual([['failed', 'The model is unavailable']]);
  });
});

describe('when something fails', () => {
  test('a cancel that lands between the worker\'s steps stops the run at its next check: before its next tool, its next turn, or its reply', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    const cancel = (run: string) => async (): Promise<void> => {
      orThrow(await sam!.ops.cancelAgentRun('nova-sam', { run }));
    };
    const model = script(
      { toolCalls: [{ name: 'remember', args: { key: 'a', value: '1' } }, { name: 'forget', args: { key: 'b' } }] },
      { toolCalls: [{ name: 'remember', args: { key: 'c', value: '3' } }] },
      { thinking: 'Short answer.', text: 'Hi' },
    );
    const service = faulty({ rememberFact: { after: [cancel('m1.run'), cancel('m2.run')] }, recordAgentStep: { when: args => args[0] === 'm3.run', after: [cancel('m3.run')] } });
    const agent = run({ turn: model.turn, service });
    orThrow(await harness.service.ops.rememberFact('nova-sam', { key: 'b', value: '2' }));
    orThrow(await sam!.ops.send('nova-sam', text('m1', 'Remember a, forget b')));
    expect(await agent.settled()).toBe('cancelled');
    orThrow(await sam!.ops.send('nova-sam', text('m2', 'Remember c')));
    expect(await agent.settled()).toBe('cancelled');
    orThrow(await sam!.ops.send('nova-sam', text('m3', 'Say hi')));
    expect(await agent.settled()).toBe('cancelled');
    expect(model.calls.length).toBe(3);
    await sync(sam!, 'nova-sam');
    expect(sam!.read.agentMemory('nova-sam').map(m => m._key).sort()).toEqual(['a', 'b', 'c']);
    expect(sam!.read.messages('nova-sam').map(m => m._key).sort()).toEqual(['m1', 'm2', 'm3']);
  });

  test('a cancel that lands just before the reply is posted leaves no reply, and no draft', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    const service = faulty({ agentReply: { before: [async () => void orThrow(await sam!.ops.cancelAgentRun('nova-sam', { run: 'm1.run' }))] } });
    const agent = run({ turn: script({ text: 'Almost there' }).turn, service });
    orThrow(await sam!.ops.send('nova-sam', text('m1', 'Hi')));
    expect(await agent.settled()).toBe('cancelled');
    expect(await liveDrafts('sam', 'nova-sam')).toEqual([]);
    await sync(sam!, 'nova-sam');
    expect(sam!.read.messages('nova-sam').map(m => m._key)).toEqual(['m1']);
  });

  test('an op the server refuses for an unexpected reason fails the run, or the tool, with why', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    orThrow(await sam!.ops.configureAgent('nova-sam', { enabled: true, mode: 'always', requireApproval: true }));
    const poll = { name: 'create_poll', args: { question: 'Lunch?', choices: ['Tacos', 'Ramen'] } };
    const cases: Array<[string, Turn[], string]> = [
      ['updateAgentRun', [{ text: 'Hi' }], 'failed: updateAgentRun refused: BOOM'],
      ['recordAgentStep', [{ thinking: 'Hmm', text: 'Hi' }], 'failed: recordAgentStep refused: BOOM'],
      ['awaitApproval', [{ toolCalls: [poll] }], 'failed: awaitApproval refused: BOOM'],
      ['agentReply', [{ text: 'Hi' }], 'failed: agentReply refused: BOOM'],
      ['rememberFact', [{ toolCalls: [{ name: 'remember', args: { key: 'a', value: '1' } }] }, { text: 'Could not.' }], 'replied'],
    ];
    for (const [i, [op, turns, outcome]] of cases.entries()) {
      const model = script(...turns);
      const agent = run({ turn: model.turn, service: faulty({ [op]: { refuse: 'BOOM' } }) });
      orThrow(await sam!.ops.send('nova-sam', text(`m${i}`, `Case ${op}`)));
      expect([op, await agent.settled()]).toEqual([op, outcome]);
      await Promise.all(stops.splice(0).map(stop => stop()));
      if (op === 'rememberFact') {
        expect((model.calls[1]!.toolResults as Array<{ error: string }>)[0]!.error).toBe('rememberFact refused: BOOM');
      }
    }
  });

  test('a held message the server refuses to send fails, and one whose key was taken meanwhile is done', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    orThrow(await harness.service.ops.agentSchedule('nova-sam', { key: 's1', body: 'Refused', delayMs: 60_000 }));
    orThrow(await harness.service.ops.agentSchedule('nova-sam', { key: 's2', body: 'Taken', delayMs: 60_000 }));
    orThrow(await sam!.ops.send('nova-sam', text('s2', 'Mine now')));
    orThrow(await sam!.ops.cancelAgentRun('nova-sam', { run: 's2.run' }));
    const agent = run({ turn: script().turn, service: faulty({ sendScheduled: { when: args => args[0] === 's1', refuse: 'BOOM' } }) });
    expect(await agent.settled()).toBe('ended');
    await harness.dev.advanceTime(61_000);
    expect([await agent.settled(), await agent.settled()].sort()).toEqual(['already-sent', 'failed: sendScheduled refused: BOOM']);
  });

  test('a lost lease leaves the run, and its draft, to the worker that holds it now', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    const release = Promise.withResolvers<void>();
    const lease = new AbortController();
    const agent = run({ turn: script({ text: 'Working on it', hold: release.promise }).turn, service: faulty({}, lease.signal) });
    const frames = watch(sam!, 'nova-sam');
    orThrow(await sam!.ops.send('nova-sam', text('m1', 'Hi')));
    await frames.until(f => f.kind === 'snapshot' || f.kind === 'delta');
    lease.abort();
    release.resolve();
    expect(await agent.settled()).toBe('lease-lost');
    expect(await liveDrafts('sam', 'nova-sam')).toEqual(['m1.run']);
  });

  test('a step\'s input that is not JSON reads as none, and an output too big for its field is kept as a note that it was cut', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    orThrow(await sam!.ops.send('nova-sam', text('m1', 'Make a poll')));
    for (const effect of (await harness.dev.service.leaseEffects({ opTags: [EFFECTS.AGENT_RUN] })).effects) {
      await harness.dev.service.ackEffect(effect.effectId, effect.leaseToken);
    }
    orThrow(await harness.service.ops.awaitApproval('nova-sam', { run: 'm1.run', position: 0, tool: 'create_poll', label: 'Create a poll', input: 'not json' }));
    orThrow(await sam!.ops.decideAgentStep('nova-sam', { step: 'm1.run/0', approved: true }));
    for (let i = 0; i < 5; i++) {
      orThrow(await harness.service.ops.rememberFact('nova-sam', { key: `fact-${i}`, value: 'x'.repeat(1000) }));
    }
    const model = script({ toolCalls: [{ name: 'get_conversation_info', args: {} }] }, { text: 'Done.' });
    expect(await run({ turn: model.turn }).settled()).toBe('replied');
    const results = model.calls[0]!.toolResults as Array<{ name: string; error: string | null }>;
    expect(results.map(r => [r.name, r.error])).toEqual([['create_poll', 'create_poll requires a question and at least 2 choices']]);
    await sync(sam!, 'nova-sam');
    const info = sam!.read.agentSteps('nova-sam').find(s => s.tool === 'get_conversation_info' && s.status === 'succeeded');
    expect(info?.output).toBe('{"truncated":true}');
  });

  test('with no handler of its own, the worker logs what failed', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    const logged = events<string>();
    const log = spyOn(console, 'error').mockImplementation((line: unknown) => logged.push(String(line)));
    try {
      run({ turn: script({ fail: 'The model is unavailable' }).turn, onError: null });
      orThrow(await sam!.ops.send('nova-sam', text('m1', 'Hi')));
      expect(await logged.next('the worker to log the failure')).toStartWith('agent: agent.run nova-sam/m1: Error: The model is unavailable');
    } finally {
      log.mockRestore();
    }
  });
});

describe('the model and the process', () => {
  test('the worker answers through Mock GPT as through OpenAI, end to end, with formatted blocks', async () => {
    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    const agent = run();
    orThrow(await sam!.ops.send('nova-sam', text('m1', 'Share a TypeScript code example')));
    expect(await agent.settled()).toBe('replied');
    await sync(sam!, 'nova-sam');
    const reply = sam!.read.messages('nova-sam').find(m => m._key === 'm1.reply')!;
    expect(JSON.parse(reply.formatting!).blocks.some((b: { kind: string }) => b.kind === 'code')).toBe(true);
    expect(sam!.read.agentRuns('nova-sam').map(r => [r.model, r.status])).toEqual([['mock-gpt-5-thinking', 'completed']]);
  });

  test('run as a process, the worker needs the service token, answers, and stops cleanly when told', async () => {
    const worker = join(import.meta.dirname, 'workers', 'agent.mjs');
    const refused = spawn('bun', [worker], { env: { ...process.env, SNAPBACK6_SERVICE_TOKEN: '' }, stdio: ['ignore', 'ignore', 'pipe'] });
    expect(await exited(refused)).toEqual({ code: 1, stderr: 'agent: SNAPBACK6_SERVICE_TOKEN is not set. Start the server with --service-token and pass the same token here.\n' });

    const [sam] = await people(harness, 'sam');
    orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
    const frames = watch(sam!, 'nova-sam');
    const running = spawn('bun', [worker], {
      env: { ...process.env, SNAPBACK6_URL: harness.dev.baseUrl, SNAPBACK6_SERVICE_TOKEN: harness.dev.serviceToken, AGENT_BASE_URL: mock.v1Url },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    orThrow(await sam!.ops.send('nova-sam', text('m1', 'Hello there')));
    expect((await frames.until(f => f.kind === 'done')).kind).toBe('done');
    running.kill('SIGTERM');
    expect((await exited(running)).code).toBe(0);
  });
});

type Turn = { thinking?: string; text?: string; toolCalls?: Array<{ name: string; args: Record<string, unknown> }>; hold?: Promise<void>; fail?: string; streamUntilStopped?: boolean };

// Starts the worker with `turn` as the model (Mock GPT, unless given) over `service` (the dev server's, unless given),
// and reports how each effect settled, in order: a failure as `failed: <why>`, so a test that expected something else
// shows the worker's error. Its errors go to `onError`, which by default drops them, as `onSettled` has them; `null`
// leaves the worker's own handler.
function run({ turn, service = harness.dev.service, onError = () => {} }: { turn?: unknown; service?: ServiceClient; onError?: ((e: unknown) => void) | null } = {}): { settled(): Promise<string> } {
  const projectDir = mkdtempSync(join(tmpdir(), 'agent-test-'));
  mkdirSync(join(projectDir, 'data'));
  writeFileSync(join(projectDir, 'data', 'agent-provider.json'), JSON.stringify({ baseUrl: mock.v1Url, retryDelayMs: 1 }));
  const outcomes = events<string>();
  const agent = startAgent({
    service,
    projectDir,
    waitMs: 50,
    ...(turn ? { turn } : {}),
    ...(onError ? { onError } : {}),
    onSettled: (_effect: unknown, outcome: string, error?: unknown) => {
      outcomes.push(outcome === 'failed' ? `failed: ${error instanceof Error ? error.message : String(error)}` : outcome);
    },
  });
  stops.push(() => agent.stop());
  return { settled: () => outcomes.next('the worker to settle an effect') };
}

// The dev server's service client with `faults` (`test/dev.ts`)
function faulty(faults: Record<string, Fault>, lease?: AbortSignal): ServiceClient {
  return faultyOver(harness, { ops: faults, lease });
}

// How a child process ended, and what it wrote to stderr
function exited(child: ReturnType<typeof spawn>): Promise<{ code: number | null; stderr: string }> {
  let stderr = '';
  child.stderr?.on('data', chunk => {
    stderr += chunk;
  });
  return new Promise(resolve => child.once('exit', code => resolve({ code, stderr })));
}

// A model that plays `turns` in order, streaming each one's thinking and its text a word at a time, and records what
// the worker asked it. A turn with `hold` streams its first word, then waits for it; one with `fail` throws there;
// one with `streamUntilStopped` then streams a word every 20 ms until the worker aborts it, as a model's client does.
function script(...turns: Turn[]): { turn: unknown; calls: Array<{ messages: unknown[]; toolResults: unknown[] }> } {
  const calls: Array<{ messages: unknown[]; toolResults: unknown[] }> = [];
  const turn = async ({ messages, toolResults, signal, onThinking, onChunk }: any): Promise<unknown> => {
    const next = turns.shift();
    if (!next) {
      throw new Error('The worker asked the model for a turn the test did not script');
    }
    calls.push({ messages, toolResults: [...toolResults] });
    if (next.thinking) {
      onThinking(next.thinking);
    }
    const [first, ...rest] = (next.text ?? '').split(/(?<= )/u);
    if (first) {
      onChunk(first);
    }
    await next.hold;
    if (next.fail) {
      throw new Error(next.fail);
    }
    while (next.streamUntilStopped && !signal.aborted) {
      onChunk('more ');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (signal.aborted) {
      throw new DOMException('The run was stopped', 'AbortError');
    }
    for (const chunk of rest) {
      onChunk(chunk);
    }
    return { reasoning: next.thinking ?? '', thought: next.thinking ?? '', text: next.text, toolCalls: next.toolCalls ?? [], promptTokens: 10, completionTokens: 5, reasoningTokens: 2 };
  };
  return { turn, calls };
}

// The frames of a conversation's streams that reach `api`, as they come
function watch(api: Api, chat: string): { all: StreamFrame[]; until(match: (frame: StreamFrame) => boolean): Promise<StreamFrame> } {
  const all: StreamFrame[] = [];
  const arrivals = events<StreamFrame>();
  stops.push(api.client.watchStream([partitions.chats(chat)], event => {
    all.push(event.frame);
    arrivals.push(event.frame);
  }));
  return {
    all,
    async until(match) {
      const seen = all.find(match);
      if (seen) {
        return seen;
      }
      for (;;) {
        const frame = await arrivals.next('a stream frame');
        if (match(frame)) {
          return frame;
        }
      }
    },
  };
}

// The keys of the conversation's drafts still live, as a new device of `person` sees them: its first subscription
// receives each live stream before `ready`. (A client shares one connection among its subscriptions, so a second
// subscription on a device that already watches would get `ready` alone.)
async function liveDrafts(person: string, chat: string): Promise<string[]> {
  const [device] = await people(harness, person);
  device!.client.attachPartition(partitions.chats(chat));
  const frames = watch(device!, chat);
  await frames.until(f => f.kind === 'ready');
  return frames.all.filter(f => f.kind === 'snapshot').map(f => (f as { key: string }).key);
}

async function sync(api: Api, chat: string): Promise<void> {
  api.client.attachPartition(partitions.chats(chat));
  await api.client.sync();
}
