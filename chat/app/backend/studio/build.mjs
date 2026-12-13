import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// A sandboxed frame has an opaque origin. Bundle the VM, including its
// WebAssembly bytes, so the guest never has to request another resource.
const output = await Bun.build({
  entrypoints: [join(import.meta.dirname, 'frame.mjs')],
  target: 'browser',
  minify: true,
  external: ['module'], // Emscripten's Node-only loader
});
if (!output.success || output.outputs.length !== 1) {
  throw new AggregateError(output.logs, 'Could not bundle the interactive card. Run bun install in the backend and try again.');
}
const code = (await output.outputs[0].text()).replace(/<\/script/gi, '<\\/script').replaceAll('\r', '\\r');
const digest = createHash('sha256').update(code).digest('base64');
const css = await readFile(join(import.meta.dirname, 'card.css'), 'utf8');
const license = await readFile(join(import.meta.dirname, '../node_modules/@jitl/quickjs-singlefile-mjs-release-sync/LICENSE'), 'utf8');
const page = `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${digest}' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>${css}</style>
<main></main>
<script type="module">${code}</script>
<!-- ${license} -->`;
await writeFile(join(import.meta.dirname, '../../assets/nova.html'), page);

// Match the exact program in a saved message. A revision can change the
// rules even if the title and the shape of the board stay the same.
const four = await readFile(join(import.meta.dirname, 'four.contract'), 'utf8');
await writeFile(join(import.meta.dirname, '../../starters.generated.ts'), `export const dropFourSource = ${JSON.stringify(four.trim())};\n`);
