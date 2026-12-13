import { blocksText, keptBlocks, parseBlocks } from '../../../blocks.ts';

export { parseBlocks as parseRichBlocks };

/** The answer as plain text, for the message's body: search, previews, Copy and reading aloud */
export function toPlainText(markdown) {
  const blocks = parseBlocks(markdown);
  return blocks.length === 0 ? String(markdown ?? '').trim() : blocksText(blocks);
}

export function buildFormattingPayload({ blocks, thinking = '', thinkingMs = 0, model = '', steps = [] }) {
  const base = { version: 1, model, thinking: thinking.slice(0, 2000), thinkingMs: Math.max(0, Math.round(thinkingMs)), steps: steps.slice(0, 12), blocks: keptBlocks(blocks) };
  const fits = payload => new TextEncoder().encode(JSON.stringify(payload)).length <= 7800;
  if (fits(base)) {
    return base;
  }
  const trimmed = { ...base, thinking: base.thinking.slice(0, 600), steps: steps.slice(0, 6), blocks: base.blocks.slice(0, 12) };
  if (fits(trimmed)) {
    return trimmed;
  }
  const compact = { version: 1, model, thinking: '', thinkingMs: base.thinkingMs, steps: [], blocks: base.blocks.slice(0, 6) };
  while (compact.blocks.length && !fits(compact)) {
    compact.blocks.pop();
  }
  return compact;
}
