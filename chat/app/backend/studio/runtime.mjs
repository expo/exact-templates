import { compileContract } from './contract.mjs';
import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import helpers from './library.js' with { type: 'text' };
import { winningLines } from '../../board.ts';

// Include the pure rule in the guest's source, with no reference to a host object
const library = 'const winningLines = ' + winningLines.toString() + ';\n' + helpers;

let engine;

// Both the Mac's preview and the device run the same program. Only strings
// cross the VM boundary. In particular, never pass in a host function.
export async function openProgram(source, initial = '{}') {
  engine ??= newQuickJSWASMModuleFromVariant(variant);
  const vm = (await engine).newContext();
  vm.runtime.setMemoryLimit(4 * 1024 * 1024);
  vm.runtime.setMaxStackSize(192 * 1024);
  let deadline;
  vm.runtime.setInterruptHandler(() => performance.now() > deadline);

  function run(expression) {
    deadline = performance.now() + 40;
    const result = vm.evalCode(expression, 'design.js', { type: 'global' });
    if (result.error) {
      const problem = vm.getString(result.error).slice(0, 140);
      result.error.dispose();
      throw new Error(problem || 'The design failed to run or took too long.');
    }
    const handle = result.value;
    try {
      if (vm.typeof(handle) !== 'string') {
        throw new Error('The design did not return a view.');
      }
      const frame = JSON.parse(vm.getString(handle));
      if (typeof frame.html !== 'string' || frame.html.length > 49152 || !frame.html.trim() ||
          typeof frame.state !== 'string' || new TextEncoder().encode(frame.state).length > 3500 ||
          !Number.isInteger(frame.actions) || frame.actions < 0 || frame.actions > 256) {
        throw new Error('The design has no content or is too large for a message.');
      }
      return frame;
    } finally {
      handle.dispose();
    }
  }

  try {
    const body = source.startsWith('component ') ? compileContract(source) : source;
    const first = run(library + '\nstart(' + JSON.stringify(body) + ', ' + JSON.stringify(initial) + ')');
    return {
      first,
      act: event => run('dispatch(' + JSON.stringify(event) + ')'),
      close: () => vm.dispose(),
    };
  } catch (e) {
    vm.dispose();
    throw e;
  }
}
