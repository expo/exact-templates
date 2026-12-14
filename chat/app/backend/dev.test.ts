import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';

test('a fresh memory server leaves the persistent store and its previous snapshot alone', async (): Promise<void> => {
  // Run the launcher beside disposable stores so even a regression cannot move a developer’s data
  using project = mkdtempDisposableSync(join(tmpdir(), 'chat-dev-'));
  const data = join(project.path, 'data');
  mkdirSync(join(data, 'snapback6'), { recursive: true });
  mkdirSync(join(data, 'snapback6.previous'));
  copyFileSync(join(import.meta.dirname, 'dev.mjs'), join(project.path, 'dev.mjs'));
  for (const name of ['.snapback6', 'node_modules', 'schema.ts', 'seed.mjs', 'generated.ts', 'realtime.mjs', 'workers', 'mock-openai']) {
    symlinkSync(join(import.meta.dirname, name), join(project.path, name));
  }
  const server = spawn(process.execPath, ['dev.mjs', '--memory', '--fresh', '--port', '0'], {
    cwd: project.path, stdio: ['ignore', 'pipe', 'inherit'], timeout: 15_000,
  });
  const exited = once(server, 'exit');
  try {
    for await (const line of createInterface({ input: server.stdout })) {
      const origin = /^Chat's backend: (http:\/\/\S+),/.exec(line)?.[1];
      if (origin) {
        const { storeId } = await (await fetch(`${origin}/dev/status`)).json() as { storeId: string };
        expect(storeId).not.toContain(basename(project.path));
        expect(readdirSync(data).sort()).toEqual(['snapback6', 'snapback6.previous']);
        return;
      }
    }
    throw new Error('The memory server exited before announcing its URL. Check the launch errors above.');
  } finally {
    server.kill('SIGTERM');
    await exited;
  }
}, 20_000);
