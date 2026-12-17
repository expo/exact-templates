// Builds one app from the command line, printing each status as it changes: `bun studio/try-builder.mjs "<request>"
// [out.contract]`, with its script, if it has one, beside it as `<out>.ts`
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { loadProviderConfig } from '../workers/lib/providers.mjs';
import { buildApp } from './builder.mjs';

const [request, out = 'app.contract'] = process.argv.slice(2);
if (!request) {
  console.error('Name the app to build: bun studio/try-builder.mjs "a snake game" [out.contract]');
  process.exit(2);
}
const config = await loadProviderConfig(join(import.meta.dirname, '..'));
const started = performance.now();
let last = '';
const seconds = () => ((performance.now() - started) / 1000).toFixed(1).padStart(6);
const app = await buildApp({
  config,
  request,
  signal: AbortSignal.timeout(7 * 60_000),
  onStatus: status => {
    if (status !== last) {
      last = status;
      console.error(`${seconds()} s  ${status}`);
    }
  },
});
await writeFile(out, app.program);
if (app.script) {
  await writeFile(`${out}.ts`, app.script);
}
const logic = app.logic ? `, script ${app.script.length} characters, bytecode ${app.logic.length} bytes` : '';
console.error(`${seconds()} s  done: ${app.title} (${app.program.length} characters, plan ${app.plan.length} bytes${logic}) → ${out}`);
console.error(app.summary);
