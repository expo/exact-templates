import four from './studio/four.contract' with { type: 'text' };
import { card } from './mock-openai/catalog.mjs';

const flightGoal = 'Fly through at least half the rings. Dodge the red crystals.';
const mazeGoal = 'Roll the marble to all three gems.';

export function dropGame(prompt) {
  if (!/\b(?:connect[\s‐‑–-]*(?:4|four)|(?:drop|gravity)[ -]?(?:4|four)|(?:four|4)[ -]in[ -]a[ -]row)\b/i.test(prompt) ||
      /^(?:\[voice\]|what|why|how|explain|describe|tell me about)|\b(?:code|rules|strategy|tutorial|typescript|python|javascript|html|markdown|json|plain text|no (?:ui|games?))\b/i.test(prompt) ||
      /\btic[ -]?tac[ -]?toe\b/i.test(prompt)) {
    return null;
  }
  return four.trim();
}

// Keep player moves out of the shared message
export function lineGame(prompt) {
  const gravity = dropGame(prompt);
  if (gravity) {
    return card('Drop four', 'neutral', [[{ kind: 'text', name: 'novaDesign', text: 'Interactive design', copy: gravity }]]);
  }
  const named = /\b(?:ti[ck][\s‐‑–-]*ta[ck][\s‐‑–-]*toe|noughts? (?:and|&) crosses|[35][ -]in[ -]a[ -]row)\b/i.exec(prompt);
  if (!named) {
    return null;
  }
  if (/^\[voice\]|^(?:what|why|how|explain|describe|tell me about)\b|\b(?:code|rules|strategy|tutorial|swiftui|python|javascript|html|markdown|json|plain text|no (?:ui|games?))\b/i.test(prompt)) {
    return null;
  }
  const dimensions = /\b([3-5])\s*[x×]\s*\1\b/i.exec(prompt);
  const requested = /\b([3-5])[ -]in[ -]a[ -]row\b/i.exec(prompt);
  const size = Number(dimensions?.[1] ?? requested?.[1] ?? 3);
  const goal = Math.min(size, Number(requested?.[1] ?? (size === 5 ? 4 : size)));
  const mode = /\b(?:(?:two|2)[ -]players?|pass and play|with (?:a |my )?friend)\b/i.test(prompt) ? 'pair' : 'solo';
  const title = size === 3 ? 'Tic-tac-toe' : `${goal} in a row`;
  return card(title, 'info', [[{ kind: 'text', name: 'novaBoard', sub: `${size}/${goal}/${mode}`,
    text: `Line up ${goal} marks on a ${size} × ${size} board. Play Nova or pass the phone.` }]]);
}

export function gamePrompt(prompt, messages) {
  if (/^\[voice\]|^(?:what|why|how|explain|describe|tell me about|recommend)\b|\b(?:plain text|no (?:cards?|ui|games?)|markdown|json|code|swiftui|typescript|javascript|html|tutorial|ideas?|rules|instructions|review|poll|checklist)\b/i.test(prompt)) {
    return null;
  }

  // The worker sends the spoken text of the last reply. Only interpret
  // a short edit as another course immediately after a playable reply.
  const previous = messages.at(-2);
  const edit = prompt.replace(/^(?:now |please )?(?:make (?:that|it|this)(?: one)? |try )?/i, '');
  const remix = /^(?:harder|easier|faster|slower|again|one more|another one|in space|at sunset|under the northern lights)[.?! ]*$/i;
  if (remix.test(edit) && previous?.role === 'assistant' && typeof previous.content === 'string') {
    if (previous.content.endsWith(mazeGoal)) {
      return 'Make a new 3D marble maze. ' + prompt;
    }
    if (previous.content.endsWith(flightGoal)) {
      return 'Make a new 3D flying game. ' + prompt;
    }
  }

  const specific = /\b(?:3[- ]?d|arcade|flying|flight|racing|marble|maze|playable|interactive|video|space|puzzle|mini)[ -](?:\w+ ){0,2}games?\b|\b(?:marble maze|space racer|fly through (?:the )?rings)\b/i;
  const request = /\b(?:make|design|build|create|generate|give|show|play|try|want|would like|need)\b/i;
  if (specific.test(prompt) && (request.test(prompt) || /^(?:a )?(?:3[- ]?d|arcade|marble|space|flying)\b/i.test(prompt))) {
    return prompt;
  }
  const subject = prompt.replace(/^(?:please )?(?:(?:can|could|would) (?:you|we|i) )?/i, '')
    .replace(/^(?:make|build|create|give|show|play|try|generate|let[’']s play|i want to play)(?: me| us)? (?:a |an |another )?/i, '');
  return /^(?:fun |quick |simple |hard |easy |3d )*(?:game|maze|labyrinth)(?: (?:i can play|to play|in (?:chat|space|the ui)|for me|please))?[.!? ]*$/i.test(subject) ? prompt : null;
}

// One text part keeps the instructions readable on clients without a GPU
// module. Clients that recognize the recipe can replay it from history.
export function gameCard(prompt, design = {}, variation = '') {
  const maze = /\b(?:maze|labyrinth|marble)\b/i.test(prompt)
    || (!/\b(?:flight|flying|fly|racer|rings|plane|ship)\b/i.test(prompt) && design.game === 'maze');
  const sky = /\b(?:aurora|ice|snow|northern lights|arctic)\b/i.test(prompt) ? 'aurora'
    : /\b(?:orbit|saturn|space|planet|galaxy)\b/i.test(prompt) ? 'orbit'
    : /\b(?:sunset|desert|dusk|canyon)\b/i.test(prompt) ? 'sunset'
    : ['aurora', 'orbit'].includes(design.sky) ? design.sky : 'sunset';
  const difficulty = /\b(?:easy|easier|simple|gentle|slow|slower)\b/i.test(prompt) ? 'easy'
    : /\b(?:hard|harder|fast|faster|difficult|expert)\b/i.test(prompt) ? 'hard'
    : ['easy', 'hard'].includes(design.difficulty) ? design.difficulty : 'normal';
  const title = Array.from(String(design.title ?? '').replace(/[\s\p{C}]+/gu, ' ').trim()).slice(0, 40).join('') || (maze ? 'Prism Labyrinth' : 'Horizon Rush');
  const segments = new Map([['left', 'CLLC'], ['right', 'CRRC'], ['slalom', 'LCRC'], ['weave', 'RCLC'], ['switchback', 'LRRL']]);
  const lanes = Array.isArray(design.course) ? design.course.slice(0, 5).map(name => segments.get(name)).join('') : '';
  const course = lanes.length >= 12 ? lanes : 'CLLCRCLCRRLCLRCC';
  let seed = 2166136261;
  for (const ch of [prompt, title, course, variation].join('/')) {
    seed = Math.imul(seed ^ ch.codePointAt(0), 16777619) >>> 0;
  }
  const sub = [maze ? 'maze' : 'flight', sky, seed, difficulty, course].join('/');
  const text = maze ? mazeGoal : flightGoal;
  return card(title, 'neutral', [[{ kind: 'text', name: 'novaArcade', sub, text }]]);
}
