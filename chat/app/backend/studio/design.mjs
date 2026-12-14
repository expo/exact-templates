import { card } from '../mock-openai/catalog.mjs';
import { dropGame } from '../arcade.mjs';
import { starter } from './starters.mjs';
import { openProgram } from './runtime.mjs';
import quantities from './quantities.txt' with { type: 'text' };
import blank from './blank.txt' with { type: 'text' };
import instructions from './instructions.txt' with { type: 'text' };

const selection = 'Use only Contract syntax. To let someone select and copy a result, add user-select="text" on its text line. All other text stays unselectable. Never use HTML, clipboard APIs or contenteditable.';

export const designPrompt = [
  'A ui fence can also contain {"title":"…","program":"…"} instead of lines. Use this whenever a task needs its own behavior, layout, game or drawing. Write Exact Contract code in program, starting with component App. Adapt any example or build your own. Keep the program below 3600 characters.',
  selection,
  // The design generator's first line asks for code alone, which a conversation's answer would follow instead of the fence
  'Write program in this syntax, with two spaces of indentation and one statement per line:',
  blank.trim().split('\n').slice(1).join('\n'),
].join('\n');

// Use earlier source only for a revision. Never supply a reader's saved
// inputs, chat history or tools to the program.
export function designRequest(prompt, messages) {
  if (/^\[voice\]|^(?:how|why|what|explain|describe|write a plan)\b|\b(?:source code|code for|plain text|no (?:ui|cards?)|markdown|json|swiftui|typescript|python|javascript|html|tutorial|checklist)\b/i.test(prompt)) {
    return;
  }
  const previous = messages.at(-2);
  const last = previous?.role === 'assistant' && typeof previous.content === 'string' ? previous.content : '';
  const edit = /^(?:(?:now|please|can you|could you)\s+)*(?:add|remove|change|replace|update|edit|modify|redesign|adapt|turn|tweak|switch|use|give (?:it|that)|make (?:it|that|this|the|both|each)|keep)\b/i.test(prompt);
  const hasDesign = last.includes('\nInteractive design') || last.includes('\n```ui\n') ||
    /\b(?:app|game|calculator|tracker|tic.tac.toe|scoreboard|dashboard|widget)\b/i.test(messages.at(-3)?.content ?? '');
  const shortcut = /^(?:make it (?:easier|harder|slower|faster)|make this interactive)[.!? ]*$/i.test(prompt);
  if (edit && last && hasDesign && !shortcut) {
    const original = messages.at(-3)?.content?.replace(/^[^:\n]{1,32}:\s+/, '') ?? '';
    const [summary, recipe] = last.split('\n```ui\n');
    let previousSource;
    if (recipe) {
      try {
        const program = JSON.parse(recipe.split('\n```')[0]).program;
        if (typeof program === 'string') {
          previousSource = program;
        }
      } catch {
        // The previous reply may contain a quoted example
      }
    }
    return {
      prompt: `Revise the previous design. Preserve its functionality.\nOriginal request: ${original.slice(0, 400)}\nPrevious design: ${summary.slice(0, 600)}\nChange: ${prompt}`,
      source: previousSource ?? (summary.startsWith('Drop four\n') ? dropGame('Drop four') : undefined),
    };
  }
  const request = /\b(?:make|build|create|design|invent|draw|render|develop|generate|want|need|show|give|play|interactive)\b/i.test(prompt);
  const custom = /\b(?:custom|from scratch|unique|my own|instead of|outside the templates?|no templates?|without (?:a )?templates?|sliders?|buttons? for|with (?:an? )?(?:undo|reset|timer|custom|score|animated|live)|tap to|drag to)\b/i.test(prompt);
  const variant = /\b(?:connect[ -]?(?:4|four)|(?:4|four)[ -]in[ -]a[ -]row|tic[ -]?tac[ -]?toe|game|calculator|tracker|quiz|board|chat app)\b.*\b(?:but|with|where|except|using|that|plus)\b/i.test(prompt);
  if (request && (variant || custom || /\b(?:scoreboards?|mixers?|visuali[sz]ers?|simulations?|simulators?|pads?|sequencers?|drum machines?|spinners?|sketchbooks?|puzzles?|editors?|playgrounds?|dials?|synthesi[sz]ers?|pixel art)\b/i.test(prompt))) {
    const source = dropGame(prompt);
    return source ? { source, prompt } : prompt;
  }
}

// Ask for a complete revision after a failed preview. Never stream partial
// source into a conversation or execute it in the worker's own JS realm.
export async function generateDesign(requested, generate, signal, rejected = () => {}) {
  const prompt = requested.prompt ?? requested;
  // Keep unrelated examples out of the local model’s short context
  const numeric = /\b(?:calculator|calculate|convert|total|weight|volume|area|grams?|quantities|cost)\b/i.test(prompt) &&
    !/\b(?:draw|visual|game|buttons?|chart|graph|color|diagram|animation)\b/i.test(prompt);
  const previous = requested.source;
  const example = previous ?? (numeric ? '' : starter(prompt));
  const contract = example?.startsWith('component ');
  const reference = contract ? 'Write the revised Exact Contract code only, starting at component App. Replace the sample labels, rules, formulas, values and colors with the requested ones. Keep only the requested controls. Keep all attributes on the same line as the element. No prose or HTML.\n' + example : '';
  let request = prompt;
  let useScript = Boolean(example && !contract);
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    const guide = useScript ? instructions + (example ? '\nExample to edit:\n' + example : '')
      : selection + '\n' + (reference || (numeric ? quantities : blank));
    let result = '';
    await generate({ presentation: 'design', instructions: guide, history: [], prompt: request, short: false }, signal, value => {
      if (typeof value === 'string') {
        result += value;
      }
    });
    try {
      const source = programBody(result);
      const name = await preview(source);
      return card(name, 'neutral', [[{ kind: 'text', name: 'novaDesign', text: 'Interactive design', copy: source }]]);
    } catch (e) {
      rejected(result, e.message);
      if (!example && !useScript) {
        useScript = true;
        request = prompt + '\nThe preview failed. ' + e.message + ' Write a new implementation using the TypeScript drawing functions.';
      } else {
        request = `${prompt.slice(0, 1200)}\nFix this attempt. ${e.message} Return the complete corrected code.\n${result.slice(0, 1600)}`;
      }
    }
  }
  return 'I couldn’t get the controls to work in the preview. Try describing the first thing you want to tap or change.';
}

function programBody(answer) {
  let code = (/```(?:contract|typescript|ts|javascript|js)?\s*([\s\S]*?)```/i.exec(answer)?.[1] ?? answer).trim()
    .replace(/^render\s*\(\s*\)\s*\{/, 'function render(){');
  const component = /^component \w+[^\n]*(?:\n(?:[ \t][^\n]*|(?=\n)))*/m.exec(code);
  if (component) {
    return component[0].trim();
  }
  if (/\b(?:html\s*\(|import\b|require\s*\(|document\b)|<\/?[a-z]+[\s>]/i.test(code)) {
    throw new Error('Use Contract views or drawing functions only.');
  }
  if (/^\s*```(?:typescript|ts)|:\s*(?:number|string|boolean)\b|\b(?:interface|type) \w+/.test(answer)) {
    code = new Bun.Transpiler({ loader: 'ts' }).transformSync(code);
  }
  // A model may wrap the requested function body in an uncalled function.
  const wrapper = /^function\s+([\w$]+)\s*\(\s*\)\s*\{[\s\S]*\}\s*;?$/.exec(code);
  return wrapper ? code + '\n' + wrapper[1] + '();' : code;
}

export async function preview(source) {
  if (typeof source !== 'string' || !source || source.length > 4000 || new TextEncoder().encode(JSON.stringify(source)).length > 5800) {
    throw new Error('The program must fit in 4000 characters.');
  }
  const program = await openProgram(source);
  try {
    const { html, actions } = program.first;
    if (source.startsWith('component ')) {
      const values = source.split('\n').filter(line => /^\s*input .*type="range"/.test(line))
        .map(line => /\bvalue=(\w+)/.exec(line)?.[1]).filter(Boolean);
      if (new Set(values).size !== values.length) {
        throw new Error('Give each slider its own state and action.');
      }
    }
    const name = program.first.title?.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim().slice(0, 60) || 'Interactive';
    if (/\b(?:NaN|undefined)\b/.test(html)) {
      throw new Error('A displayed value is missing. Initialize every state field with ??=.');
    }
    if (!actions && !/\bon(?:click|input|change)\s*=|<svg\b/i.test(html)) {
      throw new Error('Add a working button or slider.');
    }
    let changed = false;
    // Try the first few controls separately, so a click that removes a
    // button cannot change which control the next check exercises.
    for (let i = 0; i < Math.min(actions, 6); i++) {
      const test = i ? await openProgram(source) : program;
      try {
        const input = html.match(new RegExp('<input [^>]*data-act="' + i + '"[^>]*>'))?.[0];
        const slider = input?.includes('type="range"');
        const low = input?.match(/ min="([^"]+)"/)?.[1] ?? '0';
        const high = input?.match(/ max="([^"]+)"/)?.[1] ?? '100';
        const value = slider ? (input.includes(' value="' + low + '"') ? high : low) : input ? 'Test' : '';
        const result = test.act({ index: i, value });
        if (/\b(?:NaN|undefined)\b/.test(result.html)) {
          throw new Error('An action lost a value. Initialize state and check the math.');
        }
        const picture = html.match(/<svg\b.*?<\/svg>/s)?.[0];
        if (slider && picture && result.html.includes(picture) && source.startsWith('component ')) {
          throw new Error('The slider only changed its label. Bind a drawing attribute to the state the slider sets.');
        }
        if (slider && result.html === html) {
          throw new Error('The slider did not change its value. Update the state it displays.');
        }
        if (result.html !== html) {
          changed = true;
        }
      } finally {
        if (i) {
          test.close();
        }
      }
    }
    if (!actions || changed) {
      return name;
    }
    throw new Error('A press should visibly change the screen. Store values on s, never redeclare s.');
  } finally {
    program.close();
  }
}
