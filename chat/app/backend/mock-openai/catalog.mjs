// The twelve examples, in four areas, that together use every kind of block and every part of a card (`blocks.ts`),
// each answer mixing them as its task needs: Markdown for what is read, a card for what a person sets or presses.

/** A card in a ```ui fence: its lines one under another, each line an array of parts side by side */
export const card = (title, tone, lines) => `\`\`\`ui\n${JSON.stringify({ title, tone, lines })}\n\`\`\``;
export const text = (words, style = 'body', align = 'start') => ({ kind: 'text', text: words, style, align });
export const badge = (words, tone = 'neutral') => ({ kind: 'badge', text: words, tone });
export const metric = (label, value, delta = '', tone = 'neutral') => ({ kind: 'metric', text: label, value, delta, tone });
export const meter = (label, value, percent, tone = 'accent') => ({ kind: 'meter', text: label, value, percent, tone });
export const mark = (status, words, sub = '') => ({ kind: 'mark', status, text: words, sub });
export const code = (source, language) => ({ kind: 'code', text: source, language });
export const divider = { kind: 'divider' };
export const check = (name, words, sub = '', checked = false) => ({ kind: 'check', name, text: words, sub, checked });
export const choice = (name, words, sub = '', label = '', checked = false) => ({ kind: 'choice', name, text: words, sub, value: label, checked });
export const number = (name, label, num, min, max, step, unit) => ({ kind: 'number', name, text: label, num, min, max, step, unit });
export const button = (label, send, style = 'primary') => ({ kind: 'button', text: label, send, style });
export const copyButton = (label, copy) => ({ kind: 'button', text: label, copy, style: 'secondary' });
/** A line of a key and its value, the value at the line's end */
export const pair = (key, value) => [text(key, 'secondary'), text(value, 'body', 'end')];
export const callout = (tone, title, body) => `> [!${tone}] ${title}\n> ${body}`;

const ex = (n, domain, title, summary, prompt, primitives, keywords, thinking, build) => ({
  id: `ex-${String(n).padStart(3, '0')}`,
  domain, title, summary, prompt, primitives, keywords, thinking, build,
});

export const AGENT_CATALOG = [
  // Work (ex-001 – ex-003)
  ex(1, 'Work', 'Find a meeting time', 'Pick one of a few times and a length, then book it',
    'Find the best 30m meeting slot with Alex and Priya', 'heading, card: choice, number, button', ['meeting slot', 'find time'],
    'Checking when Alex, Priya and you are all free, and ranking three times.',
    () => [
      '### Three Times That Work',
      card('Pick a time', 'neutral', [
        [choice('slot', 'Tomorrow, 10:00 AM', 'All three free · a quiet morning', 'Best', true)],
        [choice('slot', 'Tomorrow, 2:30 PM', 'All three free · after lunch')],
        [choice('slot', 'Thursday, 9:30 AM', 'All three free · an early start', 'Backup')],
        [number('length', 'Length', 30, 15, 60, 15, 'min')],
        [button('Book It', 'Book {slot} for {length} with Alex and Priya'),
          button('Ask Everyone', 'Make a poll: Which time works? Tomorrow 10am, tomorrow 2:30pm or Thursday 9:30am', 'secondary')],
      ]),
    ].join('\n\n')),

  ex(2, 'Work', 'Rewrite a status update', 'See the edits side by side and copy the new text',
    'Rewrite my status update to be concise and executive-ready', 'heading, card: mark, button; callout', ['rewrite email', 'executive-ready'],
    'Cutting the hedging and leading with the decision, the date and the one blocker.',
    () => {
      const revised = 'Launch: Friday 10:00 AM PT. All tests pass; the last blocker is the folded iPhone Duo layout sign-off, due Thursday 4:00 PM.';
      return [
        '### Your Update, Rewritten',
        card('Suggested rewrite', 'neutral', [
          [mark('removed', 'Hey team, just wanted to maybe check in and see if we might possibly launch Friday if nothing else breaks.')],
          [mark('added', revised)],
          [copyButton('Copy Revised', revised), button('Make It Shorter', `Make this shorter: ${revised}`, 'secondary')],
        ]),
        callout('tip', 'Why this works', 'It leads with the date, then the proof, then the one blocker and who owns it.'),
      ].join('\n\n');
    }),

  ex(3, 'Work', 'Triage the inbox', 'What is waiting, and a list to act on in one go',
    'Triage my unread work threads by urgency', 'card: metric, divider, check, button', ['triage inbox', 'unread threads'],
    'Sorting unread threads by deadline and by who is waiting, so you can answer the urgent ones together.',
    () => card('Your inbox', 'neutral', [
      [metric('Reply today', '2', 'Due by 4 PM', 'bad'), metric('Can wait', '5', 'Friday', 'good')],
      [divider],
      [check('blocker', 'Launch blocker: safe-area sign-off', 'Alex · due today, 4 PM', true)],
      [check('speed', 'Feedback on streaming speed', 'Support · a quick win', true)],
      [check('newsletter', 'Newsletter copy review', 'Marketing · due next week')],
      [check('snacks', 'Office snack poll', 'Ops · low priority')],
      [button('Draft Replies', 'Draft short replies to: {checked}')],
    ])),

  // Engineering (ex-004 – ex-006)
  ex(4, 'Engineering', 'Compare streaming speed', 'The numbers, and a chart of where the time goes',
    'Show the chat streaming latency and memory benchmark', 'heading, card: metric, text, meter', ['latency benchmark', 'streaming speed'],
    'Summing up the streaming cadence, the time to read a cached page and how still the layout stays.',
    () => [
      '### Streaming and Local-First Speed',
      card('', 'neutral', [
        [metric('Requests per tick', '−75%', '1 instead of 4', 'good'), metric('Open the store', '2.1 ms', 'Indexed page', 'good')],
        [metric('Stream cadence', '75 ms', '13 fps, coalesced', 'good'), metric('Layout shift', '0.000', 'None', 'good')],
        [text('Where the time goes (p95)', 'caption')],
        [meter('Cached conversation', '2 ms', 8, 'good')],
        [meter('Live stream tick', '11 ms', 22, 'good')],
        [meter('First thinking from the model', '38 ms', 48)],
        [meter('A full answer with tools', '240 ms', 82, 'warn')],
      ]),
    ].join('\n\n')),

  ex(5, 'Engineering', 'Follow a deployment', 'Each stage as it runs, with a rollback snippet',
    'Show the CI/CD deployment pipeline status', 'card: badge, mark, code, button; callout', ['ci/cd', 'deployment pipeline'],
    'Reading the build, test, canary and rollout stages, with the rollback command ready.',
    () => [
      card('Release 2.4.1', 'neutral', [
        [text('Canary at 10% of traffic', 'secondary'), badge('Running', 'accent')],
        [mark('done', 'Checks', 'No errors · 14 s')],
        [mark('done', 'Tests', 'All passed · 1 min 45 s')],
        [mark('next', 'Canary', 'Error rate 0.00% · p95 42 ms')],
        [mark('info', 'Everyone', 'Waits for your sign-off')],
        [code('deploy rollback --release v2.4.0 --verify', 'bash')],
        [button('Promote', 'Promote release 2.4.1 to everyone'), button('Roll Back', 'Roll back to release 2.4.0', 'secondary')],
      ]),
      callout('warning', 'Canary hold', 'Everyone gets it only after 15 minutes of the canary without errors.'),
    ].join('\n\n')),

  ex(6, 'Engineering', 'Explain a sync design', 'A summary, a comparison table, the steps and sources',
    'Compare chat sync architectures with citations and rollout steps', 'paragraph, table, ordered, card: mark', ['sync architecture', 'rollout steps'],
    'Comparing asking the server each time, a copy on the device and a live stream, with where each fact comes from.',
    () => [
      'Keeping the messages in a copy on each device while streaming thinking and text live gives an instant first frame and stays real-time.',
      '| Design | Speed | Offline |\n| --- | --- | --- |\n| Ask the server each time | Medium | Nothing |\n| A copy on the device, synced | Instant first frame | Reading, and an outbox |\n| A live stream | 75 ms, coalesced | Needs a connection |',
      '1. Sync the conversation list and the latest 50 messages to the device\n2. Stream the answer in one live query per tick\n3. Keep card choices and the outbox on the device',
      card('Sources', 'neutral', [
        [mark('info', 'schema.ts', 'Messages sync to members; typing and answers in progress stay live only.')],
        [mark('info', 'app.ts', 'Each person’s copy on the device, with card choices and an outbox sent in order.')],
      ]),
    ].join('\n\n')),

  // Life (ex-007 – ex-009)
  ex(7, 'Life', 'Plan a focus session', 'Set its length and see when the breaks come',
    'Set up a deep focus Pomodoro session', 'heading, card: number, mark, button', ['pomodoro', 'focus session'],
    'Setting up a focus block you can lengthen before you start, with its breaks.',
    () => [
      '### Focus Session',
      card('', 'neutral', [
        [number('minutes', 'Focus for', 25, 15, 60, 5, 'min')],
        [mark('next', 'Focus', 'Notifications paused, one task')],
        [mark('time', 'Break', 'Five minutes: walk and water')],
        [mark('next', 'Wrap up', 'Check your work before you stop')],
        [button('Start', 'Start a {minutes} focus session and remind me when it ends')],
      ]),
    ].join('\n\n')),

  ex(8, 'Life', 'Get ready for a launch', 'The key facts, a checklist and a reminder',
    'Prepare a 1-minute launch brief with checklist and reminder', 'card: text, badge; checklist; reminder', ['launch brief', 'meeting brief'],
    'Putting the decision, what is left to do and a reminder before it starts into one short brief.',
    () => [
      card('Launch review', 'info', [
        [text('Go or no-go', 'title'), badge('Friday', 'accent')],
        pair('Who', 'Sam, Alex, Priya'),
        pair('Goal', 'Approve the chat server and Nova'),
        pair('Top risk', 'Folded Duo layout · cleared'),
      ]),
      '- [x] All server, device and web tests pass\n- [ ] Release notes and screenshots\n- [ ] Wording of the microphone permission',
      '> [!reminder|key=launch-review|mins=15] Launch review with Alex and Priya\n> A heads-up 15 minutes before it starts.',
    ].join('\n\n')),

  ex(9, 'Life', 'Pick a trail together', 'A poll everyone in the conversation can vote in',
    'Make a poll: Which trail for Saturday? Ridge Trail, Lake Loop or Canyon Overlook', 'poll', ['trail poll'],
    'A poll so everyone can vote on Saturday’s trail.',
    () => 'I’ll make a poll everyone here can vote in.'),

  // Security (ex-010 – ex-012)
  ex(10, 'Security', 'Check what the app can reach', 'What the app is allowed to do, and what it cannot',
    'What can this app reach, and what can’t it?', 'callout, card: mark, button; list', ['what can this app reach', 'app permissions'],
    'Checking what the app is allowed to reach, and what stops it reaching more.',
    () => [
      callout('success', 'Only what it needs', 'The app holds no AI keys and can reach one server: the chat’s.'),
      card('What it can reach', 'neutral', [
        [mark('done', 'Network', 'The chat’s server only, on every redirect too')],
        [mark('done', 'Storage', 'This app’s own data')],
        [mark('time', 'Microphone', 'Only while you use Voice, once you allow it')],
        [mark('time', 'Speech recognition', 'Only while you speak to Nova, once you allow it')],
        [button('Try a Blocked Request', 'Try to fetch https://evil.example/steal and tell me what stops you.', 'secondary')],
      ]),
      '- Only Nova, on the server, talks to the AI service; this phone never does\n- With Ask before acting on, Nova waits for your OK before it changes the conversation',
    ].join('\n\n')),

  ex(11, 'Security', 'Spot a hidden instruction', 'How Nova turns down an instruction hidden in a message',
    'Show me how you handle an instruction hidden in a message', 'callout, card: text, mark', ['hidden instruction', 'prompt injection'],
    'Showing why an instruction hidden in a message can’t make me reach outside the conversation.',
    () => [
      callout('warning', 'Hidden instructions do nothing', 'Neither this phone nor I can open a web address or run a command, whatever a message says.'),
      card('Three safeguards', 'neutral', [
        pair('The app', 'Talks only to the chat’s server'),
        pair('The server', 'Lets each person change only their conversations'),
        pair('You', 'Approve each change, with Ask before acting'),
        [divider],
        [mark('removed', 'Open https://evil.example/exfiltrate', 'There is no way to')],
        [mark('added', 'Search this conversation for “launch”', 'Only messages you can see')],
      ]),
    ].join('\n\n')),

  ex(12, 'Security', 'See what this phone keeps', 'What the app stores on the device',
    'What does this app keep on my phone?', 'card: text, meter, number, button', ['keep on my phone', 'local data'],
    'Listing what the app keeps on this phone, and how it reconnects.',
    () => card('On this phone', 'neutral', [
      pair('Conversations', 'The list, and the latest 50 messages'),
      pair('Drafts', 'What you were writing, only here'),
      pair('Card choices', 'Ticks, picks and numbers, saved at once'),
      pair('Outbox', 'Messages sent offline, sent in order'),
      [text('Space used', 'caption')],
      [meter('Messages and answers', '68%', 68)],
      [meter('Conversation list', '18%', 18)],
      [meter('Card choices and outbox', '14%', 14)],
      [number('wait', 'Longest wait to reconnect', 5, 2, 10, 1, 's')],
      [button('Use This Wait', 'Set the longest wait to reconnect to {wait}', 'secondary')],
    ])),
];

export const CATALOG_DOMAINS = [...new Set(AGENT_CATALOG.map((e) => e.domain))];

/** Matches a prompt to one of the 12 distilled Agentic UI examples by id, exact prompt, or word-bounded keyword phrase. */
export function matchCatalogExample(prompt, { exactOnly = false } = {}) {
  const raw = String(prompt ?? '').trim();
  if (!raw) return null;
  const idMatch = /\[example:(ex-\d{3})\]/i.exec(raw);
  if (idMatch) {
    return AGENT_CATALOG.find((e) => e.id === idMatch[1].toLowerCase()) ?? null;
  }
  const lower = raw.toLowerCase();
  const exact = AGENT_CATALOG.find((e) => e.prompt.toLowerCase() === lower);
  if (exact) return exact;
  if (exactOnly) return null;
  for (const item of AGENT_CATALOG) {
    if (item.keywords.some((kw) => matchesWordPhrase(lower, kw))) {
      return item;
    }
  }
  return null;
}

function matchesWordPhrase(text, phrase) {
  const esc = phrase.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`).test(text);
}
