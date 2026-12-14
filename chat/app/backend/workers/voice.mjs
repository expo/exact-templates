// Nova's live voice calls (`voice.call`, `voice.end`). A call's audio runs between the caller's device and OpenAI over
// WebRTC; this worker sets the call up and follows it, and holds the API key, which never leaves it. It sends the
// app's offer to OpenAI's Realtime API and writes OpenAI's answer (`voiceAnswered`, which acks the effect). It then
// joins the call from the server (https://platform.openai.com/docs/guides/realtime-server-controls) to write both
// sides' words and Nova's cards into the conversation in the order they were said, to answer Nova's tools, and to end
// the call at its limits or when the device changes the session.
//
//   SNAPBACK6_URL=http://127.0.0.1:4400 SNAPBACK6_SERVICE_TOKEN=… CHAT_VOICE_KEYCHAIN=OPENAI_API_KEY bun workers/voice.mjs

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { EFFECTS, createServiceApi } from '../generated.ts';
import { session, voiceKey, voiceMessage } from '../realtime.mjs';
import { logError, runFromEnvironment, watch } from './lib/service.mjs';

/** What calls may spend: the minutes a call lasts, each person's calls a day and wait between calls, and calls at once */
export const LIMITS = { minutes: 15, callsPerDay: 30, gapMs: 5000, atOnce: 3 };

/**
 * Starts taking calls. `apiKey()` gives the Realtime key as each call starts; without it every call is refused. A
 * call that a worker before this one left live is hung up, from `data/voice-calls.json` in `projectDir`.
 * `onSettled(effect, outcome, error?)` hears `answered`, `refused` (the call ended with the reason the caller reads),
 * `gone` (the call ended or was hung up before it connected), `hung-up`, `not-here` or `failed`.
 */
export function startVoice({
  service,
  apiKey,
  model,
  projectDir,
  limits = LIMITS,
  openai = 'https://api.openai.com/v1',
  request = fetch,
  connect = (url, key) => new WebSocket(url, { headers: { authorization: `Bearer ${key}` } }),
  waitMs = 15_000,
  now = Date.now,
  onSettled,
  onError = logError('voice'),
  log = console.log,
}) {
  const api = createServiceApi(service);
  // The calls this worker follows, by their keys, and each person's calls today
  const calls = new Map();
  const people = new Map();
  const ledger = projectDir ? join(projectDir, 'data', 'voice-calls.json') : undefined;
  const leftovers = hangUpLeftovers();
  // Short leases, renewed while a call is handled, bring back soon an effect that a stopped worker held
  const started = watch(service, { opTags: [EFFECTS.VOICE_CALL], acked: ['answered', 'refused'], onSettled, waitMs, onError, leaseMs: 10_000, maxAttempts: 2 },
    effect => start(effect));
  const ended = watch(service, { opTags: [EFFECTS.VOICE_END], onSettled, waitMs, onError, leaseMs: 5_000 }, effect => end(effect.payload));
  return {
    async stop() {
      await Promise.all([started.stop(), ended.stop()]);
      await Promise.all([...calls.values()].map(call => hangUp(call, 'Nova’s server stopped.')));
      await leftovers;
    },
  };

  async function start(effect) {
    const { chat, key } = effect.payload;
    const ack = { ackEffectId: effect.effectId, leaseToken: effect.leaseToken };
    const refuse = async (error) => {
      const refused = await api.ops.voiceEnded(chat, { key, failed: true, error }, ack);
      if (!refused.accepted && refused.code !== 'ENDED') {
        throw new Error(`voiceEnded refused: ${refused.code} ${refused.detail ?? ''}`.trim());
      }
      return refused.accepted ? 'refused' : 'gone';
    };
    const { data } = await service.queryFn('voiceCall', { partition: `root:chats:${chat}`, key });
    const row = data?.row;
    if (row?.status !== 'connecting') {
      return 'gone';
    }
    const refusal = admit(row.started_by, row.offer);
    if (refusal) {
      return refuse(refusal);
    }
    let secret;
    try {
      secret = await apiKey();
    } catch (e) {
      log(`Voice: no API key: ${e.message}`);
      return refuse('Voice isn’t set up on this server.');
    }
    let answer;
    let callId;
    try {
      const form = new FormData();
      form.set('sdp', row.offer);
      form.set('session', JSON.stringify(session(model)));
      const response = await request(`${openai}/realtime/calls`, {
        method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${secret}` },
      });
      if (!response.ok) {
        log(`Voice: OpenAI refused a call: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
        return refuse(response.status === 429 ? 'OpenAI is busy. Try again in a moment.' : 'OpenAI couldn’t start the call. Try again later.');
      }
      answer = await response.text();
      callId = response.headers.get('location')?.split('/').pop();
    } catch (e) {
      log(`Voice: couldn’t reach OpenAI: ${e.message}`);
      return refuse('Nova’s server couldn’t reach OpenAI. Try again.');
    }
    if (!callId) {
      log('Voice: OpenAI answered a call without its id, so the server can’t follow or end it');
      return refuse('OpenAI couldn’t start the call. Try again later.');
    }
    const call = { chat, key, person: row.started_by, callId, secret };
    calls.set(key, call);
    record();
    const answered = await api.ops.voiceAnswered(chat, { key, answer }, ack);
    if (!answered.accepted) {
      // The caller hung up while the call connected
      await hangUp(call, null);
      return 'gone';
    }
    follow(call);
    return 'answered';
  }

  // Why a person may not start a call now, in words for them, or nothing, when the call counts as one of theirs
  function admit(person, offer) {
    if (!apiKey) {
      return 'Voice isn’t set up on this server.';
    }
    if (typeof offer !== 'string' || !offer.startsWith('v=0') || !offer.includes('m=audio ') || offer.includes('m=video ')) {
      return 'This call’s setup isn’t supported.';
    }
    if ([...calls.values()].some(call => call.person === person)) {
      return 'You’re already in a call with Nova.';
    }
    if (calls.size >= limits.atOnce) {
      return 'Nova is on too many calls. Try again soon.';
    }
    const at = now();
    const day = Math.floor(at / 86_400_000);
    const used = people.get(person);
    if (used && at - used.last < limits.gapMs) {
      return 'Wait a moment before calling again.';
    }
    if (used?.day === day && used.count >= limits.callsPerDay) {
      return 'You’ve made today’s calls with Nova. Try again tomorrow.';
    }
    people.set(person, { day, count: used?.day === day ? used.count + 1 : 1, last: at });
  }

  // Joins the call from the server and follows it until it ends
  function follow(call) {
    const socket = connect(`${openai.replace(/^http/, 'ws')}/realtime?call_id=${encodeURIComponent(call.callId)}`, call.secret);
    call.socket = socket;
    call.conversation = transcript({
      send: event => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(event)),
      save: (id, item) => save(call, id, item),
      changed: setup => {
        const ours = session(model);
        if (setup?.instructions !== ours.instructions || JSON.stringify((setup?.tools ?? []).map(t => t.name)) !== JSON.stringify(ours.tools.map(t => t.name))) {
          log(`Voice: call ${call.key} changed its session, so the server hung up`);
          void hangUp(call, 'The call’s setup changed, so Nova hung up.', true);
        }
      },
      log,
    });
    socket.addEventListener('message', message => {
      let event;
      try {
        event = JSON.parse(String(message.data));
      } catch {
        return;
      }
      call.conversation.event(event).catch(e => log(`Voice: call ${call.key}: ${e.message}`));
    });
    socket.addEventListener('close', () => void finish(call));
    call.timer = setTimeout(() => void hangUp(call, `The call reached its ${limits.minutes}-minute limit.`), limits.minutes * 60_000);
  }

  // Saves what was said or shown, once, under a key of its own; whether there was anything to save
  async function save(call, id, item) {
    const message = await voiceMessage(item, call.person);
    if (!message) {
      return false;
    }
    const key = 'voice-' + createHash('sha256').update(`${call.callId}/${id}`).digest('hex').slice(0, 32);
    const saved = await api.ops.importMessage(call.chat, { ...message, at: Date.now(), key });
    if (!saved.accepted && saved.code !== 'KEY_TAKEN') {
      throw new Error(`importMessage refused: ${saved.code} ${saved.detail ?? ''}`.trim());
    }
    return true;
  }

  async function end({ key }) {
    const call = calls.get(key);
    if (!call) {
      return 'not-here';
    }
    await hangUp(call, null);
    return 'hung-up';
  }

  // Ends the call at OpenAI, then here, for the reason given first: OpenAI closes the call's connection before its
  // hang-up answers
  function hangUp(call, reason, failed = false) {
    call.why ??= { failed, reason };
    call.ending ??= (async () => {
      try {
        const response = await request(`${openai}/realtime/calls/${encodeURIComponent(call.callId)}/hangup`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${call.secret}` },
        });
        await response.body?.cancel();
        if (!response.ok && response.status !== 404) {
          log(`Voice: OpenAI didn’t hang up call ${call.key}: HTTP ${response.status}`);
        }
      } catch (e) {
        log(`Voice: couldn’t hang up call ${call.key}: ${e.message}`);
      }
      await finish(call);
    })();
    return call.ending;
  }

  // Saves what the call still holds and ends it in the conversation, once, for the reason it was hung up if it was
  async function finish(call) {
    if (call.finished) {
      return;
    }
    call.finished = true;
    const { failed = false, reason: error = null } = call.why ?? {};
    clearTimeout(call.timer);
    calls.delete(call.key);
    record();
    await call.conversation?.close();
    call.socket?.close();
    const ended = await api.ops.voiceEnded(call.chat, { key: call.key, failed, error }).catch(e => ({ accepted: false, code: e.message }));
    if (!ended.accepted && ended.code !== 'ENDED') {
      log(`Voice: couldn’t end call ${call.key}: ${ended.code}`);
    }
  }

  // Hangs up the calls a worker before this one left live, which nothing follows any more
  async function hangUpLeftovers() {
    if (!ledger) {
      return;
    }
    let left = [];
    try {
      left = JSON.parse(readFileSync(ledger, 'utf8'));
    } catch {
      // No calls were left
    }
    record();
    if (left.length === 0 || !apiKey) {
      return;
    }
    const secret = await apiKey().catch(() => '');
    await Promise.all(left.map(({ chat, key, callId }) => hangUp({ chat, key, callId, secret }, 'Nova’s server restarted.')));
  }

  function record() {
    if (ledger) {
      mkdirSync(dirname(ledger), { recursive: true });
      writeFileSync(ledger, JSON.stringify([...calls.values()].map(({ chat, key, callId }) => ({ chat, key, callId }))));
    }
  }
}

/**
 * What a call says, from its server events: each side's words and Nova's cards, handed to `save(id, item)` in the
 * order they were said, though a person's words are transcribed after Nova starts to answer. It answers Nova's tools
 * with `send`, and hands `changed` a session that someone changed. `close()` resolves once what it holds is saved.
 */
export function transcript({ send, save, changed, log = console.log, schedule = setTimeout, cancel = clearTimeout }) {
  // Each turn by its conversation item, in order: what to save, `undefined` until that is known, `null` for nothing
  const turns = new Map();
  const waiting = new Map();
  const answered = new Set();
  let writes = Promise.resolve();
  let closed = false;

  function flush() {
    for (const [id, item] of turns) {
      if (item === undefined) {
        break;
      }
      turns.delete(id);
      if (item) {
        const saved = writes.then(() => save(id, item));
        writes = saved.catch(e => log(`Voice: couldn’t save a turn: ${e.message}`));
        if (item.kind === 'card') {
          saved.then(item.resolve, item.reject);
        }
      }
    }
  }

  async function tool(item) {
    if (answered.has(item.call_id)) {
      return;
    }
    answered.add(item.call_id);
    let output = { error: 'Unsupported action' };
    if (item.name === 'show_ui') {
      const failed = { error: 'Could not display this card. Try a simpler interface.' };
      try {
        const card = JSON.parse(item.arguments);
        // Hold the card's place among the turns as Nova showed it
        const shown = await new Promise((resolve, reject) => {
          turns.set(item.call_id, { kind: 'card', card, resolve, reject });
          flush();
        });
        output = shown ? { displayed: true } : failed;
      } catch {
        output = failed;
      }
    } else if (item.name === 'offer_camera') {
      // The app shows its camera button when it sees this call
      output = { offered: true, shared: false };
    }
    send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(output) } });
  }

  return {
    async event(e) {
      if (closed) {
        return;
      }
      switch (e.type) {
        case 'input_audio_buffer.speech_started':
          turns.set(e.item_id, undefined);
          break;
        case 'input_audio_buffer.speech_stopped':
          // Let later turns through if the provider loses a transcription
          if (turns.has(e.item_id) && turns.get(e.item_id) === undefined) {
            waiting.set(e.item_id, schedule(() => {
              waiting.delete(e.item_id);
              turns.delete(e.item_id);
              flush();
            }, 15_000));
          }
          break;
        case 'conversation.item.input_audio_transcription.completed':
        case 'conversation.item.input_audio_transcription.failed':
          cancel(waiting.get(e.item_id));
          waiting.delete(e.item_id);
          turns.set(e.item_id, e.transcript?.trim() ? { kind: 'transcript', role: 'user', text: e.transcript.trim() } : null);
          flush();
          break;
        case 'response.done': {
          if (e.response?.status !== 'completed') {
            break;
          }
          const tools = [];
          for (const item of e.response.output ?? []) {
            if (item.type === 'function_call') {
              tools.push(tool(item));
            } else if (item.type === 'message' && item.role === 'assistant') {
              const text = (item.content ?? []).filter(p => p.type === 'audio' || p.type === 'output_audio').map(p => p.transcript).join(' ').trim();
              if (text) {
                turns.set(item.id, { kind: 'transcript', role: 'assistant', text });
              }
            }
          }
          flush();
          if (tools.length > 0) {
            await Promise.all(tools);
            send({ type: 'response.create' });
          }
          break;
        }
        case 'session.updated':
          changed(e.session);
          break;
        case 'error':
          log(`Voice: OpenAI: ${e.error?.message ?? 'an error'}`);
          break;
      }
    },
    close() {
      closed = true;
      waiting.forEach(handle => cancel(handle));
      waiting.clear();
      turns.clear();
      return writes;
    },
  };
}

if (import.meta.main) {
  runFromEnvironment('voice', service => startVoice({
    service,
    apiKey: voiceKey({ file: process.env.CHAT_VOICE_KEY_FILE, keychain: process.env.CHAT_VOICE_KEYCHAIN }),
    model: process.env.CHAT_VOICE_MODEL,
  }));
}
