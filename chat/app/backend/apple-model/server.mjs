// Chat's streaming /v1/chat/completions endpoint for the Mac's on-device model.
// Only the agent worker calls it. The app connects to the same chat server as usual.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempDisposableSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { gameCard, gamePrompt } from '../arcade.mjs';
import { chatPreview, wantsChatPreview } from '../chat-preview.mjs';
import { button, card as uiCard, matchCatalogExample } from '../mock-openai/catalog.mjs';
import { composeToolReply, planToolCall } from '../mock-openai/planner.mjs';

const RESULTS = 'Tool execution results:\n';
const TOO_BUSY = 'The model on this Mac is busy. Try sending your message again in a moment.';

export function startAppleModel({ port = 4412, generate } = {}) {
  const directory = generate ? undefined : mkdtempDisposableSync(join(tmpdir(), 'chat-apple-'));
  if (directory) {
    try {
      generate = compileModel(directory.path);
    } catch (e) {
      directory.remove();
      throw e;
    }
  }
  const active = new Set();
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions' || request.headers.origin ||
        request.headers.host !== `127.0.0.1:${server.address()?.port}` || request.headers['content-type'] !== 'application/json') {
      response.writeHead(403).end();
      return;
    }
    let turn;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 512 * 1024) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      turn = prepare(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch {
      response.writeHead(400).end('Expected a Chat request with a user message.');
      return;
    }

    if (response.destroyed) {
      return;
    }
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    const emit = delta => response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
    if (turn.call) {
      emit({ tool_calls: [{ index: 0, function: { name: turn.call.name, arguments: JSON.stringify(turn.call.arguments) } }] });
    } else if (turn.content) {
      emit({ content: turn.content });
    } else if (active.size >= 2) {
      emit({ content: TOO_BUSY });
    } else {
      active.add(controller);
      const timer = setTimeout(() => controller.abort(), 40_000);
      let started = false;
      try {
        await generate(turn, controller.signal, content => {
          if (!controller.signal.aborted) {
            const text = typeof content === 'string' ? content : renderCard(JSON.parse(content.card), turn);
            emit({ content: text });
            started = true;
          }
        });
      } catch {
        if (!response.destroyed) {
          const message = controller.signal.aborted ? TOO_BUSY : 'The model on this Mac couldn’t finish the reply. Try a shorter or differently worded message.';
          emit({ content: started ? `\n\n${message}` : message });
        }
      } finally {
        clearTimeout(timer);
        active.delete(controller);
      }
    }
    if (!response.destroyed) {
      response.end('data: [DONE]\n\n');
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', e => {
      directory?.remove();
      reject(e);
    });
    server.once('close', () => directory?.remove());
    server.listen(port, '127.0.0.1', () => {
      resolve({
        v1Url: `http://127.0.0.1:${server.address().port}/v1`,
        close: () => new Promise(done => {
          for (const controller of active) {
            controller.abort();
          }
          server.close(done);
          server.closeAllConnections();
        }),
      });
    });
  });
}

// The worker prefixes each user's message with their name. It sends tool
// results as a separate, unprefixed message after execution or refusal.
function prepare({ messages, model, tools = [] }) {
  const last = messages.at(-1);
  if (last?.role !== 'user' || typeof last.content !== 'string' || !last.content.trim()) {
    throw new Error('Missing prompt');
  }
  if (last.content.startsWith(RESULTS)) {
    return { content: composeToolReply(JSON.parse(last.content.slice(RESULTS.length))) };
  }
  const speaker = /^([^:\n]{1,32}):\s+/.exec(last.content);
  const prompt = last.content.slice(speaker?.[0].length ?? 0).replace(/^@nova\b[:,]?\s*/i, '').trim();
  const example = matchCatalogExample(prompt, { exactOnly: true });
  if (example && !/^(?:make a )?poll:/i.test(example.prompt)) {
    return { content: example.build(speaker?.[1] ?? 'there') };
  }

  // Only explicit chat commands can request tools. The worker still owns
  // approval and execution. Generated text can never execute a command.
  const available = new Set(tools.map(tool => tool.function?.name));
  const action = /^(?:(?:create |make )?(?:a )?poll[: ]|schedule |remind |remember |forget )/i;
  const lookup = /^(?:search (?:messages|for) |find messages |what did (?:we|they) say about |what do you remember|who(?:'s| is) here|conversation info)/i;
  if (action.test(prompt) || lookup.test(prompt)) {
    const planned = planToolCall(prompt, prompt.toLowerCase(), available);
    if (planned) {
      return { call: planned.call };
    }
  }

  // Foundation Models supplies the schema for each structured reply.
  const system = messages.find(message => message.role === 'system')?.content ?? '';
  const context = system.split('\n\n')
    .filter(part => !part.startsWith('Answer in Markdown:'))
    .join('\n\n')
    .replace(/\[model:[^\]]+\]/g, '');
  const short = model === 'mock-gpt-5-mini' || /\[voice\]/i.test(prompt);
  const selected = prompt.startsWith('How can I do these tasks? ');
  if (wantsChatPreview(prompt)) {
    return {
      instructions: 'Design a working two-person chat preview. Match the requested names, topic, language and color. Write a short opening exchange between the two people, like real text messages. Use a concrete plan or question and a natural reply. Omit labels, instructions, features and checklists.',
      prompt, history: [], presentation: 'chat', short,
    };
  }
  const game = gamePrompt(prompt, messages);
  if (game) {
    return {
      instructions: 'Design one original arcade game for the built-in 3D player. Choose flight to pilot a ship through rings, or maze to roll a marble to three gems. Give it an evocative two or three word name. Choose a sky, difficulty and varied course segments to match the request.',
      prompt: game, history: [], presentation: 'game', short,
    };
  }
  const presentation = selected ? 'text' : presentationFor(prompt);
  const instructions = [
    context,
    'You are Nova. Answer the latest message directly in its language. Omit speaker labels. Never claim you performed an action or searched outside this conversation.',
    context.includes('Remembered facts:') ? 'Use the remembered facts when relevant to this request.' : '',
    presentation === 'card' || presentation === 'questions' ? 'Chat displays your answer as native controls inside this conversation. Supply the content the reader can act on now. Omit instructions for creating interfaces or developing software.' :
      (short ? 'Reply in one or two short sentences.' : 'Use concise Markdown.'),
    selected ? 'Give one practical tip for each task named in the latest question. Answer in sentences without checkboxes.' :
      'Use plain text inside card fields. Respond to the current request without copying earlier examples.',
    /\b(code|typescript|javascript)\b/i.test(prompt) ? 'Use fenced code blocks for code samples.' : '',
  ].filter(Boolean).join('\n');
  // Use a fresh prompt for the questions. Previous attempts at asking for
  // an interface can otherwise make the questions about building software.
  if (presentation === 'questions') {
    return {
      instructions, history: [], presentation, short, showGames: /\bgen(?:erative)?[- ]?ui\b/i.test(prompt),
      prompt: 'Write three short questions a person could ask an assistant. Start the first with “How can I”, the second with “Should I” and the third with “Why does”. Pick a specific activity to plan, two alternatives to choose between, and a phenomenon in nature to explain. Each question should stand alone.',
    };
  }

  // Omit the demo's fixed kickoff table and, when the reader sends a
  // selection, the list of unselected tasks that would compete with it.
  const history = messages.slice(0, -1).filter(message => {
    if (message.role !== 'assistant') {
      return message.role === 'user';
    }
    if (selected && message.content.includes('[ ]')) {
      return false;
    }
    return !/^Action Plan\s+Item · Owner · Status\s+Kickoff & goals:/.test(message.content);
  });
  return { instructions, history, presentation, prompt: prompt.replace(/^\[voice\]\s*/i, ''), short };
}

// A request to use controls in this chat is different from a question about
// building an interface. Keep voice, source code and explanations in text.
function presentationFor(prompt) {
  if (/^(?:\[voice\]|What (?:is|does) |Tell me more about )|\b(?:plain text|no (?:cards?|ui)|markdown|json|code|swiftui|typescript|javascript|html|table)\b/i.test(prompt)) {
    return 'text';
  }
  const ui = /\b(?:gen(?:erative)?[- ]?ui|ui|user interface|interactive(?: (?:card|controls?|form|interface))?|tappable (?:card|buttons?))\b/i.exec(prompt);
  if (!ui) {
    return 'auto';
  }
  if (/^(?:what (?:are|does)|how (?:do|can|would) (?:i|we)|explain|describe|why)\b/i.test(prompt)) {
    return 'text';
  }
  const before = prompt.slice(0, ui.index).trim();
  if (before && !/\b(?:give|show|use|want|need|make|build|try|send|generate|create|draw|render|display|add|put|turn|with|as|example|interact|see|have|like|using)\b/i.test(before)) {
    return 'auto';
  }

  // Preserve the subject of “make that interactive” and “a UI for picking
  // hikes”. For an open-ended request, give the reader questions to tap.
  const after = prompt.slice(ui.index + ui[0].length).trim();
  const direct = /\b(?:interact(?:ion|ing)?|talk(?:ing)?|chat(?:ting)?|communicat(?:e|ion)) (?:directly )?(?:with|to) (?:you|nova|the assistant)\b/i.test(prompt);
  const refersBack = /\b(?:it|this|that|those|above|previous|these|answer|response|into|as|using|with|checklist|plan|choices|options)\b/i.test(before);
  const general = /^(?:(?:ui|user interface|for me|please|here|in (?:this )?chat|(?:that )?i can (?:interact with|use|tap)|to interact with|with buttons(?: i can tap)?)\s*)*[.!?]*$/i.test(after);
  return direct || (!refersBack && general) ? 'questions' : 'card';
}

async function streamReply(executable, turn, signal, send) {
  const child = spawn(executable, [], { signal, stdio: ['pipe', 'pipe', 'ignore'] });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.stdout.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Generation stopped')));
  });
  const lines = createInterface({ input: child.stdout });
  child.stdin.end(JSON.stringify(turn));
  const read = async () => {
    for await (const line of lines) {
      send(JSON.parse(line));
    }
  };
  await Promise.all([finished, read()]);
}

// The model writes the labels and details. Keep the controls and the messages
// their buttons can send in the app's vocabulary.
function renderCard(card, turn) {
  if (turn.presentation === 'chat') {
    return chatPreview(turn.prompt, card);
  }
  if (turn.presentation === 'game') {
    return gameCard(turn.prompt, card, crypto.randomUUID());
  }
  const clean = (value, limit) => Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, limit).join('');
  if (card.questions) {
    // A reader taps the question to ask it. Keep the address outside the
    // generated text so no question can be mistaken for a tool command.
    const lines = card.questions.map(value => {
      const question = clean(value, 120).replace(/[{}]/g, '');
      return [button(question, `Nova, ${question}`, 'secondary')];
    });
    if (turn.showGames) {
      lines.push([button('Fly in 3D', 'Make me a 3D flying game in space'), button('Marble maze', 'Make me a marble maze under the northern lights')]);
    }
    return uiCard('Ask Nova', 'neutral', lines);
  }
  const choices = Array.isArray(card.options);
  const lines = choices
    ? card.options.map(option => [{ kind: 'choice', name: 'pick', text: clean(option.label, 80), sub: clean(option.reason, 180) }])
    : card.tasks.map(task => [{ kind: 'check', text: clean(task, 140) }]);
  lines.push([choices
    ? { kind: 'button', style: 'primary', text: 'Tell me more', send: 'Tell me more about {pick}.' }
    : { kind: 'button', style: 'primary', text: 'Help with selected tasks', send: 'How can I do these tasks? {checked}' }]);
  return uiCard(clean(card.title, 90), 'neutral', lines);
}

function compileModel(directory) {
  const executable = join(directory, 'reply');
  const build = spawnSync('xcrun', ['swiftc', '-parse-as-library', '-target', 'arm64-apple-macosx26.4', join(import.meta.dirname, 'Reply.swift'), '-o', executable], { stdio: 'inherit' });
  if (build.status !== 0 || spawnSync(executable, ['--check'], { stdio: 'inherit' }).status !== 0) {
    throw new Error('Cannot start the local model. Use an Apple silicon Mac with macOS 26.4 or later, Xcode and Apple Intelligence enabled.');
  }
  return (turn, signal, send) => streamReply(executable, turn, signal, send);
}

if (import.meta.main) {
  const model = await startAppleModel();
  console.log(`Chat’s on-device model is listening at ${model.v1Url}`);
  await new Promise(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await model.close();
}
