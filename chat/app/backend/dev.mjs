// Exact resets tests through /dev/status and /dev/reset. Handle those here
// and forward other requests to the pinned Snapback server.
// Use --memory for tests. See README.md before replacing a persistent store.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { ServiceClient, SnapbackClient } from '@expo/snapback6';
import { COMPILED_MANIFEST, createServiceApi, createTypedApi } from './generated.ts';
import { startMockOpenAI } from './mock-openai/server.mjs';
import { voiceKey } from './realtime.mjs';
import { seed } from './seed.mjs';
import { startAgent } from './workers/agent.mjs';
import { startNotify } from './workers/notify.mjs';
import { startUnfurl } from './workers/unfurl.mjs';
import { startVoice } from './workers/voice.mjs';

const backend = import.meta.dirname;
const { values: options } = parseArgs({ options: {
  apple: { type: 'boolean', default: false },
  fresh: { type: 'boolean', default: false },
  memory: { type: 'boolean', default: false },
  // A memory server's agent answers with data/agent-provider.json's model instead of Mock GPT
  'provider-file': { type: 'boolean', default: false },
  port: { type: 'string', default: '4400' },
} });

// Check availability before the launcher can replace a persistent store.
const apple = options.apple ? await (await import('./apple-model/server.mjs')).startAppleModel({ port: 0, feedbackDir: options.memory ? undefined : backend }) : undefined;
if (apple) {
  process.env.AGENT_API_KEY = '';
  process.env.AGENT_BASE_URL = apple.v1Url;
  process.env.AGENT_MODEL = 'apple-foundation';
}
// Workers outlive module initialization. Release their directory when the server exits.
const temporary = options.memory ? mkdtempDisposableSync(join(tmpdir(), 'chat-workers-')) : undefined;
if (temporary) {
  process.once('exit', () => temporary.remove());
  // The workers read their model from their own data folder
  if (options['provider-file'] && existsSync(join(backend, 'data', 'agent-provider.json'))) {
    mkdirSync(join(temporary.path, 'data'), { recursive: true });
    writeFileSync(join(temporary.path, 'data', 'agent-provider.json'), readFileSync(join(backend, 'data', 'agent-provider.json')));
  }
} else {
  mkdirSync(join(backend, 'data'), { recursive: true });
}
const projectDir = temporary?.path ?? backend;
const store = join(projectDir, 'data', 'snapback6');
// The store as the seed left it, which a reset restores
const seeded = 'seeded';
// The schema and seed the store was seeded with, beside it: a restore brings back the release its snapshot was taken
// under, whose ops current clients would reach by their ids (expo/snapback6#5)
const made = `${store}.made`;
const making = createHash('sha256').update(readFileSync(`${backend}/schema.ts`)).update(readFileSync(`${backend}/seed.mjs`)).digest('hex');
if (!options.memory && (options.fresh || readFileSync(made, { encoding: 'utf8', flag: 'a+' }) !== making)) {
  const previous = `${store}.previous`;
  rmSync(previous, { recursive: true, force: true });
  rmSync(`${previous}.made`, { force: true });
  if (existsSync(store)) {
    renameSync(store, previous);
    if (existsSync(made)) {
      renameSync(made, `${previous}.made`);
    }
    console.log(`Set the old store aside in ${previous} (${options.fresh ? '--fresh' : 'schema.ts or seed.mjs changed'}); stop the server and move it and its .made back to use it again.`);
  }
}

const serviceToken = randomBytes(16).toString('hex');
const server = spawn(`${backend}/.snapback6/checkout/target/release/snapback6`, ['dev', '--schema', 'schema.ts', ...(options.memory ? ['--memory'] : ['--dir', store]), '--port', '0', '--service-token', serviceToken], { cwd: backend, stdio: ['ignore', 'pipe', 'inherit'] });
const { url: inner, devToken } = await listening(server);
const service = new ServiceClient({ baseUrl: inner, serviceToken });

if (!(await service.queryFn('messageText', { partition: 'root:chats:sam-alex', key: 'seed-1' })).data?.row) {
  await seed({ service: createServiceApi(service), person: signedIn });
  await door('/dev/snapshot', { name: seeded });
  if (!options.memory) {
    writeFileSync(made, making);
  }
  console.log('Seeded the empty store.');
}

// The Realtime key, which only the voice worker reads
const voiceApiKey = voiceKey({ file: process.env.CHAT_VOICE_KEY_FILE, keychain: process.env.CHAT_VOICE_KEYCHAIN });

let generation = 0;
const front = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(options.port),
  // Long polls and event streams stay open as long as they need
  idleTimeout: 0,
  async fetch(request) {
    const { pathname, search } = new URL(request.url);
    // Whether the app offers live voice, which only says whether the server has a key
    if (request.method === 'GET' && pathname === '/voice/available') {
      return Response.json({ available: !!voiceApiKey }, { headers: { 'cache-control': 'no-store' } });
    }
    if (request.method === 'GET' && pathname === '/dev/status') {
      return Response.json({ storeId: `snapback6:${store}`, generation });
    }
    if (request.method === 'POST' && pathname === '/dev/reset') {
      await door('/dev/restore-snapshot', { name: seeded });
      generation += 1;
      return Response.json({ reset: true, seeded: 0, generation });
    }
    // `snapback6 dev` admits a development persona only from a loopback host, which it is here too
    const headers = new Headers(request.headers);
    headers.set('host', new URL(inner).host);
    return fetch(`${inner}${pathname}${search}`, { method: request.method, headers, body: request.body, redirect: 'manual', signal: request.signal });
  },
});

const provider = apple ?? await startMockOpenAI(options.memory ? { port: 0 } : {});
if (options.memory && !apple && !options['provider-file']) {
  process.env.AGENT_BASE_URL = provider.v1Url;
}
// A worker's wait for effects holds `snapback6 dev`'s admission barrier, which a reset waits on: a second at most
// (expo/snapback6#4)
const waitMs = 1000;
const workers = [
  startAgent({ service, projectDir, waitMs }),
  startNotify({ service, projectDir, waitMs }),
  startUnfurl({ service, waitMs }),
  startVoice({ service, projectDir, waitMs, apiKey: voiceApiKey, model: process.env.CHAT_VOICE_MODEL }),
];
console.log(`Chat's backend: ${front.url.origin}, ${apple ? 'Apple Intelligence' : 'Mock GPT'}: ${provider.v1Url}`);

const stop = async () => {
  await Promise.all(workers.map(worker => worker.stop()));
  await provider.close();
  front.stop(true);
  server.kill('SIGTERM');
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
server.once('exit', code => {
  process.exit(code ?? 0);
});

// The server's URL and development token, from the line it prints once it listens; its other lines pass through
function listening(child) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      console.log(line.replace(/dev_token=[0-9a-f]+/, 'dev_token=…'));
      const url = /listening on (http:\/\/\S+)/.exec(line)?.[1];
      if (url) {
        resolve({ url, devToken: /dev_token=([0-9a-f]+)/.exec(line)?.[1] ?? '' });
      }
    });
    child.once('exit', code => reject(new Error(`snapback6 dev exited with ${code} before it listened. Run \`bun snapback6.mjs\` if it is not built, or pass --fresh if its store is from an older schema.`)));
  });
}

// Calls one of `snapback6 dev`'s development doors
async function door(path, body) {
  const response = await fetch(`${inner}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-snapback-dev-token': devToken }, body: JSON.stringify(body) });
  if (!response.ok) {
    throw new Error(`snapback6 dev answered ${path} with HTTP ${response.status}: ${await response.text()}. Run \`bun dev.mjs --fresh\` to seed the store again.`);
  }
  return response.json();
}

// A device signed in as the person, for the seed
async function signedIn(id) {
  const client = new SnapbackClient({ baseUrl: inner, manifest: COMPILED_MANIFEST });
  await client.mintDevPersona(id);
  return createTypedApi(client);
}
