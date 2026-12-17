// The app builder: Sol writes one Contract program for a chat message, with TypeScript logic in `app.ts` where the
// app needs it, and builds it with Exact's own compiler and bake, fixing what they report, until it builds with no
// errors. Sol drives the loop through its tools: `build` compiles the whole program, `edit` changes it by exact text
// and builds it, `run` shows it on Exact's web host (`look.mjs`), `vocab` and `docs` answer from the Exact checkout,
// and `finish` ends it. Each turn sends back the turn before it, its reasoning included
// (`reasoning.encrypted_content`), since the server keeps nothing (`store: false`).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { keychainPassword } from '../workers/lib/keychain.mjs';
import { fetchWithRetry, parsed, readSSE } from '../workers/lib/providers.mjs';
import { short, statusOf } from '../workers/lib/status.mjs';
import { look } from './look.mjs';
import guide from './guide.md' with { type: 'text' };
import example from './example.contract' with { type: 'text' };

const APP = join(import.meta.dirname, '../..');
// A message's app is one row: its program, script, plan and logic (the last two in base64) and receipt each fit a
// Snapback text field (32 KB), and all of them one op (64 KB)
const LIMITS = { turns: 20, ms: 8 * 60_000, program: 16_000, script: 8_000, plan: 32_000, logic: 12_000, message: 60_000, lookup: 6_000, diagnostics: 24 };
// What a guest's bake is named: Exact admits its module under its plan's app id, in a sandbox (LLP 1217 G1)
const MANIFEST = JSON.stringify({ app: { id: 'chat.guest', name: 'Guest' } });

const TOOLS = [
  {
    name: 'build',
    description: 'Compile the whole program with Exact, and its script with it. Answers {ok, errors, warnings}; ok is true when it has no errors.',
    parameters: {
      type: 'object',
      properties: {
        program: { type: 'string', description: 'The whole Contract file, starting with its declarations' },
        script: { type: 'string', description: 'The whole app.ts, for an app whose logic needs TypeScript (see the guide). Leave it out to keep the script you last sent; an empty string removes it.' },
      },
      required: ['program'],
    },
  },
  {
    name: 'edit',
    description: 'Change the program or script you last built or edited by exact text, then build them: each edit replaces old_text, which must occur exactly once in its file, with new_text. Answers as build does. Use it for a fix instead of writing a whole file again.',
    parameters: {
      type: 'object',
      properties: {
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: { file: { type: 'string', enum: ['program', 'script'] }, old_text: { type: 'string' }, new_text: { type: 'string' } },
            required: ['old_text', 'new_text'],
          },
        },
      },
      required: ['edits'],
    },
  },
  {
    name: 'run',
    description: "Run the last program and script that built on Exact's own host and look at it: a screenshot once it settles and after each tap in taps, with the tree of what it shows and its logs. Use it to check the design and to play the app before you finish.",
    parameters: {
      type: 'object',
      properties: { taps: { type: 'array', items: { type: 'string' }, description: 'Up to six things to tap in turn: a testId, a label or exact text' } },
    },
  },
  {
    name: 'vocab',
    description: "Look up Contract names (tags, attributes, functions, concepts) in Exact's vocabulary.",
    parameters: {
      type: 'object',
      properties: { names: { type: 'array', items: { type: 'string' }, description: 'One to six names' } },
      required: ['names'],
    },
  },
  {
    name: 'docs',
    description: "Read the section of Exact's guides on a topic, such as timers, motion, drawing or gestures.",
    parameters: {
      type: 'object',
      properties: { topic: { type: 'string', description: 'A few words naming the topic' } },
      required: ['topic'],
    },
  },
  {
    name: 'finish',
    description: 'End once the last build had no errors.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The app’s name, at most 40 characters' },
        summary: { type: 'string', description: 'One sentence for the person about what you made' },
      },
      required: ['title', 'summary'],
    },
  },
];

/**
 * Builds the app `request` asks for, or revises `previous`, its `{ program, script }`. Reports what it is doing to
 * `onStatus` in a few words and Sol's reasoning to `onThinking`. Resolves with `{ title, summary, program, script,
 * plan, logic, receipt }`: the plan's and the script's bytecode's bytes (none without a script) and the bake's module
 * receipt, being what Exact made. Throws when no program built in time.
 */
export async function buildApp({ config, request, previous, signal, onStatus: tell = () => {}, onThinking = () => {}, exact = exactCheckout(config), log = console.log }) {
  const started = Date.now();
  const deadline = started + LIMITS.ms;
  // Each status goes to the server's log too, with the seconds since the build began
  let last = '';
  const onStatus = status => {
    if (status !== last) {
      last = status;
      log(`builder: ${((Date.now() - started) / 1000).toFixed(1)} s ${status}`);
    }
    tell(status);
  };
  const instructions = await instructionsFor(exact);
  const shown = previous && `\`\`\`contract\n${previous.program}\n\`\`\`${previous.script ? `\n\n\`\`\`ts\n${previous.script}\n\`\`\`` : ''}`;
  const input = [{ role: 'user', content: previous ? `Revise this app. Change: ${request}\n\n${shown}` : request }];
  // The files last built or edited, which `edit` changes, and the last that built with no errors
  let current = { program: previous?.program ?? '', script: previous?.script ?? '' };
  let built;
  onStatus('Planning');
  for (let turn = 0; turn < LIMITS.turns; turn++) {
    if (Date.now() > deadline) {
      break;
    }
    // A turn has the time the build has left: past it, the newest program that built is the app
    const turn = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1000, deadline - Date.now()))]);
    let sampled;
    try {
      sampled = await sample({ config, instructions, input, signal: turn, onStatus, onThinking });
    } catch (e) {
      if (signal.aborted || !turn.aborted) {
        throw e;
      }
      break;
    }
    const { items, calls } = sampled;
    input.push(...items);
    if (calls.length === 0) {
      input.push({ role: 'user', content: built ? 'Call finish.' : 'Write the whole program and call build.' });
      continue;
    }
    const pictures = [];
    for (const call of calls) {
      const args = parsed(call.arguments) ?? {};
      let output;
      if (call.name === 'build' || call.name === 'edit') {
        const files = call.name === 'build' ? { program: String(args.program ?? ''), script: args.script === undefined ? current.script : String(args.script) } : changed(current, args.edits);
        if (files.refused) {
          output = files.refused;
        } else {
          current = files;
          onStatus('Building');
          const result = await compile(files, exact, onStatus);
          if (result.ok) {
            built = { ...files, plan: result.plan, logic: result.logic, receipt: result.receipt };
          }
          const problems = result.errors.length + result.warnings.length;
          onStatus(problems === 0 ? 'Built' : `Fixing ${problems} ${problems === 1 ? 'problem' : 'problems'}`);
          output = { ok: result.ok, errors: result.errors, warnings: result.warnings };
        }
      } else if (call.name === 'run') {
        if (built) {
          const taps = (Array.isArray(args.taps) ? args.taps : []).map(String).slice(0, 6);
          onStatus(taps.length ? 'Playing the app' : 'Looking at the app');
          const seen = await look(built, { exact, taps });
          pictures.push(...seen.images);
          output = `${seen.text}\n${seen.images.length} screenshots follow, the first before any tap.`;
        } else {
          output = 'No build has succeeded yet. Call build with the whole program.';
        }
      } else if (call.name === 'vocab') {
        const names = (Array.isArray(args.names) ? args.names : []).map(String).filter(n => /^[\w.:-]{1,40}$/.test(n)).slice(0, 6);
        onStatus(short(names.length ? `Looking up ${names[0]}` : 'Looking things up'));
        output = names.length ? await exactCommand(exact, ['contract', 'vocab', ...names]) : 'Name one to six words.';
      } else if (call.name === 'docs') {
        const words = String(args.topic ?? '').split(/\s+/).filter(w => /^[\w-]{1,30}$/.test(w)).slice(0, 6);
        onStatus(short(words.length ? `Reading about ${words.slice(0, 2).join(' ')}` : 'Reading the docs'));
        output = words.length ? await exactCommand(exact, ['docs', ...words]) : 'Name a topic in a few words.';
      } else if (call.name === 'finish') {
        if (built) {
          return { title: String(args.title ?? 'App').slice(0, 40), summary: String(args.summary ?? '').slice(0, 300), ...built };
        }
        output = 'No build has succeeded yet. Call build with the whole program.';
      } else {
        output = `There is no tool ${call.name}.`;
      }
      input.push({ type: 'function_call_output', call_id: call.call_id, output: typeof output === 'string' ? output : JSON.stringify(output) });
    }
    // A tool's output is text: what `run` saw follows as pictures
    if (pictures.length > 0) {
      input.push({ role: 'user', content: [{ type: 'input_text', text: 'The screenshots from run, in order.' }, ...pictures.map(image_url => ({ type: 'input_image', image_url }))] });
    }
  }
  if (built) {
    return { title: 'App', summary: '', ...built };
  }
  throw new Error('No version of the app built in time.');
}

// One turn of Sol: streams its reasoning summary and the program it writes as statuses, and resolves with the
// turn's output items, which the next turn sends back, and its function calls
async function sample({ config, instructions, input, signal, onStatus, onThinking }) {
  const apiKey = config.apiKey || (config.keychain ? await keychainPassword(config.keychain) : '');
  const response = await fetchWithRetry(`${config.baseUrl.replace(/\/$/, '')}/responses`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: config.builder?.model ?? config.model,
      stream: true,
      store: false,
      include: ['reasoning.encrypted_content'],
      instructions,
      input,
      reasoning: { effort: config.builder?.effort ?? 'high', summary: 'auto' },
      tools: TOOLS.map(t => ({ type: 'function', strict: false, ...t })),
    }),
  }, { signal, delayMs: config.retryDelayMs });
  if (!response.ok) {
    throw new Error(`The model's server answered HTTP ${response.status}: ${await response.text()}`);
  }
  const items = [];
  const writing = new Map();
  let thought = '';
  for await (const data of readSSE(response.body, { signal, idleTimeoutMs: config.builder?.idleTimeoutMs ?? 180_000 })) {
    const json = parsed(data);
    switch (json?.type) {
      case 'response.reasoning_summary_text.delta': {
        thought += json.delta;
        onThinking(json.delta);
        const status = statusOf(thought);
        if (status) {
          onStatus(status);
        }
        break;
      }
      case 'response.reasoning_summary_part.added':
        thought = '';
        break;
      case 'response.output_item.added':
        if (json.item?.type === 'function_call' && json.item.name === 'build') {
          writing.set(json.output_index, 0);
          onStatus('Writing the app');
        }
        break;
      case 'response.function_call_arguments.delta':
        if (writing.has(json.output_index)) {
          // The program arrives as a JSON string, its line breaks escaped
          const lines = writing.get(json.output_index) + (json.delta.match(/\\n/g)?.length ?? 0);
          writing.set(json.output_index, lines);
          if (lines > 0 && lines % 10 === 0) {
            onStatus(`Writing line ${lines}`);
          }
        }
        break;
      case 'response.output_item.done':
        if (json.item) {
          items.push(json.item);
        }
        break;
      case 'response.failed':
        throw new Error(`The model failed: ${json.response?.error?.message ?? 'no reason given'}`);
      case 'error':
        throw new Error(`The model's stream failed: ${json.message ?? json.error?.message ?? 'no reason given'}`);
    }
  }
  return { items, calls: items.filter(item => item.type === 'function_call') };
}

// `files` with `edits` applied in order, each to its `file` (the program unless it names the script), or `{ refused }`
// naming the first that does not match exactly once
function changed(files, edits) {
  const next = { ...files };
  for (const [index, edit] of (Array.isArray(edits) ? edits : []).entries()) {
    const file = edit?.file === 'script' ? 'script' : 'program';
    const old = String(edit?.old_text ?? '');
    const count = old ? next[file].split(old).length - 1 : 0;
    if (count !== 1) {
      return { refused: `Edit ${index + 1}'s old_text occurs ${count} times in the ${file}; give text that occurs exactly once. Nothing was changed or built.` };
    }
    next[file] = next[file].replace(old, () => String(edit.new_text ?? ''));
  }
  return next;
}

/**
 * Compiles `program` with the Exact checkout `exact`, and bakes it with `script` where there is one: `{ ok, errors,
 * warnings, plan, logic, receipt }`, each diagnostic `{ line, column, id, message }` (a script's with `file`), and with
 * no errors the plan's bytes, the script's bytecode and the bake's module receipt. A program that reaches outside the
 * message is refused before the compiler sees it (`guestProblems`).
 */
export async function compile({ program, script = '' }, exact, onStatus = () => {}) {
  if (!program.trim()) {
    return { ok: false, errors: [{ line: 1, column: 1, id: 'guest-empty', message: 'The program is empty.' }], warnings: [] };
  }
  for (const [file, text] of [['program', program], ['script', script]]) {
    if (text.length > LIMITS[file]) {
      return { ok: false, errors: [{ file, line: 1, column: 1, id: 'guest-size', message: `Keep the ${file} under ${LIMITS[file]} characters.` }], warnings: [] };
    }
  }
  const scripted = script.trim() !== '';
  const refused = guestProblems(program, scripted);
  const directory = await mkdtemp(join(tmpdir(), 'chat-app-'));
  try {
    const source = join(directory, 'app.contract');
    const plan = join(directory, 'app.plan');
    await writeFile(source, program);
    const out = await exactCommand(exact, ['contract', 'build', source, '-o', plan, '--json'], { raw: true });
    const diagnostics = (parsed(out) ?? []).map(d => ({ line: d.line, column: d.col, id: d.id, message: d.message, severity: d.severity }));
    if (!Array.isArray(parsed(out))) {
      return { ok: false, errors: [{ line: 1, column: 1, id: 'build-failed', message: out.slice(0, 600) }], warnings: [] };
    }
    const errors = [...refused, ...diagnostics.filter(d => d.severity === 'error')].slice(0, LIMITS.diagnostics).map(({ severity, ...d }) => d);
    const warnings = diagnostics.filter(d => d.severity !== 'error').slice(0, LIMITS.diagnostics).map(({ severity, ...d }) => d);
    let made = errors.length === 0 ? { plan: await readFile(plan), logic: undefined, receipt: '' } : undefined;
    if (made && scripted) {
      onStatus('Baking the script');
      const baked = await bake(directory, script, exact);
      errors.push(...(baked.errors ?? []));
      made = baked.errors ? undefined : baked;
    }
    if (made) {
      const plan64 = made.plan.toString('base64').length;
      const logic64 = made.logic?.toString('base64').length ?? 0;
      const total = program.length + script.length + plan64 + logic64 + made.receipt.length;
      if (plan64 > LIMITS.plan || logic64 > LIMITS.logic || total > LIMITS.message) {
        errors.push({ line: 1, column: 1, id: 'guest-size', message: `The compiled app (plan ${made.plan.length} bytes, script ${made.logic?.length ?? 0}) is past what a message holds: make it smaller.` });
      }
    }
    const ok = errors.length === 0;
    return { ok, errors, warnings, ...(ok ? made : {}) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Bakes the app in `directory` with `script` as Exact bakes an app's `app.ts` (`exact-js-bake`, which type-checks it):
// `{ plan, logic, receipt }`, or `{ errors }` with what tsc or the bake said
async function bake(directory, script, exact) {
  await writeFile(join(directory, 'app.ts'), script);
  await writeFile(join(directory, 'app.json'), MANIFEST);
  const generation = join(directory, 'generation');
  const { code, out } = await run(await baker(exact), [directory, '--out', generation]);
  if (code !== 0) {
    const errors = [...out.matchAll(/app\.ts\((\d+),(\d+)\): error (TS\d+): (.*)/g)]
      .map(([, line, column, id, message]) => ({ file: 'script', line: Number(line), column: Number(column), id, message }));
    return { errors: errors.length > 0 ? errors.slice(0, LIMITS.diagnostics) : [{ line: 1, column: 1, id: 'bake', message: out.replace(/^TypeScript bake: /, '').slice(0, 600) }] };
  }
  const read = name => readFile(join(generation, name));
  return { plan: await read('app.plan'), logic: await read('app.hbc'), receipt: (await read('app.module.json')).toString().trim() };
}

// The checkout's `exact-js-bake`, built once by each server process, so it bakes as the checkout's sources do
const bakers = new Map();
async function baker(exact) {
  if (!bakers.has(exact)) {
    bakers.set(exact, run('cargo', ['build', '--profile', 'host-dev', '-p', 'exact-js-bake'], { cwd: exact }));
  }
  const { code, out } = await bakers.get(exact);
  const path = join(exact, 'target', 'host-dev', 'exact-js-bake');
  if (code !== 0 || !existsSync(path)) {
    bakers.delete(exact);
    throw new Error(`exact-js-bake did not build in ${exact}: ${out.slice(-600)}`);
  }
  return path;
}

// `command args` in `cwd`, with its exit code and its output however it ends
function run(command, args, { cwd } = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { out += chunk; });
    child.on('error', e => resolve({ code: 1, out: e.message }));
    child.on('close', code => resolve({ code, out }));
  });
}

// What a guest may not do, refused by its first word on a line or by the attribute, until Exact refuses it in the
// guest session itself. A `send` is its script's to answer.
function guestProblems(program, scripted) {
  const rules = [
    [/^\s*use\b/, 'guest-use', 'A message’s app imports nothing: remove `use`.'],
    [/^\s*(?:routes|mutation|query)\b/, 'guest-data', 'A message’s app has no routes, queries or mutations: keep everything in state, or in its script.'],
    [/^\s*(?:native|iframe|webview)\b|^\s*[a-z]+-[a-z-]+\b(?=[^=]*$|\s)/, 'guest-native', 'A message’s app uses only Contract’s own elements: no `native`, `iframe` or module views.'],
    [/\bhatch=/, 'guest-hatch', 'A message’s app has no hatches: remove `hatch=`.'],
    [/\bcommand\(/, 'guest-command', 'A message’s app sends no commands: keep everything in state.'],
    ...(scripted ? [] : [[/\bsend \w+ =/, 'guest-send', 'Only a message’s app with a script sends: answer the send in app.ts, or keep everything in state.']]),
    [/\bimage\s+["`(]?\s*["`]?https?:|\burl\(/, 'guest-network', 'A message’s app reaches no network: use `symbol:` images and drawing.'],
    [/\b(?:copyText|readAloud|postMessage|share|notify|openURL|open)\(/, 'guest-host', 'A message’s app has no clipboard, speech, sharing, notifications or links.'],
  ];
  const problems = [];
  program.split('\n').forEach((line, index) => {
    for (const [pattern, id, message] of rules) {
      if (pattern.test(line)) {
        problems.push({ line: index + 1, column: 1, id, message });
      }
    }
  });
  return problems;
}

// The guide with its example and the vocabulary card of the checkout that builds the plans
async function instructionsFor(exact) {
  const card = await readFile(join(exact, 'docs/card.md'), 'utf8').catch(() => '');
  return guide.replace('EXAMPLE', example.trim()).replace('CARD', card.trim());
}

// The app's `exact.mjs` verb `args` on the checkout `exact`, its output cut to what a turn can read
function exactCommand(exact, args, { raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(APP, 'exact.mjs'), ...args], { cwd: APP, env: { ...process.env, EXACT: exact } });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve(raw ? out : out.slice(0, LIMITS.lookup)));
  });
}

/** The Exact checkout whose compiler builds plans: the configuration's `builder.exact`, else the app's own */
export function exactCheckout(config) {
  return config.builder?.exact ?? join(APP, '.exact/checkout');
}
