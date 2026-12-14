// Only the app's own voice view loads this file. Generated cards are sandboxed
// separately and have no access to the peer connection or the camera. The
// server joins the call too: it saves the transcript and cards and answers
// Nova's tools, so this side only plays, listens and reports what the person
// does with a card.
export function voiceConversation({ send, status, camera, schedule = setTimeout, cancel = clearTimeout }) {
  let speaking = false;
  let responding = false;
  let playing = false;
  let pending = '';
  let resume = false;
  let timer;
  let closed = false;
  let lastComment = -Infinity;

  function post(type, fields = {}) {
    if (!closed) {
      send({ type, ...fields });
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

  async function event(e) {
    if (closed) {
      return;
    }
    switch (e.type) {
      case 'session.created': status('listening'); break;
      case 'input_audio_buffer.speech_started':
        speaking = true;
        status('hearing');
        break;
      case 'input_audio_buffer.speech_stopped':
        speaking = false;
        status('waiting');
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
      case 'response.done':
        responding = false;
        if (e.response.status === 'completed' && e.response.output.some(item => item.type === 'function_call' && item.name === 'offer_camera')) {
          camera();
        } else if (e.response.status === 'failed') {
          status('failed');
        }
        break;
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
