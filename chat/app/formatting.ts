// What the app reads from a message's `formatting`, the JSON its sender's app or the agent wrote with it; what a person
// sets in its cards applies through `applyCardState` (`blocks.ts`)

import { readBlock } from './blocks';
import type { AgentStepInfo, PollChoiceInfo, RichBlock } from './model';

const emptyFormatting = {
  blocks: [] as RichBlock[], thinking: '', thinkingMs: 0, model: '', steps: [] as AgentStepInfo[], followups: [] as string[], liked: false,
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
  const blocks = parts.filter((part): boolean => part.kind !== 'nextStep');
  return {
    blocks,
    steps: asRecs(rec.steps).map((s, i): AgentStepInfo => ({
      id: typeof s.id === 'string' && s.id ? s.id : `s-${i}`,
      position: Number(s.position ?? i), kind: String(s.kind ?? 'tool_call'), tool: String(s.tool ?? ''),
      label: String(s.label ?? ''), status: String(s.status ?? 'succeeded'), at: Number(s.at ?? 0), finishedAt: Number(s.finishedAt ?? 0),
    })),
    thinking: typeof rec.thinking === 'string' ? rec.thinking : '',
    thinkingMs: typeof rec.thinkingMs === 'number' ? rec.thinkingMs : 0,
    model: typeof rec.model === 'string' ? rec.model : '',
    followups: nextStep(parts, blocks),
    liked: Boolean(rec.liked),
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
