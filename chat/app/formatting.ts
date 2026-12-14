// Decode shared message content before applying the reader’s own card state.

import { readBlock } from './blocks';
import type { AgentStepInfo, PollChoiceInfo, RichBlock } from './model';

// The Mac model sometimes copied the poll confirmation onto the end of a
// spoken answer. Match only the joined suffix, leaving quoted examples alone.
const acknowledgement = 'Done: the message is acknowledged, and the context is preserved as requested.';

export function answerText(text: string, streaming = false): string {
  const at = text.lastIndexOf('D');
  if (at > 0 && /[.!?]/.test(text[at - 1]!) &&
      (streaming ? acknowledgement.startsWith(text.slice(at)) : text.slice(at) === acknowledgement)) {
    return text.slice(0, at);
  }
  return text;
}

const emptyFormatting = {
  blocks: [] as RichBlock[], thinking: '', thinkingMs: 0, model: '', steps: [] as AgentStepInfo[], followups: [] as string[],
  pollQuestion: '', pollClosed: false, pollTotalVotes: 0, pollChoices: [] as PollChoiceInfo[],
};

/** A message's `formatting` (JSON): its blocks, the agent's thinking and steps, follow-ups and poll, each defaulted */
export function parseFormatting(raw: unknown): typeof emptyFormatting {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    if (raw === '') return emptyFormatting;
    try { obj = JSON.parse(raw); } catch { return emptyFormatting; }
  }
  if (obj === null || typeof obj !== 'object') return emptyFormatting;
  const rec = obj as Record<string, unknown>;
  const asRecs = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object') : [];
  const parts = asRecs(rec.blocks).map((b, i): RichBlock => readBlock(b, i));
  if (parts.length === 1 && parts[0]?.kind === 'paragraph') {
    parts[0].text = answerText(parts[0].text);
  }
  const blocks = parts.filter((part): boolean => part.kind !== 'nextStep');
  return {
    blocks,
    steps: asRecs(rec.steps).map((s, i): AgentStepInfo => ({
      id: typeof s.id === 'string' && s.id ? s.id : `s-${i}`,
      label: String(s.label ?? ''), status: String(s.status ?? 'succeeded'),
    })),
    thinking: typeof rec.thinking === 'string' ? rec.thinking : '',
    thinkingMs: typeof rec.thinkingMs === 'number' ? rec.thinkingMs : 0,
    model: typeof rec.model === 'string' ? rec.model : '',
    followups: nextStep(parts, blocks),
    pollQuestion: typeof rec.pollQuestion === 'string' ? rec.pollQuestion : '',
    pollClosed: Boolean(rec.pollClosed),
    pollTotalVotes: typeof rec.pollTotalVotes === 'number' ? rec.pollTotalVotes : 0,
    pollChoices: asRecs(rec.pollChoices).map((c, i): PollChoiceInfo => ({
      position: Number(c.position ?? i), text: String(c.text ?? ''), votes: Number(c.votes ?? 0), voted: Boolean(c.voted),
    })),
  };
}

// Only an explicit step belongs below an answer. Older messages included
// generic prompts in `followups` even when the model offered none.
function nextStep(parts: RichBlock[], blocks: RichBlock[]): string[] {
  const last = parts.at(-1);
  if (last?.kind !== 'nextStep' || blocks.length === 0 || blocks.some((block): boolean => block.kind === 'card' || block.kind === 'checklist')) {
    return [];
  }
  const prompt = last.text.trim();
  if (!prompt || prompt.length > 90 || /[{}<>`\p{Cc}\p{Bidi_Control}]/u.test(prompt) ||
      /^(?:tell me more|continue|go on|learn more|what[’']?s next|make this interactive)[.!?]*$/i.test(prompt)) {
    return [];
  }
  return [prompt];
}
