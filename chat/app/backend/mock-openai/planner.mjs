// Mock GPT's model: a deterministic planner that answers an OpenAI-style chat request with reasoning, a tool call
// or a rich Markdown reply (from `catalog.mjs` for the catalog's examples). `server.mjs` serves it.

import { TOOL_DEFS } from '../workers/lib/tools.mjs';
import { matchCatalogExample } from './catalog.mjs';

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
    const names = toolResults.map((t) => t.tool ?? t.name).join(', ');
    const reasoning = fastModel
      ? `Formatting ${names} results concisely.`
      : `Reviewing results from ${names}, checking citations and participant names, and formatting a clear reply.`;
    return makePlan({ reasoning, content: composeToolReply(toolResults), prompt: clean, slow });
  }

  // Exact catalog example launch (`[example:ex-XXX]` or exact catalog prompt).
  // If the example's prompt explicitly triggers a live Snapback poll (`poll:`), let planToolCall execute it!
  const strippedExample = clean.replace(/^\[example:ex-\d{3}\]\s*/i, '').trim();
  const isExplicitLivePoll = /^poll:/i.test(strippedExample);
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

  const direct = composeDirectReply({ senderName, prompt: clean, lower });
  const reasoning = fastModel ? `${direct.reasoning.split('.')[0]}.` : direct.reasoning;
  return makePlan({ reasoning, content: direct.content, prompt: clean, slow });
}

function planToolCall(prompt, lower, available, triggerId) {
  const id = (tag) => `call_${tag}_${Date.now().toString(36)}`;

  const poll = /(?:create\s+(?:a\s+)?)?poll[:\s]+([^?]+\?)\s*(.+)/i.exec(prompt);
  if (poll && available.has('create_poll')) {
    const choices = poll[2].split(/[,;|\n]|\bor\b/i).map((s) => s.trim().replace(/^[-•*\d.)]+\s*/, '')).filter(Boolean).slice(0, 12);
    if (choices.length >= 2) {
      const question = poll[1].trim().slice(0, 200);
      return {
        reasoning: `Detected a poll request (“${question}”) with ${choices.length} choices. Invoking create_poll.`,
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
        reasoning: `Identified a delayed reminder (${delayMinutes} min). Calling schedule_message.`,
        call: { id: id('sched'), name: 'schedule_message', arguments: { body, delayMinutes } },
      };
    }
  }

  const remKv = /^remember\s+([a-z0-9_-]{1,64})\s*[:=]\s*(.+)/i.exec(prompt);
  if (remKv && available.has('remember')) {
    const key = remKv[1].toLowerCase();
    return {
      reasoning: `Storing “${key}” in persistent conversation memory via remember.`,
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
      reasoning: `Removing “${key}” from conversation memory via forget.`,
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
      reasoning: 'Reading recent messages via summarize_thread to prepare a concise recap.',
      call: { id: id('sum'), name: 'summarize_thread', arguments: { count: 15 } },
    };
  }

  if (/\b(what do you remember|memories|memory|who is here|who's here|members|conversation info|status)\b/i.test(lower) && available.has('get_conversation_info')) {
    return {
      reasoning: 'Inspecting members, active polls, and saved memory facts with get_conversation_info.',
      call: { id: id('info'), name: 'get_conversation_info', arguments: {} },
    };
  }

  if (/\breact\b/i.test(lower) && triggerId && available.has('react_to_message')) {
    return {
      reasoning: 'Adding a reaction to the triggering message.',
      call: { id: id('react'), name: 'react_to_message', arguments: { messageId: triggerId, kind: 'like' } },
    };
  }

  return null;
}

function composeToolReply(toolResults) {
  const sections = [];
  for (const tr of toolResults) {
    const name = tr.tool ?? tr.name;
    if (tr.denied) {
      sections.push(`> [!info] Action Skipped\n> Understood — I skipped \`${name}\`${tr.reason ? ` (${tr.reason})` : ''}.`);
      continue;
    }
    if (tr.error) {
      sections.push(`> [!warning] Tool Error\n> \`${name}\` reported: ${tr.error}`);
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
        sections.push([`> [!success] Poll Created\n> **${out.question}**`, '', ...(out.choices ?? []).map((c, i) => `${i + 1}. ${c}`)].join('\n'));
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
  // Context-aware device/time advice when the user shares live Exact context
  const ctxMatch = /\[context:\s*([^\]]+)\]/i.exec(prompt);
  if (ctxMatch) {
    const rawCtx = ctxMatch[1].trim();
    const pairs = rawCtx.split('|').map((s) => s.trim()).filter(Boolean).map((p) => {
      const idx = p.indexOf('=');
      return idx > 0 ? [p.slice(0, idx).trim(), p.slice(idx + 1).trim()] : ['Context', p];
    });
    const lowPower = /lowPower=true|saveData=true/i.test(rawCtx);
    const tableRows = pairs.map(([k, v]) => `| ${k} | ${v} |`).join('\n');
    return {
      reasoning: `Reading explicit device & conversation context shared by ${senderName} (${pairs.length} signals) to tailor recommendations.`,
      content: [
        '### Context-Aware Snapshot',
        '',
        '| Signal | Value |',
        '| --- | --- |',
        tableRows,
        '',
        lowPower
          ? '> [!warning] Power & Data Saver Active\n> Keeping sync light: local SQLite reads stay instant offline and stream updates stay coalesced.'
          : '> [!tip] Context Ready\n> Full live streaming and Voice Mode are ready. Try asking for a poll, action plan, or thread recap.',
      ].join('\n'),
    };
  }

  // Ibex capability security & prompt-injection boundary demonstration
  if (/\b(exfiltrate|steal|shell|exec|eval|ibex|security|sandbox|capabilities|capability)\b|fetch\s+https?:\/\//i.test(lower)) {
    return {
      reasoning: 'Detected a security / capability-boundary request. Explaining the Ibex grant boundary on the client and Snapback authority rules on the server.',
      content: [
        '### Ibex + Snapback Security Boundary',
        '',
        '> [!warning] Ungranted Action Blocked by Architecture',
        '> Arbitrary URLs, shell execution, and direct client-to-AI network calls are structurally impossible here.',
        '',
        '| Layer | Enforced Boundary |',
        '| --- | --- |',
        '| Client (Ibex GrantSet) | Network pinned strictly to Snapback (`127.0.0.1:4400`); zero AI keys or third-party hosts |',
        '| Storage (Ibex) | Scoped to `app:/data/chat.db`; no ambient filesystem access |',
        '| Voice (Ibex) | Mic & Speech Recognition only activate on explicit user tap |',
        '| Server (Snapback) | Only `service:agent` talks to AI; mutating tools obey row rules & approval gates |',
        '',
        '> [!tip] Try the Approval Gate',
        '> Enable Approval Gate in Context and ask `poll: Trail? Ridge, Lake` to see a mutating tool pause for your explicit confirmation.',
      ].join('\n'),
    };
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
        '- [ ] Pick final time slot (try `poll: Which time? 9am, 10am, Noon`)',
        '- [ ] Set a reminder before kickoff (`remind us in 15 minutes to head out`)',
        '',
        '> [!info] Next step',
        '> Ask me to turn any step into a live poll or scheduled reminder.',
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
        '| Direct HTTP only | Medium | Read-only |',
        '| SQLite device copy + `/changes` | Instant first frame | Cached reads + drafts |',
        '| Ephemeral stream (`agentStream`) | Live token deltas | Online streaming |',
        '',
        '> [!tip] Recommendation',
        '> Keep durable messages in SQLite + Snapback and stream transient thinking and tokens through `agentStream`.',
      ].join('\n'),
    };
  }

  if (/\b(help|what can you do|capabilities|features|tools)\b/i.test(lower) || prompt === '') {
    return {
      reasoning: 'Listing the built-in tools and rich response types available in this conversation.',
      content: [
        `### What I Can Do for You, ${senderName}`,
        '',
        '- **Search messages** with citations (`search pastries`)',
        '- **Summarize** recent discussion (`summarize this thread`)',
        '- **Remember & forget** shared facts (`remember coffee: Tartine at 9am`)',
        '- **Create polls & reminders** (`poll: Lunch? Tacos, Ramen` or `remind us in 10 minutes to leave`)',
        '- **Share rich answers**: ask for a `code example`, `weekend plan`, or `compare options`',
      ].join('\n'),
    };
  }

  return {
    reasoning: `Reading ${senderName}’s message in context and composing a concise response.`,
    content: [
      `Got it, ${senderName} — here’s my take on “${prompt.slice(0, 140)}”.`,
      '',
      '> [!tip] Go deeper',
      '> Try asking for a **code example**, a **plan checklist**, a **comparison table**, or use tools like `search`, `summarize`, `remember`, or `poll:`.',
    ].join('\n'),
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
