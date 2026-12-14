// Chat's streaming /v1/chat/completions endpoint for the Mac's on-device model.
// Only the agent worker calls it. The app connects to the same chat server as usual.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempDisposableSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { readBlock } from '../../blocks.ts';
import { answerText } from '../../formatting.ts';
import { gameCard, gamePrompt, lineGame } from '../arcade.mjs';
import { chatPreview, wantsChatPreview } from '../chat-preview.mjs';
import { button, card as uiCard, choice, matchCatalogExample, meter, metric, number } from '../mock-openai/catalog.mjs';
import { composeToolReply, planToolCall } from '../mock-openai/planner.mjs';
import { recordDesign } from '../studio/feedback.mjs';
import { designRequest, generateDesign } from '../studio/design.mjs';

const RESULTS = 'Tool execution results:\n';
const TOO_BUSY = 'The model on this Mac is busy. Try sending your message again in a moment.';

export function startAppleModel({ port = 4412, generate, feedbackDir } = {}) {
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
    let prompt;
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
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      turn = prepare(data);
      const last = data.messages.at(-1).content;
      prompt = last.startsWith(RESULTS) ? '' : promptOf(last);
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
    let answer = '';
    let failed = false;
    let requested = Boolean(turn.design);
    const rejected = [];
    const emit = delta => {
      answer += delta.content ?? '';
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
    };
    if (turn.call) {
      emit({ tool_calls: [{ index: 0, function: { name: turn.call.name, arguments: JSON.stringify(turn.call.arguments) } }] });
    } else if (turn.content) {
      emit({ content: turn.content });
    } else if (active.size >= 2) {
      failed = true;
      emit({ content: TOO_BUSY });
    } else {
      active.add(controller);
      const timer = setTimeout(() => controller.abort(), 40_000);
      let started = false;
      let generated = '';
      let written = 0;
      const flush = streaming => {
        const visible = answerText(generated, streaming);
        if (visible.length > written) {
          emit({ content: visible.slice(written) });
          written = visible.length;
        }
      };
      try {
        let design = turn.design;
        if (!design) {
          await generate(turn, controller.signal, content => {
            if (content?.design) {
              design = turn.prompt;
            } else if (typeof content?.nextStep === 'string') {
              flush(false);
              const text = content.nextStep.trim();
              if (started && !controller.signal.aborted && text && text.length <= 90 && text !== turn.prompt && !/[{}`\p{Cc}\p{Bidi_Control}]/u.test(text)) {
                emit({ content: '\n\n' + uiCard('', 'neutral', [[{ ...button(text, text, 'secondary'), name: 'novaNextStep' }]]) });
              }
            } else if (!controller.signal.aborted) {
              if (typeof content === 'string') {
                generated += content;
                flush(true);
              } else {
                emit({ content: renderCard(JSON.parse(content.card), turn) });
              }
              started = true;
            }
          });
          flush(false);
        }
        if (design && !controller.signal.aborted) {
          requested = true;
          const content = await generateDesign(design, generate, controller.signal, (source, problem) => rejected.push({ source, problem }));
          if (!controller.signal.aborted) {
            emit({ content });
          }
        }
      } catch {
        failed = true;
        if (!response.destroyed) {
          const message = controller.signal.aborted ? TOO_BUSY : 'The model on this Mac couldn’t finish the reply. Try a shorter or differently worded message.';
          emit({ content: started ? `\n\n${message}` : message });
        }
      } finally {
        clearTimeout(timer);
        active.delete(controller);
      }
    }
    if (!turn.call) {
      recordDesign(feedbackDir, { prompt, model: 'apple-foundation', response: answer, requested, failed: failed || controller.signal.aborted, rejected });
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

// The worker records both the question and a fixed acknowledgement for a
// poll. Repeated examples teach the model to append confirmations to ordinary
// replies. Keep each distinct question and its original request once.
function conversation(messages, keepPolls) {
  const history = [];
  const polls = new Set();
  for (const message of messages) {
    if (message.role !== 'assistant') {
      history.push(message);
      continue;
    }
    const last = history.at(-1);
    const request = history.at(-2);
    if (last?.role === 'assistant' && request?.role === 'user' &&
        message.content === composeToolReply([{ tool: 'create_poll', output: { question: last.content } }])) {
      if (!keepPolls || polls.has(request.content)) {
        history.splice(-2);
      }
      polls.add(request.content);
      continue;
    }
    history.push({ ...message, content: answerText(message.content) });
  }
  return history;
}

function promptOf(content) {
  return content.replace(/^[^:\n]{1,32}:\s+/, '').replace(/^@nova\b[:,]?\s*/i, '').trim();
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
  const prompt = promptOf(last.content);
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
  const design = designRequest(prompt, messages);
  if (design) {
    return { design };
  }
  // Outside an edit the readable summary is enough. The source can use
  // most of the on-device model's context on its own.
  messages = messages.map(message => message.role === 'assistant' && typeof message.content === 'string'
    ? { ...message, content: message.content.split('\n```ui\n')[0] } : message);
  if (wantsChatPreview(prompt)) {
    return {
      instructions: 'Design a working two-person chat preview. Match the requested names, topic, language and color. Write a short opening exchange between the two people, like real text messages. Use a concrete plan or question and a natural reply. Omit labels, instructions, features and checklists.',
      prompt, history: [], presentation: 'chat', short,
    };
  }
  const board = lineGame(prompt);
  if (board) {
    return { content: board };
  }
  const game = gamePrompt(prompt, messages);
  if (game) {
    return {
      instructions: 'Design one original arcade game for the built-in 3D player. Choose flight to pilot a ship through rings, or maze to roll a marble to three gems. Give it an evocative two or three word name. Choose a sky, difficulty and varied course segments to match the request.',
      prompt: game, history: [], presentation: 'game', short,
    };
  }
  const previous = messages.at(-2);
  const convert = previous?.role === 'assistant' && /^(?:can you )?(?:make|turn) (?:this|that|it|your (?:answer|reply)) (?:into something )?interactive[.?! ]*$/i.test(prompt);
  const presentation = selected ? 'text' : presentationFor(prompt);
  if (convert) {
    const original = messages.at(-3)?.content?.replace(/^[^:\n]{1,32}:\s+/, '') ?? '';
    const explain = /^(?:why\b|explain\b|what (?:is|are|does)\b|how (?:do|does)\b)/i.test(original);
    const source = previous.content.slice(0, 1600);
    return {
      instructions: 'Keep the same subject and language. Make an activity based on the content. Use the supplied information only.',
      prompt: explain ? `Ask me a quiz question about this explanation:\n${source}` : `Turn this into choices or tasks I can act on:\n${source}`,
      history: [], presentation: explain ? 'quiz' : 'card', short,
    };
  }
  const instructions = [
    context,
    'You are Nova. Answer the latest message directly in its language. Omit speaker labels. Never claim you performed an action or searched outside this conversation.',
    context.includes('Remembered facts:') ? 'Use the remembered facts when relevant to this request.' : '',
    presentation !== 'auto' && presentation !== 'text' ? 'Chat displays your answer as native controls inside this conversation. Supply the content the reader can act on now. Omit instructions for creating interfaces or developing software.' :
      (short ? 'Reply in one or two short sentences.' : 'Use concise Markdown.'),
    presentation === 'form' ? 'Build a tool the person can use immediately. Ask for one adjustable quantity and a choice among three alternatives. Never list development tasks.' : '',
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
  const history = conversation(messages.slice(0, -1), !greeting(prompt)).filter(message => {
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
function greeting(prompt) {
  return /^(?:hi|hey|hello|thanks|thank you|ok(?:ay)?|great|good (?:morning|evening))(?: nova)?[.,! ?]*$/i.test(prompt);
}

function presentationFor(prompt) {
  if (greeting(prompt)) {
    return 'text';
  }
  if (prompt.startsWith('Help me reach my goal for ')) {
    return 'checklist';
  }
  if (/^(?:\[voice\]|What (?:is|does) |Tell me more about )|\b(?:plain text|no (?:cards?|ui)|markdown|json|code|swiftui|typescript|javascript|html|table)\b/i.test(prompt)) {
    return 'text';
  }
  if (/\b(?:quiz(?: me)?|trivia|test my knowledge|flash ?cards?)\b/i.test(prompt)) {
    return 'quiz';
  }
  if (/\b(?:calculators?|split(?:ting)? (?:a |the |our |this )?(?:\$[\d.]+ )?(?:dinner |restaurant )?(?:bill|check|costs?)|tip calculator)\b/i.test(prompt)) {
    return 'calculator';
  }
  if (/\b(?:dashboard|progress|tracker|goal|target)\b/i.test(prompt) && /\d/.test(prompt)) {
    return 'goal';
  }
  if (/\b(?:make|build|design|generate|want|need|create|show|give|render|draw)\b.*\b(?:app(?:lication)?|tool|widget|picker|builder|generator|configurator|form|planner)\b/i.test(prompt)) {
    return 'form';
  }
  const ui = /\b(?:gen(?:erative)?[- ]?ui|ui|user interface|interactive(?: (?:card|controls?|form|interface))?|tappable (?:card|buttons?))\b/i.exec(prompt);
  if (!ui) {
    return /\b(?:choose between|compare|options|help me (?:pick|choose|decide)|checklist|packing list|shopping list|itinerary|tracker|dashboard|plan (?:my|a|our|the))\b/i.test(prompt) ? 'card' : 'auto';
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

const clean = (value, limit) => Array.from(value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim()).slice(0, limit).join('');

// The model writes the labels and details. Keep the controls and the messages
// their buttons can send in the app's vocabulary.
function renderCard(card, turn) {
  if (turn.presentation === 'chat') {
    return chatPreview(turn.prompt, card);
  }
  if (turn.presentation === 'game') {
    return gameCard(turn.prompt, card, crypto.randomUUID());
  }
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
  if (card.question) {
    const answers = card.alternatives.map(value => choice('answer', clean(value, 72)));
    answers.splice(crypto.getRandomValues(new Uint8Array(1))[0] % (answers.length + 1), 0,
      choice('answer', clean(card.correct, 72)));
    return uiCard(clean(card.question, 160), 'info', [
      ...answers.map(answer => [answer]),
      [{ kind: 'text', name: 'novaQuiz', value: clean(card.correct, 72), sub: clean(card.explanation, 180), text: 'Choose an answer to check it.' }],
      [button('Next question', 'Quiz me again on this topic. Ask a different question.')],
    ]);
  }
  const title = clean(card.title, 90).replace(/[{}]/g, '');
  if (card.target) {
    const progress = /\b(\d+)\s*(?:out of|of|\/)\s*(\d+)\b/i.exec(turn.prompt);
    const unit = clean(card.unit, 16);
    return calculatedCard(title, 'success', [
      [{ ...meter('Progress', '', 0, 'good'), name: 'novaProgress' }],
      [number('current', 'So far', progress ? Number(progress[1]) : card.current, 0, 100000, 1, unit)],
      [number('target', 'Goal', progress ? Number(progress[2]) : card.target, 1, 100000, 1, unit)],
      [button('Plan the rest', `Help me reach my goal for ${title}. I’m at {current} out of {target}.`)],
    ]);
  }
  if (card.operation) {
    return calculator(title, card, turn.prompt);
  }
  if (card.quantity) {
    const quantity = clean(card.quantity, 30).replace(/[{}]/g, '');
    const action = clean(card.action, 100).replace(/[{}]/g, '');
    const label = action && action.length <= 32 ? action : 'Use my choices';
    return uiCard(title, 'info', [
      [number('amount', quantity, card.amount, 1, 10000, 1, '')],
      ...card.options.map(o => [choice('pick', clean(o.label, 70), clean(o.reason, 120))]),
      [button(label, `Nova, ${action}. My choice for ${title} is {pick}. ${quantity}: {amount}.`)],
    ]);
  }
  const choices = Array.isArray(card.options);
  const lines = choices
    ? card.options.map(option => [{ kind: 'choice', name: 'pick', text: clean(option.label, 80), sub: clean(option.reason, 180) }])
    : card.tasks.map(task => [{ kind: 'check', text: clean(task, 140) }]);
  lines.push([choices
    ? { kind: 'button', style: 'primary', text: 'Tell me more', send: 'Tell me more about {pick}.' }
    : { kind: 'button', style: 'primary', text: 'Help with selected tasks', send: 'How can I do these tasks? {checked}' }]);
  return uiCard(title, 'neutral', lines);
}

// Include the initial result in the reply so previews and readers without
// live calculations also show the same figure as the interactive card.
function calculatedCard(title, tone, lines) {
  const block = readBlock({ kind: 'card', lines }, 0);
  const result = block.lines[0].leaves[0];
  const [[first], ...inputs] = lines;
  return uiCard(title, tone, [[{ ...first, value: result.value, percent: result.percent }], ...inputs]);
}

// A model can mistake the tip amount for its percentage. Use explicit
// quantities from a split request before the model's suggested values.
function calculator(title, card, prompt) {
  if (card.operation === 'split' || /\bsplit(?:ting)?\b.*\b(?:bill|check)\b/i.test(prompt)) {
    const total = /([$£€¥])\s*(\d+(?:,\d{3})*(?:\.\d+)?)/.exec(prompt);
    const count = /\b(\d+)\s+(?:people|persons?|friends?|diners?|ways?)\b/i.exec(prompt);
    const rate = /\b(\d+(?:\.\d+)?)\s*(?:%|percent\b)\s*(?:tip|gratuity)\b/i.exec(prompt)
      ?? /\b(?:tip|gratuity)(?:\s+of)?\s+(\d+(?:\.\d+)?)\s*(?:%|percent\b)/i.exec(prompt);
    const amount = total ? Number(total[2].replaceAll(',', '')) : card.first;
    const tip = rate ? Number(rate[1]) : /\b(?:no|without) (?:a )?tip\b/i.test(prompt) ? 0 : card.tip;
    const unit = total?.[1] ?? clean(card.unit, 12);
    return calculatedCard(title, 'neutral', [
      [{ ...metric('Each person pays', ''), name: 'novaCalculation', sub: 'split', unit }],
      [number('first', 'Bill', amount, 0, 100000, 1, '')],
      [number('second', 'People', count ? Number(count[1]) : Math.round(card.second), 1, 100000, 1, '')],
      [number('tip', 'Tip', tip, 0, 100, 1, '%')],
    ]);
  }
  return calculatedCard(title, 'neutral', [
    [{ ...metric(clean(card.result, 40), ''), name: 'novaCalculation', sub: card.operation, unit: clean(card.unit, 12) }],
    [number('first', clean(card.firstLabel, 36), card.first, 0, 100000, 1, '')],
    [number('second', clean(card.secondLabel, 36), card.second, card.operation === 'divide' ? 1 : 0, 100000, 1, '')],
  ]);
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
  const model = await startAppleModel({ feedbackDir: join(import.meta.dirname, '..') });
  console.log(`Chat’s on-device model is listening at ${model.v1Url}`);
  await new Promise(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await model.close();
}
