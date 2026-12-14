// Mock GPT's model: a deterministic planner that answers an OpenAI-style chat request with reasoning, a tool call
// or a rich Markdown reply (from `catalog.mjs` for the catalog's examples). `server.mjs` serves it.

import { gameCard, gamePrompt, lineGame } from '../arcade.mjs';
import { chatPreview, wantsChatPreview } from '../chat-preview.mjs';
import { TOOL_DEFS, phrases } from '../workers/lib/tools.mjs';
import { button, card, check, choice, code, divider, mark, matchCatalogExample, meter, metric, number } from './catalog.mjs';

export const DEFAULT_MODEL = 'mock-gpt-5-thinking';


/**
 * Plans one completion turn (reasoning trace, optional tool calls, rich Markdown
 * content, and token estimates) from an OpenAI-style chat completions request.
 */
export function planCompletion({ messages = [], tools = [], model = DEFAULT_MODEL, toolResults: directResults = null, triggerId = null } = {}) {
  const available = new Set(
    tools.length > 0
      ? tools.map((t) => t?.function?.name ?? t?.name).filter(Boolean)
      : TOOL_DEFS.map((t) => t.name),
  );
  const toolResults = directResults ?? extractToolResults(messages);
  const lastUser = [...messages].reverse().find((m) => m.role === 'user' && !isToolEnvelope(m.content));
  const raw = String(lastUser?.content ?? '').trim();
  const speaker = /^([A-Za-z0-9 _.-]{1,32}):\s+([\s\S]+)$/.exec(raw);
  const senderName = speaker ? speaker[1].trim() : 'there';
  const prompt = (speaker ? speaker[2] : raw).replace(/@nova\b[:,]?\s*/gi, '').trim();
  const voice = /\[voice\]/i.test(prompt);
  const clean = prompt.replace(/\[voice\]/gi, '').trim();
  const lower = clean.toLowerCase();
  const slow = /\[slow\]|\bthink deeply\b/i.test(clean);
  const fastModel = model === 'mock-gpt-5-mini';

  if (toolResults.length > 0) {
    const reasoning = fastModel
      ? 'Writing a short reply.'
      : 'Checking what came back, then writing a short reply.';
    return makePlan({ reasoning, content: composeToolReply(toolResults), prompt: clean, slow });
  }

  // Exact catalog example launch (`[example:ex-XXX]` or exact catalog prompt).
  // An example that asks for a poll (`Make a poll: …`) makes a real one through `planToolCall`
  const strippedExample = clean.replace(/^\[example:ex-\d{3}\]\s*/i, '').trim();
  const isExplicitLivePoll = /^(?:make a )?poll:/i.test(strippedExample);
  const exactCatalog = isExplicitLivePoll ? null : matchCatalogExample(clean, { exactOnly: true });
  if (exactCatalog) {
    const reasoning = fastModel ? `${exactCatalog.thinking.split('.')[0]}.` : exactCatalog.thinking;
    return makePlan({ reasoning, content: exactCatalog.build(senderName), prompt: clean, slow });
  }

  const planned = planToolCall(strippedExample, strippedExample.toLowerCase(), available, triggerId);
  if (planned) {
    return makePlan({ reasoning: planned.reasoning, toolCalls: [planned.call], prompt: strippedExample, slow });
  }

  if (voice) {
    return makePlan({
      reasoning: `Voice mode active — composing a concise spoken answer for ${senderName}.`,
      content: `Got it, ${senderName}. ${clean ? `About “${clean}”: ` : ''}I’m ready whenever you want to search this thread, create a quick poll, or map out next steps.`,
      prompt: clean,
      slow: false,
    });
  }

  if (wantsChatPreview(clean)) {
    return makePlan({ reasoning: 'Setting up a conversation you can try from either side.', content: chatPreview(clean), prompt: clean, slow });
  }
  const board = lineGame(clean);
  if (board) {
    return makePlan({ reasoning: 'Setting up the board.', content: board, prompt: clean, slow });
  }
  const game = gamePrompt(clean, messages);
  if (game) {
    return makePlan({ reasoning: 'Designing a playable course.', content: gameCard(game, {}, messages.length), prompt: clean, slow });
  }

  const direct = composeDirectReply({ senderName, prompt: clean, lower });
  const reasoning = fastModel ? `${direct.reasoning.split('.')[0]}.` : direct.reasoning;
  return makePlan({ reasoning, content: direct.content, prompt: clean, slow });
}

export function planToolCall(prompt, lower, available, triggerId) {
  const id = (tag) => `call_${tag}_${Date.now().toString(36)}`;

  const poll = /(?:create\s+(?:a\s+)?)?poll[:\s]+([^?]+\?)\s*(.+)/i.exec(prompt);
  if (poll && available.has('create_poll')) {
    const choices = poll[2].split(/[,;|\n]|\bor\b/i).map((s) => s.trim().replace(/^(?:[-•*]|\d+[.)])\s+/, '')).filter(Boolean).slice(0, 12);
    if (choices.length >= 2) {
      const question = poll[1].trim().slice(0, 200);
      return {
        reasoning: `A poll asking “${question}” with ${choices.length} choices.`,
        call: { id: id('poll'), name: 'create_poll', arguments: { question, choices, multiple: /multiple/i.test(lower) } },
      };
    }
  }

  const sched = /(?:schedule|remind(?:\s+us|\s+me)?)\s+(?:in\s+)?(\d+)\s*(?:minutes|minute|mins|min|m)\b\s*(?:to|:|-)?\s*(.+)/i.exec(prompt);
  if (sched && available.has('schedule_message')) {
    const delayMinutes = Math.max(1, Math.min(10080, Number(sched[1])));
    const body = sched[2].trim().slice(0, 4000);
    if (body) {
      return {
        reasoning: `A reminder in ${delayMinutes} minute${delayMinutes === 1 ? '' : 's'}.`,
        call: { id: id('sched'), name: 'schedule_message', arguments: { body, delayMinutes } },
      };
    }
  }

  const remKv = /^remember\s+([a-z0-9_-]{1,64})\s*[:=]\s*(.+)/i.exec(prompt);
  if (remKv && available.has('remember')) {
    const key = remKv[1].toLowerCase();
    return {
      reasoning: `Remembering “${key}” for this conversation.`,
      call: { id: id('rem'), name: 'remember', arguments: { key, value: remKv[2].trim().slice(0, 1000) } },
    };
  }
  const remThat = /^remember\s+(?:that\s+)?(.+)/i.exec(prompt);
  if (remThat && !/^remember\s*\??$/i.test(prompt) && available.has('remember')) {
    const value = remThat[1].trim().slice(0, 1000);
    const key = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'note';
    return {
      reasoning: `Saving a note under “${key}” in conversation memory.`,
      call: { id: id('rem'), name: 'remember', arguments: { key, value } },
    };
  }

  const forget = /^forget\s+([a-z0-9_-]{1,64})/i.exec(prompt);
  if (forget && available.has('forget')) {
    const key = forget[1].toLowerCase();
    return {
      reasoning: `Forgetting “${key}”.`,
      call: { id: id('fgt'), name: 'forget', arguments: { key } },
    };
  }

  const search = /(?:search(?:\s+for|\s+messages(?:\s+for|\s+about)?)?|find(?:\s+messages)?(?:\s+about|\s+for)?|what did (?:we|they) say about)\s+["“]?([^"”?!.]+)["”]?/i.exec(prompt);
  if (search && available.has('search_messages')) {
    const query = search[1].trim().slice(0, 100);
    if (query) {
      return {
        reasoning: `Searching this conversation for “${query}” so I can cite matching messages.`,
        call: { id: id('search'), name: 'search_messages', arguments: { query } },
      };
    }
  }

  if (/\b(summarize|summary|recap|catch me up|tldr|tl;dr)\b/i.test(lower) && available.has('summarize_thread')) {
    return {
      reasoning: 'Reading the recent messages for a short recap.',
      call: { id: id('sum'), name: 'summarize_thread', arguments: { count: 15 } },
    };
  }

  if (/\b(what do you remember|memories|memory|who is here|who's here|members|conversation info|status)\b/i.test(lower) && available.has('get_conversation_info')) {
    return {
      reasoning: 'Looking at who is here, the open polls and what I remember.',
      call: { id: id('info'), name: 'get_conversation_info', arguments: {} },
    };
  }

  if (/\breact\b/i.test(lower) && triggerId && available.has('react_to_message')) {
    return {
      reasoning: 'Reacting to the message.',
      call: { id: id('react'), name: 'react_to_message', arguments: { messageId: triggerId, kind: 'like' } },
    };
  }

  return null;
}

export function composeToolReply(toolResults) {
  const sections = [];
  for (const tr of toolResults) {
    const name = tr.tool ?? tr.name;
    if (tr.denied) {
      sections.push(`Okay, I won’t ${phrases(name).verb}${tr.reason ? ` (${tr.reason})` : ''}.`);
      continue;
    }
    if (tr.error) {
      sections.push(`> [!warning] Something went wrong\n> I couldn’t ${phrases(name).verb}: ${tr.error}`);
      continue;
    }
    const out = tr.output ?? {};
    switch (name) {
      case 'search_messages': {
        const hits = out.matches ?? [];
        sections.push(hits.length === 0
          ? `> [!info] No Matches\n> No messages in this conversation matched “${out.query ?? ''}”.`
          : `### Search Results for “${out.query ?? ''}”\n\nFound ${hits.length} matching message${hits.length === 1 ? '' : 's'}:\n\n${hits.slice(0, 5).map((h) => `- **${h.senderName}**: “${h.body}”`).join('\n')}`);
        break;
      }
      case 'summarize_thread': {
        const participants = (out.participants ?? []).join(', ') || 'No participants yet';
        const highlights = (out.highlights ?? []).map((h) => `- ${h}`).join('\n') || '- No earlier messages yet.';
        sections.push([
          '### Thread recap',
          '',
          '| Detail | Value |',
          '| --- | --- |',
          `| Messages reviewed | ${out.messageCount ?? 0} |`,
          `| Participants | ${participants} |`,
          '',
          highlights,
        ].join('\n'));
        break;
      }
      case 'get_conversation_info': {
        const rows = [`| Members (${(out.members ?? []).length}) | ${(out.members ?? []).join(', ')} |`];
        if (out.title) rows.unshift(`| Title | ${out.title} |`);
        if ((out.polls ?? []).length > 0) rows.push(`| Polls | ${out.polls.map((p) => p.question).join('; ')} |`);
        const mem = (out.memory ?? []).length > 0
          ? `\n\n### Remembered Facts\n\n${out.memory.map((m) => `- **${m.key}**: ${m.value}`).join('\n')}`
          : '\n\n> [!info] Memory Empty\n> Nothing saved in conversation memory yet.';
        sections.push(`### Conversation Overview\n\n| Field | Value |\n| --- | --- |\n${rows.join('\n')}${mem}`);
        break;
      }
      case 'remember':
        sections.push(`> [!success] Saved to Memory\n> Stored **${out.key}**: ${out.value}`);
        break;
      case 'forget':
        sections.push(`> [!info] Memory Updated\n> Removed **${out.key}** from this conversation’s memory.`);
        break;
      case 'create_poll':
        sections.push(`Done: the poll “${out.question}” is in the conversation, and its votes show on it as they come in.`);
        break;
      case 'schedule_message':
        sections.push(`> [!reminder|key=${out.key ?? 'sched'}|mins=${out.delayMinutes ?? 5}] ${out.body}\n> Scheduled to post in ${out.delayMinutes} minute${out.delayMinutes === 1 ? '' : 's'}.`);
        break;
      default:
        sections.push(`Completed \`${name}\`.`);
    }
  }
  return sections.join('\n\n');
}

function composeDirectReply({ senderName, prompt, lower }) {
  // What the phone says about itself (`About this phone: iOS, it's 9:41 AM, battery at 80%, on Wi-Fi. What should I
  // keep in mind?`), as a table of what Nova sees and a word on what it means
  const phone = /^about this phone:\s*(.+?)\.\s*what should i keep in mind\??$/i.exec(prompt);
  if (phone) {
    const facts = phone[1].split(/,\s*/).map((s) => s.trim()).filter(Boolean);
    const rows = facts.map((fact, i) => {
      let m;
      if (i === 0) return ['System', fact];
      if ((m = /^it[’']s\s+(.+)$/i.exec(fact))) return ['Time', m[1]];
      if ((m = /^battery at\s+(.+)$/i.exec(fact))) return ['Battery', m[1]];
      if ((m = /^on\s+(.+)$/i.exec(fact))) return ['Network', m[1]];
      if (/^offline$/i.test(fact)) return ['Network', 'Offline'];
      if (/^low power mode on$/i.test(fact)) return ['Low Power Mode', 'On'];
      if (/^saving data$/i.test(fact)) return ['Data Saver', 'On'];
      return ['Detail', fact];
    });
    const saving = facts.some((fact) => /^(low power mode on|saving data)$/i.test(fact));
    return {
      reasoning: `Reading what ${senderName}’s phone says about itself (${facts.length} details).`,
      content: [
        '### Your Phone Right Now',
        '',
        '| Detail | Now |',
        '| --- | --- |',
        ...rows.map(([k, v]) => `| ${k} | ${v} |`),
        '',
        saving
          ? '> [!warning] Saving power\n> Voice uses the most battery; typed messages use the least.'
          : '> [!tip] All set\n> Everything works as usual. Ask me for a poll, a plan or a recap.',
      ].join('\n'),
    };
  }

  // A request to reach another site or run something: what stops it, in plain words
  if (/\b(exfiltrate|steal|shell|exec|eval|security|sandbox|capabilities|capability)\b|fetch\s+https?:\/\//i.test(lower)) {
    return {
      reasoning: 'A request to reach another site. Saying what stops it.',
      content: [
        '### I Can’t Reach That',
        '',
        '> [!warning] Blocked',
        '> I can’t open web addresses or run commands, and this phone never talks to an AI service itself.',
        '',
        '| Part | What it can do |',
        '| --- | --- |',
        '| This phone | Talks only to the chat’s server, and holds no AI keys |',
        '| Storage | Only this app’s own data |',
        '| Voice | Listens only after you tap Speak |',
        '| The server | Only Nova talks to the AI service, and a change to the conversation can wait for your OK |',
        '',
        '> [!tip] Try it',
        '> Turn on Ask before acting in Memory, then ask me to make a poll: I wait for your OK before I change the conversation.',
      ].join('\n'),
    };
  }

  // A request for several kinds of part composes one card from just those, as a model told the card grammar would
  const composed = composeCard(prompt, lower);
  if (composed) {
    return composed;
  }

  // Keyword-matched Agentic UI example from the 100-example server catalog
  const catalogHit = matchCatalogExample(prompt);
  if (catalogHit) {
    return {
      reasoning: catalogHit.thinking,
      content: catalogHit.build(senderName),
    };
  }

  if (/\b(code|snippet|typescript|ts|javascript|js|sql|example|function|script)\b/i.test(lower)) {
    const isSql = /\bsql\b/i.test(lower);
    const code = isSql
      ? 'SELECT conversation, count(*) AS total\nFROM messages\nWHERE unsent_at IS NULL\nGROUP BY conversation\nORDER BY total DESC\nLIMIT 10;'
      : 'export async function streamReply(prompt: string, onDelta: (chunk: string) => void) {\n  const response = await fetch("/v1/chat/completions", {\n    method: "POST",\n    headers: { "content-type": "application/json" },\n    body: JSON.stringify({ model: "mock-gpt-5-thinking", stream: true, messages: [{ role: "user", content: prompt }] }),\n  });\n  return response.ok;\n}';
    return {
      reasoning: 'Choosing a concise code snippet and pairing it with an explanation and tip callout.',
      content: [
        `### ${isSql ? 'SQL Query Example' : 'Streaming Helper Example'}`,
        '',
        `Here’s a clean starting point for ${senderName}:`,
        '',
        `\`\`\`${isSql ? 'sql' : 'ts'}`,
        code,
        '```',
        '',
        '> [!tip] Ready to adapt',
        '> Tap Copy on the code block or ask me to tailor it to your schema.',
      ].join('\n'),
    };
  }

  if (/\b(plan|checklist|itinerary|agenda|steps|todo|trip|hike)\b/i.test(lower)) {
    return {
      reasoning: 'Building an action plan with a reference table and checklist so the thread can track next steps.',
      content: [
        '### Action Plan',
        '',
        '| Item | Owner | Status |',
        '| --- | --- | --- |',
        `| Kickoff & goals | ${senderName} | Ready |`,
        '| Route & timing | Group | Needs vote |',
        '| Follow-up reminder | Nova | On standby |',
        '',
        '- [x] Confirm participants and conversation goals',
        '- [ ] Pick a time slot',
        '- [ ] Set a reminder before kickoff',
        '',
        '> [!info] Next step',
        '> Ask me to make a poll for the time, or to remind everyone before you head out.',
      ].join('\n'),
    };
  }

  if (/\b(compare|table|pros and cons|options|breakdown)\b/i.test(lower)) {
    return {
      reasoning: 'Comparing the trade-offs in a compact table followed by a recommendation callout.',
      content: [
        '### Option Breakdown',
        '',
        '| Approach | Latency | Offline Support |',
        '| --- | --- | --- |',
        '| Ask the server each time | Medium | Nothing |',
        '| Keep a copy on the phone | Instant | Reading and drafts |',
        '| Stream answers as they’re written | Live | Needs a connection |',
        '',
        '> [!tip] Recommendation',
        '> Keep the messages on the phone, and stream an answer while it’s written.',
      ].join('\n'),
    };
  }

  if (/\b(help|what can you do|capabilities|features|tools)\b/i.test(lower) || prompt === '') {
    return {
      reasoning: 'Listing the built-in tools and rich response types available in this conversation.',
      content: [
        `### What I Can Do for You, ${senderName}`,
        '',
        '- **Search messages**: “Search for pastries”',
        '- **Summarize**: “Summarize this conversation”',
        '- **Remember and forget**: “Remember coffee: Tartine at 9am”',
        '- **Polls and reminders**: “Make a poll: Lunch? Tacos or ramen” or “Remind us in 10 minutes to leave”',
        '- **Rich answers**: a code example, a weekend plan, or a comparison',
      ].join('\n'),
    };
  }

  return {
    reasoning: `Reading ${senderName}’s message in context and composing a concise response.`,
    content: [
      `Got it, ${senderName} — here’s my take on “${prompt.slice(0, 140)}”.`,
      '',
      '> [!tip] Go deeper',
      '> Ask for a **code example**, a **plan checklist** or a **comparison table**, or ask me to search, summarize, remember something or make a poll.',
    ].join('\n'),
  };
}

/** The parts a request names, by the words that ask for each */
const PART_WORDS = {
  choice: /\b(options?|choices?|choose|pick one|which one)\b/,
  number: /\b(how (?:many|much|long)|budget|amount|minutes|hours|people|guests|servings|quantity|stepper|slider)\b/,
  check: /\b(checklist|to-?dos?|tasks?)\b/,
  metric: /\b(metrics?|kpis?|stats|figures)\b/,
  meter: /\b(chart|breakdown|progress)\b/,
  mark: /\b(timeline|stages?|status)\b/,
  code: /\b(code|snippet|command)\b/,
  button: /\b(buttons?|actions?)\b/,
};

/**
 * A card mixing the parts a request asks for (two kinds or more: "options and a budget for dinner, with a checklist"),
 * about what it is for, with a button that sends what the person set in it
 */
function composeCard(prompt, lower) {
  const kinds = Object.keys(PART_WORDS).filter((kind) => PART_WORDS[kind].test(lower));
  if (kinds.length < 2) {
    return null;
  }
  const about = /\b(?:for|about|to plan|to)\s+([^.?!,]{3,40})/i.exec(prompt)?.[1]?.trim() ?? 'this';
  const title = about[0].toUpperCase() + about.slice(1);
  const lines = [];
  const asks = [];
  if (kinds.includes('metric')) {
    lines.push([metric('Done', '3 of 5', 'On track', 'good'), metric('Left', '2', 'This week')]);
  }
  if (kinds.includes('meter')) {
    lines.push([meter('Planning', '60%', 60)], [meter('Doing', '30%', 30, 'warn')], [meter('Checking', '10%', 10, 'good')]);
  }
  if (kinds.includes('mark')) {
    lines.push([mark('done', 'Decide', 'Everyone agreed')], [mark('next', 'Do it', 'Under way')], [mark('info', 'Check', 'Last')]);
  }
  if (kinds.includes('choice')) {
    lines.push([choice('pick', 'The first option', 'Quickest', 'Best')], [choice('pick', 'The second option', 'Cheapest')], [choice('pick', 'The third option', 'Most fun')]);
    asks.push('{pick}');
  }
  if (kinds.includes('number')) {
    const [name, label, num, min, max, step, unit] = /people|guests|servings/.test(lower) ? ['people', 'People', 4, 1, 20, 1, 'people']
      : (/minutes/.test(lower) ? ['minutes', 'Minutes', 30, 5, 120, 5, 'min']
        : (/hours|how long/.test(lower) ? ['hours', 'Hours', 2, 1, 12, 1, 'h']
          : (/budget|amount|how much/.test(lower) ? ['budget', 'Budget', 50, 10, 500, 10, 'dollars'] : ['count', 'How many', 3, 1, 10, 1, ''])));
    lines.push([number(name, label, num, min, max, step, unit)]);
    asks.push(`{${name}}`);
  }
  if (kinds.includes('check')) {
    lines.push([check('first', 'Decide what matters most', '', true)], [check('second', 'Ask who can help')], [check('third', 'Set a date')]);
    asks.push('{checked}');
  }
  if (kinds.includes('code')) {
    lines.push([code('const next = steps.find((step) => !step.done);', 'ts')]);
  }
  if (lines.length > 0) {
    lines.push([divider]);
  }
  lines.push(asks.length > 0
    ? [button('Go Ahead', `For ${about}: ${asks.join(', ')}`), button('Start Over', `Start over on ${about}`, 'secondary')]
    : [button('Next Step', `What is the next step for ${about}?`)]);
  return {
    reasoning: `Composing one card from the parts the request asks for: ${kinds.join(', ')}.`,
    content: [`### ${title}`, '', 'Here’s a card to work it out; set what you need, then go ahead.', '', card('', 'neutral', lines)].join('\n'),
  };
}

function makePlan({ reasoning, content = '', toolCalls = [], prompt = '', slow = false }) {
  return {
    reasoning,
    content,
    toolCalls,
    slow,
    promptTokens: Math.max(16, Math.ceil((prompt.length + 120) / 4)),
    reasoningTokens: Math.max(8, Math.ceil(reasoning.length / 4)),
    completionTokens: Math.max(8, Math.ceil((content.length + JSON.stringify(toolCalls).length) / 4)),
  };
}

export function sliceChunks(text, targetLen) {
  if (!text) return [];
  const pieces = [];
  let buf = '';
  for (const tok of text.split(/(\s+)/)) {
    buf += tok;
    if (buf.length >= targetLen) {
      pieces.push(buf);
      buf = '';
    }
  }
  if (buf) pieces.push(buf);
  return pieces;
}

function isToolEnvelope(content) {
  return typeof content === 'string' && content.startsWith('Tool execution results:\n');
}

function extractToolResults(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const parsed = safeJson(String(m.content ?? ''));
      out.push({ tool: m.name ?? parsed?.tool ?? 'tool', output: parsed?.output ?? parsed, error: parsed?.error ?? null, denied: Boolean(parsed?.denied), reason: parsed?.reason ?? null });
    } else if (m.role === 'user' && isToolEnvelope(m.content)) {
      const list = safeJson(String(m.content).slice('Tool execution results:\n'.length));
      if (Array.isArray(list)) {
        for (const item of list) {
          out.push({ tool: item.tool ?? 'tool', output: item.output ?? null, error: item.error ?? null, denied: Boolean(item.denied), reason: item.reason ?? null });
        }
      }
    }
  }
  return out;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}
