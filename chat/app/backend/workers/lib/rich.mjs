// Parses agent Markdown + typed ```ui generative UI blocks into validated
// RichBlock[] stored in `messages.formatting` plus a clean plain-text fallback
// for `messages.body` (search, previews, Voice Read Aloud, and Copy).

const UI_KINDS = new Set([
  'kpi_grid', 'bar_chart', 'timeline', 'choice_cards', 'action_bar',
  'diff_card', 'kv_card', 'slider_card', 'form_card', 'schedule_card',
  'checklist', 'table', 'callout', 'code', 'citations', 'heading', 'paragraph', 'list', 'ordered',
]);

export function parseRichBlocks(markdown, citations = []) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  const push = (kind, fields) => blocks.push({
    id: `b-${blocks.length}`, kind, language: '', title: '', tone: '', text: '',
    minVal: 0, maxVal: 100, step: 1, numVal: 0, unit: '', items: [], rows: [], ...fields,
  });
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) { i += 1; continue; }

    // 1. Fenced code block OR typed ```ui generative UI block
    // A fence's info string may say more after its language (```js title=x)
    const fence = /^```([a-zA-Z0-9_+-]*)(?:\s.*)?$/.exec(trimmed);
    if (fence) {
      const lang = fence[1] || 'text';
      const bodyLines = [];
      for (i += 1; i < lines.length && !/^```\s*$/.test(lines[i].trim()); i += 1) bodyLines.push(lines[i]);
      if (i < lines.length) i += 1;
      if (lang === 'ui') {
        const parsed = safeJson(bodyLines.join('\n'));
        if (parsed && typeof parsed === 'object' && UI_KINDS.has(parsed.kind)) {
          const idx = blocks.length;
          push(parsed.kind, normalizeUiBlock(parsed, idx));
        }
      } else {
        push('code', { language: lang, text: bodyLines.join('\n') });
      }
      continue;
    }

    // 2a. Structured scheduled reminder card: > [!reminder|key=...|mins=...] body
    const reminder = /^>\s*\[!reminder\|key=([^|\]]+)\|mins=([^\]]+)\]\s*(.*)$/i.exec(trimmed);
    if (reminder) {
      const notes = [];
      for (i += 1; i < lines.length && lines[i].trim().startsWith('>'); i += 1) {
        notes.push(stripInline(lines[i].trim().replace(/^>\s?/, '')));
      }
      push('schedule_card', {
        title: reminder[1].trim(),
        tone: `${reminder[2].trim()}m`,
        text: stripInline(reminder[3].trim()),
        language: notes.join(' ').trim(),
      });
      continue;
    }

    // 2b. Callout block: > [!tip|info|warning|success] Title
    const callout = /^>\s*\[!(tip|info|warning|success)\]\s*(.*)$/i.exec(trimmed);
    if (callout) {
      const tone = callout[1].toLowerCase();
      const bodyLines = [];
      for (i += 1; i < lines.length && lines[i].trim().startsWith('>'); i += 1) {
        bodyLines.push(stripInline(lines[i].trim().replace(/^>\s?/, '')));
      }
      push('callout', { tone, title: callout[2].trim() || tone[0].toUpperCase() + tone.slice(1), text: bodyLines.join('\n').trim() });
      continue;
    }

    // 3. Markdown table
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|[\s:-]+\|/.test(lines[i + 1].trim())) {
      const title = parseCells(trimmed).join(' · ');
      const idx = blocks.length;
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trim().startsWith('|'); i += 1) {
        const cells = parseCells(lines[i]);
        if (cells.length >= 2) {
          rows.push({ id: `r-${idx}-${rows.length}`, key: stripInline(cells[0]), value: stripInline(cells.slice(1).join(' · ')), delta: '', percent: 0, tone: '' });
        }
      }
      push('table', { title, rows });
      continue;
    }

    // 4. Heading
    const heading = /^#{1,3}\s+(.+)$/.exec(trimmed);
    if (heading) { push('heading', { text: stripInline(heading[1].trim()) }); i += 1; continue; }

    // 5. Checklist
    if (/^[-*]\s+\[[ xX]\]\s+/.test(trimmed)) {
      const idx = blocks.length;
      const items = [];
      while (i < lines.length && /^[-*]\s+\[[ xX]\]\s+/.test(lines[i].trim())) {
        const m = /^[-*]\s+\[([ xX])\]\s+(.+)$/.exec(lines[i].trim());
        items.push({ id: `i-${idx}-${items.length}`, text: stripInline(m[2].trim()), checked: m[1].toLowerCase() === 'x', sub: '', badge: '', actionPrompt: '' });
        i += 1;
      }
      push('checklist', { items });
      continue;
    }

    // 6. Bulleted or numbered list, which ends where the next line is a list of another kind or a checklist
    if (/^(?:[-*•]|\d+[.)])\s+/.test(trimmed)) {
      const ordered = /^\d+[.)]\s+/.test(trimmed);
      const idx = blocks.length;
      const items = [];
      const sameList = (line) => /^(?:[-*•]|\d+[.)])\s+/.test(line) && /^\d+[.)]\s+/.test(line) === ordered && !/^[-*]\s+\[[ xX]\]\s+/.test(line);
      while (i < lines.length && sameList(lines[i].trim())) {
        items.push({ id: `i-${idx}-${items.length}`, text: stripInline(lines[i].trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '')), checked: false, sub: '', badge: '', actionPrompt: '' });
        i += 1;
      }
      push(ordered ? 'ordered' : 'list', { items });
      continue;
    }

    // 7. Paragraph: it takes its first line whatever it is, so that a line no block above took (`> [!note]`, a reply
    // cut in the middle of `> [!tip]`) cannot stop the parse, and runs until a line that starts another block
    const para = [stripInline(trimmed)];
    for (i += 1; i < lines.length; i += 1) {
      const cur = lines[i].trim();
      if (!cur || cur.startsWith('```') || cur.startsWith('> [!') || /^#{1,3}\s+/.test(cur) || /^(?:[-*•]|\d+[.)])\s+/.test(cur)
        || (cur.startsWith('|') && i + 1 < lines.length && /^\|[\s:-]+\|/.test(lines[i + 1].trim()))) break;
      para.push(stripInline(cur));
    }
    push('paragraph', { text: para.join(' ') });
  }

  if (citations.length > 0) {
    const idx = blocks.length;
    const top = citations.slice(0, 5);
    push('citations', {
      title: 'Sources',
      items: top.map((c, j) => ({ id: `i-${idx}-${j}`, text: `${c.senderName}: “${String(c.body ?? '').slice(0, 120)}”`, checked: false, sub: '', badge: '', actionPrompt: '' })),
      rows: top.map((c, j) => ({ id: `r-${idx}-${j}`, key: c.senderName, value: String(c.body ?? '').slice(0, 140), delta: '', percent: 0, tone: '' })),
    });
  }

  return blocks.slice(0, 24);
}

function normalizeUiBlock(raw, idx) {
  const items = Array.isArray(raw.items)
    ? raw.items.slice(0, 10).map((it, j) => ({
        id: typeof it?.id === 'string' && it.id ? it.id.slice(0, 32) : `i-${idx}-${j}`,
        text: String(it?.text ?? '').slice(0, 220),
        checked: Boolean(it?.checked),
        sub: String(it?.sub ?? '').slice(0, 180),
        badge: String(it?.badge ?? '').slice(0, 40),
        actionPrompt: String(it?.actionPrompt ?? '').slice(0, 220),
      }))
    : [];
  const rows = Array.isArray(raw.rows)
    ? raw.rows.slice(0, 10).map((r, j) => ({
        id: typeof r?.id === 'string' && r.id ? r.id.slice(0, 32) : `r-${idx}-${j}`,
        key: String(r?.key ?? '').slice(0, 120),
        value: String(r?.value ?? '').slice(0, 180),
        delta: String(r?.delta ?? '').slice(0, 40),
        percent: Math.max(0, Math.min(100, Number(r?.percent ?? 0) || 0)),
        tone: String(r?.tone ?? '').slice(0, 24),
      }))
    : [];
  return {
    language: String(raw.language ?? '').slice(0, 120),
    title: String(raw.title ?? '').slice(0, 140),
    tone: String(raw.tone ?? '').slice(0, 40),
    text: String(raw.text ?? '').slice(0, 600),
    minVal: Number.isFinite(Number(raw.minVal)) ? Number(raw.minVal) : 0,
    maxVal: Number.isFinite(Number(raw.maxVal)) ? Number(raw.maxVal) : 100,
    step: Number.isFinite(Number(raw.step)) && Number(raw.step) > 0 ? Number(raw.step) : 1,
    numVal: Number.isFinite(Number(raw.numVal)) ? Number(raw.numVal) : 0,
    unit: String(raw.unit ?? '').slice(0, 24),
    items,
    rows,
  };
}

export function toPlainText(markdown) {
  const blocks = parseRichBlocks(markdown);
  if (blocks.length === 0) return String(markdown ?? '').trim();
  return blocks.map((b) => {
    if (b.kind === 'heading' || b.kind === 'paragraph' || b.kind === 'code') return b.text;
    if (b.kind === 'schedule_card') return `Reminder scheduled (${b.tone}): ${b.text}`;
    if (b.kind === 'callout') return b.title ? `${b.title}: ${b.text}` : b.text;
    if (b.kind === 'checklist' || b.kind === 'form_card') return b.items.map((it) => `${it.checked ? '[x]' : '[ ]'} ${it.text}`).join('\n');
    if (b.kind === 'list' || b.kind === 'ordered') return b.items.map((it, j) => (b.kind === 'ordered' ? `${j + 1}. ${it.text}` : `• ${it.text}`)).join('\n');
    if (b.kind === 'table' || b.kind === 'kpi_grid' || b.kind === 'bar_chart' || b.kind === 'kv_card') {
      const head = b.title ? `${b.title}\n` : '';
      return head + b.rows.map((r) => `${r.key}: ${r.value}${r.delta ? ` (${r.delta})` : ''}`).join('\n');
    }
    if (b.kind === 'timeline' || b.kind === 'choice_cards' || b.kind === 'diff_card' || b.kind === 'action_bar') {
      const head = b.title ? `${b.title}\n` : '';
      return head + b.items.map((it) => `${it.badge ? `[${it.badge}] ` : ''}${it.text}${it.sub ? ` — ${it.sub}` : ''}`).join('\n');
    }
    if (b.kind === 'slider_card') return `${b.title}: ${b.numVal}${b.unit ? ` ${b.unit}` : ''}${b.text ? ` — ${b.text}` : ''}`;
    return '';
  }).filter(Boolean).join('\n\n').slice(0, 4000);
}

// What to ask next, as a person would type it, about what the answer just did; each one is something Nova acts on
export function suggestFollowups(blocks = [], toolResults = []) {
  const tools = new Set(toolResults.map((t) => t.name));
  if (tools.has('create_poll')) return ['Remind us in 15 minutes to vote'];
  if (tools.has('schedule_message')) return ['Draft a weekend plan checklist'];
  if (tools.has('search_messages')) return ['Summarize this conversation', 'Remember the key point'];
  if (tools.has('summarize_thread')) return ['Draft an action checklist', 'What do you remember?'];
  if (tools.has('remember')) return ['What do you remember?', 'Share a code example'];
  if (blocks.some((b) => b.kind === 'diff_card')) return ['Share a TypeScript code example', 'Draft a rollout checklist'];
  if (blocks.some((b) => b.kind === 'slider_card')) return ['Show monthly spending breakdown', 'Draft a weekend plan checklist'];
  if (blocks.some((b) => b.kind === 'choice_cards')) return ['Make a poll: Which option wins? Option A, Option B or Option C', 'Remind us in 15 minutes to confirm'];
  if (blocks.some((b) => b.kind === 'code')) return ['Compare sync options in a table', 'Draft a rollout checklist'];
  if (blocks.some((b) => b.kind === 'checklist')) return ['Make a poll: Which time works? 9am, 10am or noon', 'Remind us in 15 minutes to head out'];
  if (blocks.some((b) => b.kind === 'table' || b.kind === 'kpi_grid' || b.kind === 'bar_chart')) return ['Share a TypeScript code example', 'Draft an action checklist'];
  return ['Share a TypeScript code example', 'Draft a weekend plan checklist', 'Compare sync options in a table'];
}

export function buildFormattingPayload({ blocks, thinking = '', thinkingMs = 0, model = '', steps = [], followups = [] }) {
  const cleanFollowups = followups.map((f) => String(f ?? '').trim().slice(0, 120)).filter(Boolean).slice(0, 3);
  const base = { version: 1, model, thinking: thinking.slice(0, 2000), thinkingMs: Math.max(0, Math.round(thinkingMs)), steps: steps.slice(0, 12), followups: cleanFollowups, blocks };
  if (JSON.stringify(base).length <= 7800) return base;
  const trimmed = { ...base, thinking: base.thinking.slice(0, 600), steps: steps.slice(0, 6), followups: cleanFollowups.slice(0, 2), blocks: blocks.slice(0, 12) };
  return JSON.stringify(trimmed).length <= 7800 ? trimmed : { version: 1, model, thinking: '', thinkingMs: base.thinkingMs, steps: [], followups: [], blocks: blocks.slice(0, 6) };
}

const parseCells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
const stripInline = (text) => String(text).replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1').replace(/`([^`]+)`/g, '$1');
const safeJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
