// The chat's seed: four people, Nova (the agent), a direct conversation between each two people, Sam's with Alex,
// Priya and Jordan holding messages, the Weekend Plans group, and Sam's conversation with Nova. `seed` writes it to an
// empty Snapback 6 server through its ops.

import { AGENT } from './schema.ts';
import { buildFormattingPayload, parseRichBlocks } from './workers/lib/rich.mjs';

// The model Nova's row names and its welcome says it answered with: Mock GPT's
const WELCOME_MODEL = 'mock-gpt-5-thinking';

export const PEOPLE = [
  { id: 'sam', name: 'Sam Rivera', short: 'Sam', initials: 'SR', phone: '+1-415-555-0100', email: 'sam.rivera@mail.example' },
  { id: 'alex', name: 'Alex Morgan', short: 'Alex', initials: 'AM', phone: '+1-415-555-0101', email: 'alex.morgan@mail.example' },
  { id: 'priya', name: 'Priya Shah', short: 'Priya', initials: 'PS', phone: '+1-415-555-0102', email: 'priya.shah@mail.example' },
  { id: 'jordan', name: 'Jordan Lee', short: 'Jordan', initials: 'JL', phone: '+1-415-555-0103', email: 'jordan.lee@mail.example' },
];

export const NOVA = {
  account: AGENT,
  handle: 'nova',
  name: 'Nova',
  short: 'Nova',
  initials: 'NV',
  bio: 'AI assistant that can search messages, summarize threads, remember facts, create polls, and schedule reminders.',
  phone: '',
  email: 'nova@agent.example',
  model: WELCOME_MODEL,
  systemPrompt: 'You are Nova, a concise, helpful AI assistant inside Chat. Use tools when helpful and cite messages accurately.',
  tools: ['search_messages', 'summarize_thread', 'get_conversation_info', 'remember', 'forget', 'create_poll', 'schedule_message', 'react_to_message'],
};

// Each of Sam's direct conversations: how many seconds before now it began, and its messages, `true` for Sam's.
// Jordan's has `history` older messages, 30 seconds apart from `SAMPLES`, which a transcript pages through.
export const DIRECT = {
  alex: { ago: 900, bodies: [
    [false, 'Hey! Are you around this afternoon?'],
    [false, 'I was thinking we could grab a coffee.'],
    [true, 'Yes! I just have one thing to finish.'],
    [true, 'How does 3 sound?'],
    [false, 'Perfect. The little place on the corner?'],
    [true, 'The one with the really good pastries?'],
    [false, 'That’s the one ☺️'],
    [false, 'I’ll try to get us a table outside.'],
    [true, 'Love that. It’s such a nice day.'],
    [false, 'Also, remind me to show you the photos from the weekend.'],
    [true, 'Oh yes, I want to see those!'],
    [true, 'See you there 🙂'],
  ] },
  priya: { ago: 6660, bodies: [
    [false, 'Morning! Did the package arrive?'],
    [true, 'It did, thank you so much!'],
    [false, 'Yay 🎉 Let me know if it fits.'],
    [true, 'Trying it on tonight. I’ll send a picture.'],
  ] },
  jordan: { ago: 56640, history: 240, bodies: [
    [true, 'Are we still on for the game on Saturday?'],
    [false, 'Absolutely. I’ll pick you up at 6.'],
    [true, 'Great, I’ll bring snacks.'],
    [false, 'Perfect, see you then!'],
  ] },
};

export const SAMPLES = [
  'Did you get a chance to look at that place?',
  'I did! It looks lovely.',
  'Let’s make a plan for the weekend.',
  'Sounds good to me.\nSaturday or Sunday?',
  'Saturday works. I can head over after lunch.',
  'Perfect 👌',
];

// A group of Sam, Alex and Priya, which Priya started before Sam and Alex's conversation: who sent each message.
// Alex loves the fourth.
export const GROUP = { key: 'weekend', title: 'Weekend Plans', owner: 'priya', people: ['sam', 'alex', 'priya'], ago: 3600, loved: { by: 'alex', message: 4 }, bodies: [
  ['priya', 'Who’s in for a hike on Sunday?'],
  ['alex', 'Me! Somewhere with a view, please.'],
  ['sam', 'Count me in. @priya, you pick the trail?'],
  ['priya', 'On it. Leaving at 9 so we beat the heat.'],
] };

// How far each member other than Sam has read, by `<their conversation>/<them>`: all of it, through their own last
// message, or through a message's place. Sam has read everything, and everyone has received everything.
export const READ = { 'sam-alex/alex': 'all', 'sam-priya/priya': 'all', 'sam-jordan/jordan': 'theirs', 'weekend/alex': 'all', 'weekend/priya': 3 };

// Nova's welcome in Sam's conversation with it, sent a day before now
export const WELCOME = {
  ago: 86400,
  body: 'Hi Sam! I’m Nova. Ask me to search this thread, summarize messages, remember facts, draft a plan or code snippet, create polls, or schedule reminders.',
  model: WELCOME_MODEL,
  thinking: 'Welcoming Sam and summarizing the built-in agentic tools and rich responses available in this conversation.',
  thinkingMs: 420,
  followups: ['Share a TypeScript code example', 'Draft a weekend plan checklist', 'Compare sync options in a table'],
  blocks: parseRichBlocks([
    '### Hi Sam, I’m Nova',
    '',
    'I can run tools inside this chat and stream thinking steps and structured answers:',
    '',
    '- Search messages with citations (“search pastries”)',
    '- Summarize discussions or remember shared facts',
    '- Create polls, schedule reminders, or share code snippets & plans',
    '',
    '> [!tip] Try it out',
    '> Ask for a “code example”, “weekend plan”, or “compare options”.',
  ].join('\n')),
};

/** Each conversation's key, kind, owner, members, title and messages (`key`, `sender`, `body`, `at` seconds ago) */
export function conversations() {
  const list = [];
  for (const [i, a] of PEOPLE.entries()) {
    for (const b of PEOPLE.slice(i + 1)) {
      const seed = a.id === 'sam' ? DIRECT[b.id] : undefined;
      const history = Array.from({ length: seed?.history ?? 0 }, (_, index) => ({
        key: `history-${index}`,
        sender: index % 4 >= 2 ? a.id : b.id,
        body: SAMPLES[index % SAMPLES.length],
        ago: seed.ago + 7200 + (seed.history - 1 - index) * 30,
      }));
      const messages = (seed?.bodies ?? []).map(([mine, body], index) => ({ key: `seed-${index + 1}`, sender: mine ? a.id : b.id, body, ago: seed.ago - index * 25 }));
      list.push({ key: `${a.id}-${b.id}`, kind: 'direct', owner: a.id, people: [a.id, b.id], ago: (seed?.ago ?? 86400) + 86400, messages: [...history, ...messages] });
    }
  }
  const messages = GROUP.bodies.map(([sender, body], index) => ({ key: `seed-${index + 1}`, sender, body, ago: GROUP.ago - index * 40, mentions: [...body.matchAll(/@(\w+)/g)].map(m => m[1]) }));
  list.push({ key: GROUP.key, kind: 'group', title: GROUP.title, owner: GROUP.owner, people: GROUP.people, ago: GROUP.ago + 600, messages });
  return list;
}

/**
 * Writes the seed to an empty server through its ops, with messages sent when the seed says, before now: `service` is
 * the service's typed API (`createServiceApi`), and `person(id)` one signed in as that person (`createTypedApi`)
 */
export async function seed({ service, person }) {
  const now = Date.now();
  const at = ago => now - ago * 1000;
  const devices = Object.fromEntries(await Promise.all(PEOPLE.map(async p => [p.id, await person(p.id)])));

  for (const p of PEOPLE) {
    must(await service.ops.putProfile({ id: p.id, name: p.name, short: p.short, initials: p.initials, handle: p.id, bio: null, phone: p.phone, email: p.email, isAgent: false }));
  }
  must(await service.ops.putProfile({ id: NOVA.account, name: NOVA.name, short: NOVA.short, initials: NOVA.initials, handle: NOVA.handle, bio: NOVA.bio, phone: null, email: NOVA.email, isAgent: true }));
  must(await service.ops.putAgent({ handle: NOVA.handle, model: NOVA.model, systemPrompt: NOVA.systemPrompt, tools: NOVA.tools, requireApproval: false, enabled: true }));

  // The conversations at once, each one's ops in order
  await Promise.all(conversations().map(async chat => {
    const [first, ...rest] = chat.people.filter(id => id !== chat.owner);
    must(await service.ops.startChat(chat.key, { kind: chat.kind, title: chat.title ?? null, background: null, owner: chat.owner, other: first ?? null }));
    // Only a room's owner or admins grant its other members
    for (const id of rest) {
      must(await devices[chat.owner].roots.chats.grant(chat.key, id, 'member'));
    }
    for (const m of chat.messages) {
      must(await service.ops.importMessage(chat.key, { key: m.key, sender: m.sender, body: m.body, formatting: null, mentions: m.mentions?.length ? m.mentions : null, at: at(m.ago) }));
    }
    for (const id of chat.people) {
      const rule = id === 'sam' ? 'all' : READ[`${chat.key}/${id}`];
      const through = rule === 'all' ? chat.messages.length : rule === 'theirs' ? chat.messages.findLastIndex(m => m.sender === id) + 1 : rule ?? 0;
      if (chat.messages.length > 0) {
        must(await devices[id].ops.markReceived(chat.key, { through: chat.messages.length }));
      }
      if (through > 0) {
        must(await devices[id].ops.markSeen(chat.key, { through }));
        must(await devices[id].ops.markRead({ chat: chat.key, through }));
      }
    }
  }));
  must(await devices[GROUP.loved.by].ops.react(GROUP.key, { message: `seed-${GROUP.loved.message}`, kind: 'love', emoji: null }));

  must(await devices.sam.ops.openAgentChat({ rootId: 'nova-sam' }));
  const { ago, body, blocks, ...about } = WELCOME;
  const formatting = JSON.stringify(buildFormattingPayload({ ...about, blocks }));
  must(await service.ops.importMessage('nova-sam', { key: 'seed-1', sender: NOVA.account, body, formatting, mentions: null, at: at(ago) }));
  must(await devices.sam.ops.markRead({ chat: 'nova-sam', through: 1 }));
}

function must(outcome) {
  if (!outcome.accepted) {
    throw new Error(`The seed's op was refused with ${outcome.code}${outcome.detail ? `: ${outcome.detail}` : ''}. Seed only an empty server.`);
  }
  return outcome;
}
