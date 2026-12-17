// What the builder's `run` tool shows Sol: the program on Exact's web host, headless (`agent web`), a screenshot once
// it settles and after each tap Sol asks for, with the tree of what it shows and its logs. The app it runs in is made
// once from the builder's Exact checkout, its data module empty, under the cache.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

const SIZE = '360x560'; // the message's box for an app
const EMPTY_DATA = `import type { Answer } from './app.contract.d.ts';

export const grants = '';

// A built app asks the data module nothing
export const answer: Answer = (source) => {
  throw new Error(\`no source \${String(source)}\`);
};
`;

/**
 * Runs `program` with `script`, its `app.ts`, and taps each of `taps` (a test id, a label or exact text) in turn:
 * `{ text, images }`, the drive's report and the screenshots as PNG data URLs, the first before any tap
 */
export async function look({ program, script }, { exact, taps = [], timeoutMs = 240_000 }) {
  const app = await previewApp(exact);
  await writeFile(join(app, 'app.contract'), program);
  await writeFile(join(app, 'app.ts'), script || EMPTY_DATA);
  const shots = await mkdtemp(join(tmpdir(), 'chat-look-'));
  try {
    const paths = [0, ...taps.map((_, i) => i + 1)].map(i => join(shots, `${i}.png`));
    const ops = ['clock settle', `screenshot ${paths[0]}`, 'tree',
      ...taps.flatMap((target, i) => [`tap ${target}`, 'clock +600', 'clock settle', `screenshot ${paths[i + 1]}`]), 'logs'];
    const storage = `look-${process.pid}-${Date.now()}`;
    const text = await drive(app, exact, ['agent', 'web', '--storage', storage, '--size', SIZE, ...ops], timeoutMs);
    const images = [];
    for (const path of paths) {
      if (existsSync(path)) {
        images.push(`data:image/png;base64,${(await readFile(path)).toString('base64')}`);
      }
    }
    return { text: text.slice(-6000), images };
  } finally {
    await rm(shots, { recursive: true, force: true });
  }
}

// The app a program runs in, made by `exact new` from `exact` the first time
async function previewApp(exact) {
  const app = join(homedir(), '.cache', 'chat-builder', 'preview');
  if (!existsSync(join(app, 'exact.mjs'))) {
    await mkdir(join(app, '..'), { recursive: true });
    await drive(join(app, '..'), exact, null, 300_000, [join(exact, 'scripts', 'exact.mjs'), 'new', app, '--name', 'Preview']);
  }
  await rm(join(app, 'app.test.contract'), { force: true });
  return app;
}

// `bun exact.mjs <args>` in `cwd`, or `bun <script…>` where given, with its output however it ends
function drive(cwd, exact, args, timeoutMs, script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, script ?? ['exact.mjs', ...args], { cwd, env: { ...process.env, EXACT: exact } });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}
