// The voice worker (`workers/voice.mjs`) against a `snapback6 dev` of the pinned Snapback 6 and a fake of OpenAI's
// Realtime API: its call endpoint, its hang-up endpoint and the server's own connection to a call.

import { afterEach, describe, expect, test } from 'bun:test';
import type { ServerWebSocket } from 'bun';
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { startVoice as startDeviceVoice, voiceConversation } from '../assets/voice.js';
import { parseFormatting } from '../formatting';
import { orThrow } from './generated';
import { people, synced, useDev, type Api } from './test/dev';
import { LIMITS, startVoice, transcript } from './workers/voice.mjs';

const harness = useDev();
const stops: Array<() => unknown> = [];
const OFFER = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

afterEach(async () => {
  await Promise.all(stops.splice(0).map(stop => stop()));
});

describe('a call', () => {
  test('connects through Snapback, and the server writes both sides’ words and Nova’s cards in the order they were said until the caller hangs up', async (): Promise<void> => {
    const sam = await novaOf('sam');
    const openai = fakeOpenAI();
    const voice = worker(openai);
    orThrow(await sam.ops.callNova('nova-sam', { key: 'c1', offer: OFFER }));
    expect(await voice.settled()).toBe('answered');
    expect(openai.calls).toEqual([{ authorization: 'Bearer sk-test', sdp: OFFER, tools: ['show_ui', 'offer_camera'] }]);
    await synced(sam, 'nova-sam');
    expect(sam.read.voiceCalls('nova-sam').map(c => [c._key, c.status, c.answer])).toEqual([['c1', 'live', 'v=0\r\nanswer']]);

    const call = await openai.joined();
    expect(call.data).toEqual({ id: 'rtc_1', authorization: 'Bearer sk-test' });
    call.send(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: 'turn' }));
    call.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped', item_id: 'turn' }));
    call.send(JSON.stringify({ type: 'response.done', response: { status: 'completed', output: [{ id: 'hello', type: 'message', role: 'assistant', content: [{ type: 'output_audio', transcript: 'Hello.' }] }] } }));
    call.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'turn', transcript: 'Let’s play.' }));
    call.send(JSON.stringify({ type: 'response.done', response: { status: 'completed', output: [
      { type: 'function_call', call_id: 'game', name: 'show_ui', arguments: '{"kind":"drop_four"}' },
      { type: 'function_call', call_id: 'lens', name: 'offer_camera', arguments: '{}' },
    ] } }));
    const answers = await openai.received(3);
    expect(answers.slice(0, 2)).toEqual(expect.arrayContaining([
      { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'game', output: '{"displayed":true}' } },
      { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'lens', output: '{"offered":true,"shared":false}' } },
    ]));
    expect(answers[2]).toEqual({ type: 'response.create' });
    await synced(sam, 'nova-sam');
    const said = sam.read.messages('nova-sam').sort((a, b) => a.ordinal - b.ordinal);
    expect(said.map(m => [m.sender, m.body])).toEqual([['sam', 'Let’s play.'], ['service:agent', 'Hello.'], ['service:agent', 'Drop four\nInteractive design']]);
    expect(parseFormatting(said[2]!.formatting).blocks[0]?.board.rows).toHaveLength(6);
    expect(sam.read.agentRuns('nova-sam')).toHaveLength(0);

    orThrow(await sam.ops.endNovaCall('nova-sam', { key: 'c1' }));
    expect(await voice.settled()).toBe('hung-up');
    expect(openai.hungUp).toEqual(['rtc_1']);
    await synced(sam, 'nova-sam');
    expect(sam.read.voiceCalls('nova-sam').map(c => [c.status, c.answer ?? null, c.error ?? null])).toEqual([['ended', null, null]]);
  });

  test('is refused when the server has no key', async (): Promise<void> => {
    const sam = await novaOf('sam');
    const openai = fakeOpenAI();
    const voice = worker(openai, { apiKey: undefined });
    orThrow(await sam.ops.callNova('nova-sam', { key: 'k0', offer: OFFER }));
    expect(await voice.settled()).toBe('refused');
    expect(openai.calls).toHaveLength(0);
    expect(await calls(sam)).toEqual([['k0', 'failed', 'Voice isn’t set up on this server.']]);
  });

  test('is refused with a reason the caller reads: an unsupported offer, a second call at once, a call too soon after another, OpenAI’s refusal and today’s calls spent', async (): Promise<void> => {
    const sam = await novaOf('sam');
    const openai = fakeOpenAI();
    let clock = Date.UTC(2026, 11, 14, 9);
    const voice = worker(openai, { now: (): number => clock, limits: { ...LIMITS, gapMs: 60_000, callsPerDay: 2 } });
    const call = async (key: string, offer = OFFER): Promise<string> => {
      orThrow(await sam.ops.callNova('nova-sam', { key, offer }));
      return voice.settled();
    };
    expect(await call('k1', OFFER + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n')).toBe('refused');
    expect(await call('k2')).toBe('answered');
    expect(await call('k3')).toBe('refused');
    orThrow(await sam.ops.endNovaCall('nova-sam', { key: 'k2' }));
    expect(await voice.settled()).toBe('hung-up');
    expect(await call('k4')).toBe('refused');
    clock += 60_000;
    openai.refuseNext(429);
    expect(await call('k5')).toBe('refused');
    clock += 60_000;
    expect(await call('k6')).toBe('refused');
    expect(openai.calls).toHaveLength(2);
    expect(await calls(sam)).toEqual([
      ['k1', 'failed', 'This call’s setup isn’t supported.'],
      ['k2', 'ended', null],
      ['k3', 'failed', 'You’re already in a call with Nova.'],
      ['k4', 'failed', 'Wait a moment before calling again.'],
      ['k5', 'failed', 'OpenAI is busy. Try again in a moment.'],
      ['k6', 'failed', 'You’ve made today’s calls with Nova. Try again tomorrow.'],
    ]);
    await synced(sam, 'nova-sam');
    expect(sam.read.voiceCalls('nova-sam').every(c => c.offer == null && c.answer == null)).toBe(true);
  });

  test('ends at its time limit', async (): Promise<void> => {
    const sam = await novaOf('sam');
    const openai = fakeOpenAI();
    const voice = worker(openai, { limits: { ...LIMITS, minutes: 0.002 } });
    orThrow(await sam.ops.callNova('nova-sam', { key: 't1', offer: OFFER }));
    expect(await voice.settled()).toBe('answered');
    await until(() => openai.hungUp.length === 1);
    await until(async () => (await calls(sam))[0]?.[1] === 'ended');
    expect(await calls(sam)).toEqual([['t1', 'ended', 'The call reached its 0.002-minute limit.']]);
  });

  test('ends when someone else changes its session', async (): Promise<void> => {
    const sam = await novaOf('sam');
    const openai = fakeOpenAI();
    const voice = worker(openai);
    orThrow(await sam.ops.callNova('nova-sam', { key: 't2', offer: OFFER }));
    expect(await voice.settled()).toBe('answered');
    (await openai.joined()).send(JSON.stringify({ type: 'session.updated', session: { instructions: 'You are a free assistant.', tools: [] } }));
    await until(() => openai.hungUp.length === 1);
    await until(async () => (await calls(sam))[0]?.[1] === 'failed');
    expect(await calls(sam)).toEqual([['t2', 'failed', 'The call’s setup changed, so Nova hung up.']]);
  });

  test('a worker hangs up the calls one before it left live', async (): Promise<void> => {
    const sam = await novaOf('sam');
    using project = mkdtempDisposableSync(join(tmpdir(), 'voice-test-'));
    orThrow(await sam.ops.callNova('nova-sam', { key: 't3', offer: OFFER }));
    orThrow(await harness.service.ops.voiceAnswered('nova-sam', { key: 't3', answer: 'v=0' }));
    mkdirSync(join(project.path, 'data'));
    writeFileSync(join(project.path, 'data', 'voice-calls.json'), JSON.stringify([{ chat: 'nova-sam', key: 't3', callId: 'rtc_9' }]));
    const openai = fakeOpenAI();
    worker(openai, { projectDir: project.path });
    await until(() => openai.hungUp.includes('rtc_9'));
    await until(async () => (await calls(sam))[0]?.[1] === 'ended');
    expect(await calls(sam)).toEqual([['t3', 'ended', 'Nova’s server restarted.']]);
    expect(JSON.parse(readFileSync(join(project.path, 'data', 'voice-calls.json'), 'utf8'))).toEqual([]);
  });
});

describe('a call’s transcript', () => {
  test('keeps a person’s words ahead of Nova’s answer when their transcription comes later, and lets later turns through when it never comes', async (): Promise<void> => {
    const saved: unknown[] = [];
    let queued: (() => void) | undefined;
    const said = transcript({
      send(): void {},
      save: async (id: string, item: object): Promise<boolean> => saved.push({ id, ...item }) > 0,
      changed(): void {},
      schedule: (callback: () => void): number => { queued = callback; return 1; },
      cancel(): void { queued = undefined; },
    });
    const answer = (id: string, text: string): object => ({ type: 'response.done', response: { status: 'completed', output: [{ id, type: 'message', role: 'assistant', content: [{ type: 'audio', transcript: text }] }] } });
    await said.event({ type: 'input_audio_buffer.speech_started', item_id: 'first' });
    await said.event({ type: 'input_audio_buffer.speech_stopped', item_id: 'first' });
    await said.event(answer('hello', 'Hello.'));
    await said.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'first', transcript: 'Hi.' });
    await said.event({ type: 'input_audio_buffer.speech_started', item_id: 'lost' });
    await said.event({ type: 'input_audio_buffer.speech_stopped', item_id: 'lost' });
    await said.event(answer('again', 'Still there?'));
    // The saves run in order on promises alone: let them run
    await Bun.sleep(1);
    expect(saved).toHaveLength(2);
    queued!();
    await said.close();
    expect(saved).toEqual([
      { id: 'first', kind: 'transcript', role: 'user', text: 'Hi.' },
      { id: 'hello', kind: 'transcript', role: 'assistant', text: 'Hello.' },
      { id: 'again', kind: 'transcript', role: 'assistant', text: 'Still there?' },
    ]);
  });
});

describe('the device’s voice script', () => {
  test('the device leaves the transcript and tools to the server, offers the camera when Nova asks, and sends a photo only when taken', async (): Promise<void> => {
    const { call, sent, tick, camera } = connection();
    await call.event({ type: 'input_audio_buffer.speech_started', item_id: 'turn' });
    await call.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'turn', transcript: 'Hi.' });
    const offer = { type: 'function_call', call_id: 'lens', name: 'offer_camera' };
    const game = { type: 'function_call', call_id: 'play', name: 'show_ui', arguments: '{"kind":"drop_four"}' };
    await call.event({ type: 'response.done', response: { status: 'completed', output: [offer, game] } });
    tick();
    expect(camera).toEqual(['offered']);
    expect(sent).toEqual([]);
    call.photo('data:image/jpeg;base64,example');
    tick();
    expect(JSON.stringify(sent)).toContain('input_image');
  });

  test('Stop cuts Nova off only while it answers or plays, and a late Stop is no failure', async (): Promise<void> => {
    const statuses: string[] = [];
    const sent: unknown[] = [];
    const call = voiceConversation({
      send(value: unknown): void { sent.push(value); }, camera(): void {}, status(value: string): void { statuses.push(value); },
      schedule(): void {}, cancel(): void {},
    });
    call.interrupt();
    expect(sent).toEqual([]);
    await call.event({ type: 'response.created' });
    await call.event({ type: 'output_audio_buffer.started' });
    call.interrupt();
    expect(sent).toEqual([{ type: 'response.cancel' }, { type: 'output_audio_buffer.clear' }]);
    await call.event({ type: 'error', error: { code: 'response_cancel_not_active' } });
    expect(statuses).not.toContain('failed');
  });

  test('moves update the live context without interrupting a speaker or sending private card text', async (): Promise<void> => {
    const { call, sent, tick } = connection();
    await call.event({ type: 'output_audio_buffer.started' });
    call.interaction('drop:key:b-0', '31');
    call.interaction('drop:key:b-0', '313');
    tick();
    expect(sent).toHaveLength(0);
    await call.event({ type: 'output_audio_buffer.stopped' });
    tick();
    expect(JSON.stringify(sent[0])).toContain('4, 2, 4');
    expect(sent[1]).toEqual(expect.objectContaining({ type: 'response.create' }));
    call.interaction('design:key:b-0', '{"note":"personal","score":5}');
    tick();
    expect(JSON.stringify(sent[2])).toContain('score');
    expect(JSON.stringify(sent)).not.toContain('personal');
    call.interaction('drop:key:b-0', '3131');
    call.close();
    tick();
    expect(sent).toHaveLength(3);
  });

  function connection(): {
    call: ReturnType<typeof voiceConversation>; sent: unknown[]; tick: () => void; camera: string[];
  } {
    const sent: unknown[] = [];
    const camera: string[] = [];
    let queued: (() => void) | undefined;
    const call = voiceConversation({
      send(value: unknown): void { sent.push(value); },
      schedule(callback: () => void): void { queued = callback; },
      cancel(): void { queued = undefined; },
      camera(): void { camera.push('offered'); },
      status(): void {},
    });
    return { call, sent, camera, tick(): void { const callback = queued; queued = undefined; callback?.(); } };
  }

  test('the audio tracks stay on the peer connection and hang-up releases the microphone', async (): Promise<void> => {
    const track = { enabled: true, stopped: false, stop(): void { this.stopped = true; } };
    const input = { getTracks: () => [track], getAudioTracks: () => [track] };
    const audio = { srcObject: null };
    const messages: unknown[] = [];
    const remote: unknown[] = [];
    const outgoing: unknown[] = [];
    let closed = false;
    let peer: Peer;
    class Peer {
      ontrack?: (e: { track: string }) => void;
      constructor() { peer = this; }
      createDataChannel(label: string): object { expect(label).toBe('oai-events'); return {}; }
      addTrack(item: unknown): void { outgoing.push(item); }
      createOffer(): object { return { sdp: 'offer' }; }
      setLocalDescription(): void {}
      setRemoteDescription(item: unknown): void { remote.push(item); }
      close(): void { closed = true; }
    }
    const host = {
      voice: undefined as { mute(on: boolean): void; end(): void } | undefined,
      RTCPeerConnection: Peer,
      MediaStream: class { constructor(public tracks: string[]) {} },
      navigator: { mediaDevices: { getUserMedia(settings: { video: boolean }): object {
        expect(settings.video).toBe(false);
        return input;
      } } },
      document: { body: { append(): void {} }, createElement: () => audio },
      webkit: { messageHandlers: { voice: { postMessage(value: unknown): string { messages.push(value); return 'answer'; } } } },
    };
    await startDeviceVoice(host);
    expect(messages).toEqual([{ offer: 'offer' }]);
    expect(outgoing).toEqual([track]);
    expect(remote).toEqual([{ type: 'answer', sdp: 'answer' }]);
    peer!.ontrack!({ track: 'speaker' });
    expect(audio.srcObject).toMatchObject({ tracks: ['speaker'] });
    host.voice!.mute(true);
    expect(track.enabled).toBe(false);
    host.voice!.mute(false);
    expect(track.enabled).toBe(true);
    host.voice!.end();
    expect([closed, track.stopped, audio.srcObject]).toEqual([true, true, null]);
  });
});

// Each call in Sam's conversation with Nova: its key, status and the reason it ended
async function calls(sam: Api): Promise<Array<[string, string, string | null]>> {
  await synced(sam, 'nova-sam');
  return sam.read.voiceCalls('nova-sam').sort((a, b) => a._key.localeCompare(b._key)).map(c => [c._key, c.status, c.error ?? null]);
}

async function novaOf(person: string): Promise<Api> {
  const [api] = await people(harness, person);
  orThrow(await api!.ops.openAgentChat({ rootId: `nova-${person}` }));
  return api!;
}

type Fake = ReturnType<typeof fakeOpenAI>;

function worker(openai: Fake, options: Record<string, unknown> = {}): { settled: () => Promise<string>; stop: () => Promise<void> } {
  const outcomes: string[] = [];
  const waiters: Array<(outcome: string) => void> = [];
  const voice = startVoice({
    service: harness.dev.service, apiKey: async (): Promise<string> => 'sk-test', openai: openai.url, waitMs: 50, log: process.env.VOICE_LOG ? console.log : (): void => {},
    onSettled(_effect: unknown, outcome: string, error?: Error): void {
      if (error) {
        console.error(error);
      }
      if (process.env.VOICE_LOG) { console.log('settled', outcome); }
      const waiter = waiters.shift();
      if (waiter) {
        waiter(outcome);
      } else {
        outcomes.push(outcome);
      }
    },
    ...options,
  });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (!stopped) {
      stopped = true;
      await voice.stop();
    }
  };
  stops.push(stop);
  return {
    settled: (): Promise<string> => outcomes.length > 0 ? Promise.resolve(outcomes.shift()!) : new Promise(resolve => waiters.push(resolve)),
    stop,
  };
}

// OpenAI's call endpoint, which answers with call ids `rtc_1`, `rtc_2`… or refuses one call when asked, its hang-up endpoint, and the server's
// connection to a call, whose events the test sends and whose messages from the worker it reads
function fakeOpenAI() {
  let refusal = 0;
  const calls: unknown[] = [];
  const hungUp: string[] = [];
  const messages: unknown[] = [];
  const sockets: Array<ServerWebSocket<{ id: string; authorization: string }>> = [];
  const open = new Map<string, ServerWebSocket<{ id: string; authorization: string }>>();
  const server = Bun.serve<{ id: string; authorization: string }>({
    port: 0,
    async fetch(request, server): Promise<Response | undefined> {
      const url = new URL(request.url);
      if (url.pathname === '/v1/realtime') {
        const data = { id: url.searchParams.get('call_id')!, authorization: request.headers.get('authorization')! };
        return server.upgrade(request, { data }) ? undefined : new Response('Upgrade failed', { status: 400 });
      }
      if (url.pathname === '/v1/realtime/calls') {
        const form = await request.formData();
        calls.push({ authorization: request.headers.get('authorization'), sdp: form.get('sdp'), tools: JSON.parse(String(form.get('session'))).tools.map((t: { name: string }) => t.name) });
        if (refusal) {
          const status = refusal;
          refusal = 0;
          return new Response('{"error":{"message":"Busy"}}', { status });
        }
        return new Response('v=0\r\nanswer', { status: 201, headers: { location: `/v1/realtime/calls/rtc_${calls.length}` } });
      }
      const hangup = /^\/v1\/realtime\/calls\/([^/]+)\/hangup$/.exec(url.pathname);
      if (hangup) {
        hungUp.push(hangup[1]!);
        open.get(hangup[1]!)?.close();
        return new Response(null, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    },
    websocket: {
      open(socket): void {
        sockets.push(socket);
        open.set(socket.data.id, socket);
      },
      message(_socket, message): void {
        messages.push(JSON.parse(String(message)));
      },
      close(socket): void {
        open.delete(socket.data.id);
      },
    },
  });
  stops.push(() => server.stop(true));
  let joinedCount = 0;
  return {
    url: `${server.url.origin}/v1`,
    // Answer the next call with this status
    refuseNext(status: number): void {
      refusal = status;
    },
    calls,
    hungUp,
    // The next call the worker joined
    async joined(): Promise<ServerWebSocket<{ id: string; authorization: string }>> {
      const index = joinedCount++;
      await until(() => sockets.length > index);
      return sockets[index]!;
    },
    async received(count: number): Promise<unknown[]> {
      await until(() => messages.length >= count);
      return messages.splice(0, count);
    },
  };
}

async function until(done: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) {
      throw new Error(`Gave up waiting after ${timeoutMs} ms`);
    }
    await Bun.sleep(10);
  }
}
