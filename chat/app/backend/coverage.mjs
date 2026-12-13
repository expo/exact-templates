// Measures what the backend's tests cover. Bun reports line and function coverage of the code they run in-process: the
// agent's worker and its libraries, as `bunfig.toml` leaves out Mock GPT, and cannot see the
// worker run as a process. The server's rules run inside Snapback, so for those this lists each op of `schema.ts`
// that no test had accepted, each refusal code an op declares that no test reached, and each server read that no
// test called.
//
//   bun coverage.mjs

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

// Outcomes that no test can reach, and why
const UNREACHABLE = {
  'openAgentChat FORBIDDEN': 'only a guest would be refused, and guests are off',
  'openAgentChat ROW_EXISTS': 'a room the op starts has no rows yet',
  'vote POLL_CLOSED': 'no op closes a poll yet',
};

const here = import.meta.dirname;
const snapback6 = join(here, '.snapback6', 'checkout', 'target', 'release', 'snapback6');
const outcomes = join(mkdtempSync(join(tmpdir(), 'coverage-')), 'outcomes.jsonl');

run(snapback6, ['codegen', '--schema', 'schema.ts', '--out', 'generated.ts'], { stdio: 'ignore' });
const tested = run('bun', ['test', '--coverage', '--preload', './test/outcomes.ts', 'dev.test.ts', 'schema.test.ts', 'seed.test.ts', 'agent.test.ts', 'workers.test.ts', 'lib.test.ts', 'mock-openai/mock.test.ts'], {
  stdio: 'inherit',
  env: { ...process.env, SNAPBACK6_OUTCOMES: outcomes },
});

const summary = JSON.parse(run(snapback6, ['check', '--schema', 'schema.ts', '--json'], { encoding: 'utf8' }).stdout).access_summary;
const { COMPILED_MANIFEST } = await import(join(here, 'generated.ts'));
const calls = readFileSync(outcomes, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const reached = new Map();
for (const { op, code } of calls.filter(call => call.op !== undefined)) {
  reached.set(op, (reached.get(op) ?? new Set()).add(code));
}

const gaps = [];
const expected = [];
const ops = Object.entries(summary.operations);
let outcomesTotal = 0;
for (const [name, op] of ops) {
  const codes = reached.get(op.op_id) ?? new Set();
  for (const code of ['ACCEPTED', ...op.refusal_codes]) {
    const why = UNREACHABLE[`${name} ${code}`];
    if (why) {
      expected.push(`  ${name} ${code}: ${why}`);
    } else {
      outcomesTotal += 1;
      if (!codes.has(code)) {
        gaps.push(`  ${name} ${code}`);
      }
    }
  }
}
// Custom queries stay on the server, out of the generated manifest: find them and the reads each runs in `schema.ts`
const source = readFileSync(join(here, 'schema.ts'), 'utf8');
const custom = new Map([...source.matchAll(/(\w+): defineCustomQuery\(\{([\s\S]*?)\n {4}\}\),/g)]
  .map(([, name, body]) => [name, [...body.matchAll(/runQuery\('(\w+)'/g)].map(([, inner]) => inner)]));
const read = new Set(calls.filter(call => call.read).flatMap(call => [call.read, ...(custom.get(call.read) ?? [])]));
const reads = [...Object.keys(COMPILED_MANIFEST.schema.read_functions), ...custom.keys()];
const unread = reads.filter(name => !read.has(name));

console.log(`\nServer ops: ${outcomesTotal - gaps.length} of ${outcomesTotal} reachable outcomes reached (acceptance and each declared refusal, over ${ops.length} ops)`);
console.log(gaps.length > 0 ? `Not reached:\n${gaps.join('\n')}` : 'Every reachable outcome reached.');
console.log(`Unreachable:\n${expected.join('\n')}`);
console.log(`Server reads: ${reads.length - unread.length} of ${reads.length} called${unread.length > 0 ? `; not called: ${unread.join(', ')}` : ''}`);
process.exit(tested.status ?? 1);

function run(command, args, options) {
  const ran = spawnSync(command, args, { cwd: here, ...options });
  if (ran.error) {
    console.error(`${command} could not run (${ran.error.message}). Run \`bun snapback6.mjs\` first.`);
    process.exit(1);
  }
  return ran;
}
