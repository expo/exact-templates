// What the app reads from a message's `formatting`, the JSON its sender's app or the agent wrote with it, and the card
// choices a person keeps for its blocks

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
  return {
    blocks: asRecs(rec.blocks).map((b, i): RichBlock => ({
      id: typeof b.id === 'string' && b.id ? b.id : `b-${i}`,
      kind: String(b.kind ?? 'paragraph'), language: String(b.language ?? ''), title: String(b.title ?? ''),
      tone: String(b.tone ?? ''), text: String(b.text ?? ''),
      minVal: typeof b.minVal === 'number' ? b.minVal : 0,
      maxVal: typeof b.maxVal === 'number' ? b.maxVal : 100,
      step: typeof b.step === 'number' && b.step > 0 ? b.step : 1,
      numVal: typeof b.numVal === 'number' ? b.numVal : 0,
      unit: String(b.unit ?? ''),
      items: asRecs(b.items).map((it, j) => ({
        id: typeof it.id === 'string' ? it.id : `i-${i}-${j}`,
        text: String(it.text ?? ''),
        checked: Boolean(it.checked),
        sub: String(it.sub ?? ''),
        badge: String(it.badge ?? ''),
        actionPrompt: String(it.actionPrompt ?? ''),
      })),
      rows: asRecs(b.rows).map((r, j) => ({
        id: typeof r.id === 'string' ? r.id : `r-${i}-${j}`,
        key: String(r.key ?? ''),
        value: String(r.value ?? ''),
        delta: String(r.delta ?? ''),
        percent: typeof r.percent === 'number' ? r.percent : 0,
        tone: String(r.tone ?? ''),
      })),
    })),
    steps: asRecs(rec.steps).map((s, i): AgentStepInfo => ({
      id: typeof s.id === 'string' && s.id ? s.id : `s-${i}`,
      position: Number(s.position ?? i), kind: String(s.kind ?? 'tool_call'), tool: String(s.tool ?? ''),
      label: String(s.label ?? ''), status: String(s.status ?? 'succeeded'), at: Number(s.at ?? 0), finishedAt: Number(s.finishedAt ?? 0),
    })),
    thinking: typeof rec.thinking === 'string' ? rec.thinking : '',
    thinkingMs: typeof rec.thinkingMs === 'number' ? rec.thinkingMs : 0,
    model: typeof rec.model === 'string' ? rec.model : '',
    followups: Array.isArray(rec.followups) ? rec.followups.map((f): string => String(f ?? '').trim()).filter(Boolean).slice(0, 3) : [],
    liked: Boolean(rec.liked),
    pollQuestion: typeof rec.pollQuestion === 'string' ? rec.pollQuestion : '',
    pollClosed: Boolean(rec.pollClosed),
    pollTotalVotes: typeof rec.pollTotalVotes === 'number' ? rec.pollTotalVotes : 0,
    pollChoices: asRecs(rec.pollChoices).map((c, i): PollChoiceInfo => ({
      position: Number(c.position ?? i), text: String(c.text ?? ''), votes: Number(c.votes ?? 0), voted: Boolean(c.voted),
    })),
  };
}

/**
 * The blocks with what the person chose in their cards (`cardStates`): checklist and form items checked, a choice picked,
 * a slider's value; each card's key is `<kind>:<message>:<block or item>`
 */
export function applyWidgetState(blocks: RichBlock[], msgId: string, widgets: Map<string, string>): RichBlock[] {
  return blocks.map((b): RichBlock => {
    if (b.kind === 'checklist' || b.kind === 'form_card') {
      const prefix = b.kind === 'checklist' ? 'chk' : 'frm';
      const items = b.items.map((it) => {
        const saved = widgets.get(`${prefix}:${msgId}:${it.id}`);
        return saved === undefined ? it : { ...it, checked: saved === '1' };
      });
      return { ...b, items };
    }
    if (b.kind === 'choice_cards') {
      const picked = widgets.get(`pick:${msgId}:${b.id}`);
      if (picked === undefined) return b;
      return { ...b, items: b.items.map((it) => ({ ...it, checked: it.id === picked })) };
    }
    if (b.kind === 'slider_card') {
      const raw = widgets.get(`num:${msgId}:${b.id}`);
      if (raw === undefined) return b;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) return b;
      const clamped = Math.max(b.minVal, Math.min(b.maxVal, parsed));
      return { ...b, numVal: clamped };
    }
    return b;
  });
}
