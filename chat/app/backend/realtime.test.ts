import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { startVoice, voiceConversation } from '../assets/voice.js';
import { parseFormatting } from '../formatting';
import { orThrow } from './generated';
import { voiceServer } from './realtime.mjs';
import { people, synced, useDev } from './test/dev';

const harness = useDev();

test('a paired device negotiates audio and saves only transcripts and validated cards in its own chat', async (): Promise<void> => {
  const [sam] = await people(harness, 'sam');
  orThrow(await sam!.ops.openAgentChat({ rootId: 'nova-sam' }));
  const proof = 'a'.repeat(64);
  const requests: FormData[] = [];
  const logged: string[] = [];
  const handle = voiceServer({
    apiKey: async (): Promise<string> => 'fixture', device: createHash('sha256').update(proof).digest('hex').slice(0, 32), ops: harness.service.ops, log: (line: string): number => logged.push(line),
    async request(_url: string, init: { body: FormData }): Promise<Response> {
      requests.push(init.body);
      return new Response('v=0\r\nm=audio 1');
    },
  });
  function post(path: string, fields: object, token = proof): Promise<Response> {
    const body = JSON.stringify({ persona: 'sam', ...fields });
    return handle(new Request('https://chat.example/voice/' + path, {
      method: 'POST', body,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    }));
  }
  const sdp = 'v=0\r\nm=audio 9';
  expect((await post('call', { sdp }, 'b'.repeat(64))).status).toBe(403);
  expect((await post('call', { sdp }, 'b'.repeat(64))).status).toBe(403);
  expect(logged).toEqual([expect.stringContaining('CHAT_VOICE_DEVICE=' + createHash('sha256').update('b'.repeat(64)).digest('hex').slice(0, 32))]);
  expect((await post('call', { sdp, persona: 'alex' })).status).toBe(403);
  expect((await post('call', { sdp: sdp + '\r\nm=video 9' })).status).toBe(400);
  expect(requests).toHaveLength(0);
  const answer = await (await post('call', { sdp })).json();
  expect(Object.keys(answer).sort()).toEqual(['sdp', 'session']);
  const config = JSON.parse(String(requests[0]!.get('session')));
  expect(config.tools.map((tool: { name: string }): string => tool.name)).toEqual(['show_ui', 'offer_camera']);
  expect(config.audio.input.turn_detection.interrupt_response).toBe(true);
  const turn = { session: answer.session, id: 'u', kind: 'transcript', role: 'user', text: 'Make a game.' };
  expect((await post('item', { ...turn, session: 'late' })).status).toBe(403);
  expect((await post('item', { ...turn, kind: 'audio', data: 'a waveform' })).ok).toBe(false);
  expect((await post('item', { ...turn, kind: 'card', card: { kind: 'program', program: '<html>' } })).ok).toBe(false);
  for (const item of [turn, turn, { ...turn, id: 'a', role: 'assistant', text: 'Your turn.' },
    { session: answer.session, id: 'game', kind: 'card', card: { kind: 'drop_four' } }]) {
    expect((await post('item', item)).ok).toBe(true);
  }
  await synced(sam!, 'nova-sam');
  const rows = sam!.read.messages('nova-sam').sort((a, b): number => a.ordinal - b.ordinal);
  expect(rows.map(row => row.body)).toEqual(['Make a game.', 'Your turn.', 'Drop four\nInteractive design']);
  expect(parseFormatting(rows[2]!.formatting).blocks[0]?.board.rows).toHaveLength(6);
  expect(sam!.read.agentRuns('nova-sam')).toHaveLength(0);
});

test('a delayed transcript stays ahead of the answer, even when the assistant finishes first', async (): Promise<void> => {
  const { call, saved, sent, tick, camera } = connection();
  await call.event({ type: 'input_audio_buffer.speech_started', item_id: 'turn' });
  await call.event({ type: 'input_audio_buffer.speech_stopped', item_id: 'turn' });
  await call.event({ type: 'response.output_audio.delta', delta: 'audio bytes' });
  const message = { id: 'answer', type: 'message', role: 'assistant', content: [{ type: 'audio', transcript: 'Hello.' }] };
  await call.event({ type: 'response.done', response: { status: 'completed', output: [message] } });
  expect(saved).toHaveLength(0);
  await call.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'turn', transcript: 'Hi.' });
  const offer = { type: 'function_call', call_id: 'lens', name: 'offer_camera' };
  const game = { type: 'function_call', call_id: 'play', name: 'show_ui', arguments: '{"kind":"drop_four"}' };
  await call.event({ type: 'response.done', response: { status: 'completed', output: [offer, game, game] } });
  expect(saved).toEqual([
    { id: 'turn', kind: 'transcript', role: 'user', text: 'Hi.' },
    { id: 'answer', kind: 'transcript', role: 'assistant', text: 'Hello.' },
    { id: 'play', kind: 'card', card: { kind: 'drop_four' } },
  ]);
  expect(camera).toEqual(['offered']);
  expect(JSON.stringify(sent)).not.toContain('input_image');
  tick();
  call.photo('data:image/jpeg;base64,example');
  tick();
  expect(JSON.stringify(sent)).toContain('input_image');
  expect(JSON.stringify(saved)).not.toContain('image');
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
  call: ReturnType<typeof voiceConversation>; saved: unknown[]; sent: unknown[]; tick: () => void; camera: string[];
} {
  const saved: unknown[] = [];
  const sent: unknown[] = [];
  const camera: string[] = [];
  let queued: (() => void) | undefined;
  const call = voiceConversation({
    send(value: unknown): void { sent.push(value); },
    save(value: unknown): void { saved.push(value); },
    schedule(callback: () => void): void { queued = callback; },
    cancel(): void { queued = undefined; },
    camera(): void { camera.push('offered'); },
    status(): void {},
  });
  return { call, saved, sent, camera, tick(): void { const callback = queued; queued = undefined; callback?.(); } };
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
  await startVoice(host);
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
