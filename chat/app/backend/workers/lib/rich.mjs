// An answer's blocks, as the agent saves them with its message: Markdown and the cards it composes, read by the app's
// own `blocks.ts`, so an answer reads alike on the server and on the device; and what to suggest next.

import { blocksText, keptBlocks, parseBlocks } from '../../../blocks.ts';

/** The answer's blocks, with the messages it cites as its sources */
export function parseRichBlocks(markdown, citations = []) {
  return parseBlocks(markdown, citations);
}

/** The answer as plain text, for the message's body: search, previews, Copy and reading aloud */
export function toPlainText(markdown) {
  const blocks = parseBlocks(markdown);
  return blocks.length === 0 ? String(markdown ?? '').trim() : blocksText(blocks);
}

// What to ask next, as a person would type it, about what the answer just did; each one is something Nova acts on
export function suggestFollowups(blocks = [], toolResults = []) {
  const tools = new Set(toolResults.map((t) => t.name));
  if (tools.has('create_poll')) return ['Remind us in 15 minutes to vote'];
  if (tools.has('schedule_message')) return ['Draft a weekend plan checklist'];
  if (tools.has('search_messages')) return ['Summarize this conversation', 'Remember the key point'];
  if (tools.has('summarize_thread')) return ['Draft an action checklist', 'What do you remember?'];
  if (tools.has('remember')) return ['What do you remember?', 'Share a code example'];
  const parts = new Set(blocks.flatMap((b) => (b.lines ?? []).flatMap((line) => line.leaves.map((part) => part.kind))));
  if (parts.has('choice')) return ['Make a poll: Which option wins? Option A, Option B or Option C', 'Remind us in 15 minutes to confirm'];
  if (parts.has('number')) return ['Show monthly spending breakdown', 'Draft a weekend plan checklist'];
  if (parts.has('metric') || parts.has('meter')) return ['Share a TypeScript code example', 'Draft an action checklist'];
  if (blocks.some((b) => b.kind === 'code') || parts.has('code')) return ['Compare sync options in a table', 'Draft a rollout checklist'];
  if (blocks.some((b) => b.kind === 'checklist') || parts.has('check')) return ['Make a poll: Which time works? 9am, 10am or noon', 'Remind us in 15 minutes to head out'];
  if (blocks.some((b) => b.kind === 'table')) return ['Share a TypeScript code example', 'Draft an action checklist'];
  return ['Share a TypeScript code example', 'Draft a weekend plan checklist', 'Compare sync options in a table'];
}

export function buildFormattingPayload({ blocks, thinking = '', thinkingMs = 0, model = '', steps = [], followups = [] }) {
  const cleanFollowups = followups.map((f) => String(f ?? '').trim().slice(0, 120)).filter(Boolean).slice(0, 3);
  const base = { version: 1, model, thinking: thinking.slice(0, 2000), thinkingMs: Math.max(0, Math.round(thinkingMs)), steps: steps.slice(0, 12), followups: cleanFollowups, blocks: keptBlocks(blocks) };
  const fits = payload => new TextEncoder().encode(JSON.stringify(payload)).length <= 7800;
  if (fits(base)) {
    return base;
  }
  const trimmed = { ...base, thinking: base.thinking.slice(0, 600), steps: steps.slice(0, 6), followups: cleanFollowups.slice(0, 2), blocks: base.blocks.slice(0, 12) };
  if (fits(trimmed)) {
    return trimmed;
  }
  const compact = { version: 1, model, thinking: '', thinkingMs: base.thinkingMs, steps: [], followups: [], blocks: base.blocks.slice(0, 6) };
  while (compact.blocks.length && !fits(compact)) {
    compact.blocks.pop();
  }
  return compact;
}
