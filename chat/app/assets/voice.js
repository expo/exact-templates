// Only the app's own voice view loads this file. Generated cards are sandboxed
// separately and have no access to the peer connection or the camera.
export function voiceConversation({ send, save, status, camera, schedule = setTimeout, cancel = clearTimeout }) {
  let speaking = false;
  let responding = false;
  let playing = false;
  let pending = '';
  let resume = false;
  let timer;
  let closed = false;
  let lastComment = -Infinity;
  const calls = new Set();
  const turns = new Map();
  const waiting = new Map();
  let writes = Promise.resolve();

  function post(type, fields = {}) {
    if (!closed) {
      send({ type, ...fields });
    }
  }

  function enqueue(item) {
    const saved = writes.then(() => save(item));
    writes = saved.catch(() => status('unsaved'));
    return saved;
  }

  // Transcription can complete after the answer. Reserve each person's
  // place at speech start and flush completed items in conversation order.
  function flush() {
    for (const [id, item] of turns) {
      if (item === undefined) {
        break;
      }
      turns.delete(id);
      if (item?.kind === 'card') {
        enqueue({ id, kind: 'card', card: item.card }).then(item.resolve, item.reject);
      } else if (item) {
        enqueue({ id, kind: 'transcript', ...item });
      }
    }
  }

  function react() {
    cancel(timer);
    if (closed || speaking || responding || playing || (!pending && !resume)) {
      return;
    }
    timer = schedule(() => {
      if (speaking || responding || playing || closed) {
        return;
      }
      const instruction = pending;
      pending = '';
      if (instruction) {
        post('conversation.item.create', { item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'UI observation: ' + instruction }] } });
      }
      // Keep every final position in context. Space out unsolicited remarks
      // and let a spoken question take priority over commentary.
      if (resume || (instruction && Date.now() - lastComment > 12000)) {
        post('response.create', resume ? {} : { response: {
          instructions: 'React briefly to the latest UI observation like a friend. No tools. Mention one concrete detail. Keep it to one short sentence.',
          tool_choice: 'none',
        } });
        lastComment = Date.now();
      }
      resume = false;
    }, resume ? 0 : 650);
  }

  async function tool(item) {
    if (calls.has(item.call_id)) {
      return;
    }
    calls.add(item.call_id);
    let output = { error: 'Unsupported action' };
    try {
      if (item.name === 'show_ui') {
        const card = JSON.parse(item.arguments);
        await new Promise((resolve, reject) => {
          turns.set(item.call_id, { kind: 'card', card, resolve, reject });
          flush();
        });
        output = { displayed: true };
      } else if (item.name === 'offer_camera') {
        camera();
        output = { offered: true, shared: false };
      }
    } catch {
      output = { error: 'Could not display this card. Try a simpler interface.' };
    }
    post('conversation.item.create', { item: { type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(output) } });
  }

  async function event(e) {
    if (closed) {
      return;
    }
    switch (e.type) {
      case 'session.created': status('listening'); break;
      case 'input_audio_buffer.speech_started':
        speaking = true;
        turns.set(e.item_id, undefined);
        status('hearing');
        break;
      case 'input_audio_buffer.speech_stopped':
        speaking = false;
        // Release later turns if the provider loses a transcription event
        if (turns.has(e.item_id)) {
          waiting.set(e.item_id, schedule(() => {
            waiting.delete(e.item_id);
            turns.delete(e.item_id);
            status('unsaved');
            flush();
          }, 15000));
        }
        status('waiting');
        break;
      case 'conversation.item.input_audio_transcription.completed':
      case 'conversation.item.input_audio_transcription.failed':
        cancel(waiting.get(e.item_id));
        waiting.delete(e.item_id);
        turns.set(e.item_id, e.transcript?.trim() ? { role: 'user', text: e.transcript.trim() } : null);
        if (e.type.endsWith('.failed')) {
          status('unsaved');
        }
        flush();
        break;
      case 'response.created':
        responding = true;
        break;
      case 'output_audio_buffer.started':
        playing = true;
        if (!speaking) {
          status('speaking');
        }
        break;
      case 'output_audio_buffer.cleared':
      case 'output_audio_buffer.stopped':
        playing = false;
        if (!speaking) {
          status('listening');
        }
        break;
      case 'response.done': {
        responding = false;
        if (e.response.status === 'completed') {
          const tasks = [];
          for (const item of e.response.output) {
            if (item.type === 'function_call') {
              tasks.push(tool(item));
            } else if (item.type === 'message' && item.role === 'assistant') {
              const text = item.content.filter(p => p.type === 'audio' || p.type === 'output_audio').map(p => p.transcript).join(' ').trim();
              if (text) {
                turns.set(item.id, { role: 'assistant', text });
                flush();
              }
            }
          }
          if (tasks.length) {
            await Promise.all(tasks);
            resume = true;
          }
        } else if (e.response.status === 'failed') {
          status('failed');
        }
        break;
      }
      case 'error':
        if (e.error?.code !== 'conversation_already_has_active_response') {
          status('failed');
        }
        break;
    }
    react();
  }

  function interaction(key, value) {
    if (key.startsWith('drop:') && /^[0-6]{0,42}$/.test(value)) {
      pending = 'Drop Four. Columns in order: ' + (Array.from(value, n => Number(n) + 1).join(', ') || 'empty board');
    } else if (key.startsWith('board:') && /^[ps][0-9a-z]{0,25}$/.test(value)) {
      pending = 'Line game. Zero-based squares in row order: ' + value.slice(1);
    } else if (key.startsWith('ui:') && /^b-\d+\.\d+\.\d+$/.test(value)) {
      pending = 'Choice ' + (Number(value.split('.')[1]) + 1) + ' selected';
    } else if (/^(ui|chk):/.test(key) && /^[a-zA-Z0-9.-]{1,60}$/.test(value)) {
      pending = 'Card control ' + key.split(':').at(-1) + ' changed to ' + value;
    } else if (key.startsWith('design:')) {
      // Exclude typed strings, nested objects and other private design state
      const fields = Object.entries(JSON.parse(value) ?? {}).filter(([name, v]) =>
        /^[a-z][a-z0-9_]{0,31}$/i.test(name) && ['boolean', 'number'].includes(typeof v)).slice(0, 10);
      pending = 'Interface updated. ' + JSON.stringify(Object.fromEntries(fields));
    }
    react();
  }

  return {
    event, interaction,
    photo(image) {
      post('conversation.item.create', { item: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: image }] } });
      resume = true;
      react();
    },
    close() {
      closed = true;
      cancel(timer);
      waiting.forEach(handle => cancel(handle));
      waiting.clear();
      turns.clear();
    },
  };
}

export async function startVoice(host = window) {
  const native = message => host.webkit.messageHandlers.voice.postMessage(message);
  const status = state => native({ state });
  const peer = new host.RTCPeerConnection();
  const channel = peer.createDataChannel('oai-events');
  const audio = host.document.createElement('audio');
  audio.autoplay = true;
  host.document.body.append(audio);
  let stopped = false;
  let stream;
  const session = voiceConversation({
    status, send: event => channel.send(JSON.stringify(event)),
    camera: () => status('camera'),
    save: item => native({ item }),
  });
  function end() {
    stopped = true;
    session.close();
    stream?.getTracks().forEach(track => track.stop());
    peer.close();
    audio.srcObject = null;
  }
  host.voice = {
    end,
    mute(on) { stream?.getAudioTracks().forEach(t => { t.enabled = !on; }); },
    interaction: session.interaction,
    photo: session.photo,
  };
  peer.ontrack = ({ track }) => { audio.srcObject = new host.MediaStream([track]); };
  channel.onmessage = ({ data }) => session.event(JSON.parse(data)).catch(() => status('failed'));
  channel.onclose = () => { if (!stopped) { status('failed'); } };
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === 'failed') {
      status('failed');
    }
  };
  try {
    stream = await host.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
    if (stopped) {
      end();
      return;
    }
    peer.addTrack(stream.getAudioTracks()[0], stream);
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const sdp = await native({ offer: offer.sdp });
    if (!stopped) {
      await peer.setRemoteDescription({ type: 'answer', sdp });
    }
  } catch (e) {
    end();
    status(e.name === 'NotAllowedError' ? 'denied' : 'failed');
  }
}
