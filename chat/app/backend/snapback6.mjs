// Makes the Snapback 6 that `snapback6.json` pins ready for this backend and the app's data module, and links it here
// as `.snapback6/checkout`:
//
//   bun snapback6.mjs
//
// The pinned commit is checked out once in ~/.snapback6/<commit>, where its `snapback6` server is built at
// `target/release/snapback6` and its `@expo/snapback6` package in `packages/snapback6`. The backend takes the
// package from the link, so the server and the SDK always come from the same commit. npm releases come later than
// the repository's commits, and the package's platform dependencies still install an npm release's server beside
// it, so start the server through `.snapback6/checkout/target/release/snapback6`, or set `SNAPBACK6_BIN` to it (as the
// tests do), never through the `snapback6` that `bun install` puts on the path. The link is inside a directory, as
// Exact's `.exact/checkout` is, because the app's build skips dot directories but refuses a link among its sources.

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';

// The pinned commit's checkout, built: only that commit is fetched, into one store that all the checkouts
// share, and each checkout is a worktree of that store named by its commit
function checkout(pin) {
  const root = resolve(homedir(), '.snapback6');
  const dir = resolve(root, pin.commit);
  if (existsSync(dir)) {
    if (!built(dir)) {
      fail(`${dir} exists but has no built server or package, so it was not made by this script. Remove it and run this again.`);
    }
    return dir;
  }
  const store = resolve(root, 'snapback6.git');
  if (!existsSync(store)) {
    git(['init', '--quiet', '--bare', store], 'could not make the store for Snapback 6 checkouts');
  }
  if (!hasCommit(store, pin.commit)) {
    console.log(`Fetching Snapback 6 ${pin.commit.slice(0, 10)} (${pin.branch}) from ${pin.repository}…`);
    const fetched = spawnSync('git', ['-C', store, 'fetch', '--quiet', '--depth=1', pin.repository, pin.commit], { stdio: ['ignore', 'inherit', 'pipe'] });
    if (fetched.status !== 0 || !hasCommit(store, pin.commit)) {
      fail(`${pin.repository} did not give commit ${pin.commit}, which snapback6.json pins (${fetched.stderr.toString().trim()}). The repository is private: check that \`gh auth status\` shows an account that can read it.`);
    }
  }
  // Made and built beside its final place and renamed when ready, so that a checkout there is complete
  const partial = `${dir}.partial`;
  rmSync(partial, { recursive: true, force: true });
  git(['-C', store, 'worktree', 'prune'], 'could not tidy the store\'s worktrees');
  git(['-C', store, 'worktree', 'add', '--quiet', '--detach', partial, pin.commit], `could not check out ${pin.commit}`);
  build(partial);
  git(['-C', store, 'worktree', 'move', partial, dir], `could not move ${partial} to ${dir}`);
  return dir;
}

function build(dir) {
  console.log(`Building the snapback6 server in ${dir} (a few minutes the first time)…`);
  run(['cargo', 'build', '--release', '--bin', 'snapback6', '--target-dir', resolve(dir, 'target')], dir, 'Building the snapback6 server');
  const sdk = resolve(dir, 'packages', 'snapback6');
  run(['bun', 'install'], sdk, '`bun install` in packages/snapback6');
  run(['bun', 'run', 'build'], sdk, 'Building @expo/snapback6');
}

function built(dir) {
  return existsSync(server(dir)) && existsSync(resolve(dir, 'packages', 'snapback6', 'dist', 'index.js'));
}

function server(dir) {
  return resolve(dir, 'target', 'release', 'snapback6');
}

// Points `at` to the checkout, replacing a link to another commit's
function link(dir, at) {
  // A link at `.snapback6` itself, where the checkout was linked before, makes way for the directory
  const parent = dirname(at);
  if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
    unlinkSync(parent);
  }
  mkdirSync(parent, { recursive: true });
  const present = lstatSync(at, { throwIfNoEntry: false });
  if (present?.isSymbolicLink()) {
    if (readlinkSync(at) === dir) {
      return;
    }
    unlinkSync(at);
  } else if (present) {
    fail(`${at} is not a link, so this script will not replace it. Move it away and run this again.`);
  }
  symlinkSync(dir, at);
}

function readPin(path) {
  const pin = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof pin.repository !== 'string' || typeof pin.branch !== 'string' || !/^[0-9a-f]{40}$/.test(pin.commit ?? '')) {
    fail(`${path} must name a repository, a branch and a commit of 40 hex digits.`);
  }
  return pin;
}

function hasCommit(repository, commit) {
  return spawnSync('git', ['-C', repository, 'cat-file', '-e', `${commit}^{commit}`], { stdio: 'ignore' }).status === 0;
}

function git(args, what) {
  const ran = spawnSync('git', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  if (ran.status !== 0) {
    fail(`git ${what}: ${ran.stderr.toString().trim()}`);
  }
}

function run(command, cwd, what) {
  const ran = spawnSync(command[0], command.slice(1), { cwd, stdio: 'inherit' });
  if (ran.status !== 0) {
    fail(`${what} failed (${ran.error?.message ?? `exit ${ran.status}`}), above. Fix that and run this again.`);
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

const here = import.meta.dirname;
const pin = readPin(resolve(here, 'snapback6.json'));
const dir = checkout(pin);
link(dir, resolve(here, '.snapback6', 'checkout'));
run(['bun', 'install'], here, '`bun install` in the backend');
// The app's data module takes the same package: its `package.json` is one `exact new` generates, so the dependency is
// added here rather than kept in the template
const app = resolve(here, '..');
if (existsSync(resolve(app, 'package.json'))) {
  run(['bun', 'add', '@expo/snapback6@file:backend/.snapback6/checkout/packages/snapback6'], app, '`bun add @expo/snapback6` in the app');
}
console.log(`Snapback 6: ${server(dir)} (${pin.branch}, this backend's pin)`);
