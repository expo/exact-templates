import { card } from './mock-openai/catalog.mjs';

// Keep a request to discuss or implement a chat in the regular text path.
export function wantsChatPreview(prompt) {
  if (/^\[voice\]|^(?:how|what|why|explain|describe|tell me about|recommend)\b|\b(?:code|swiftui|typescript|javascript|html|tutorial|instructions|checklist|architecture|requirements|markdown|plain text|no (?:ui|cards?))\b/i.test(prompt)) {
    return false;
  }
  const chat = /\b(?:chat|messaging|messenger|texting|instant message)[ -]?(?:app(?:lication)?|client|room|interface|ui|screen|prototype)\b|\b(?:app|interface|ui) (?:for|to) (?:messaging|chat(?:ting)?)\b/i;
  const subject = chat.exec(prompt);
  if (!subject || /\b(?:plan|steps|ideas|guide)\b/i.test(prompt.slice(0, subject.index))) {
    return false;
  }
  return /\b(?:make|build|create|generate|design|show|give|render|prototype|want|need|would like)\b/i.test(prompt) || /^(?:a )?(?:chat|messaging)[ -]?app[.!? ]*$/i.test(prompt);
}

// Keep the opening exchange readable on clients without a chat preview. Each
// person can try both roles without sending anything to another conversation.
export function chatPreview(prompt, design = {}) {
  const clean = (value, limit) => typeof value === 'string'
    ? Array.from(value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim()).slice(0, limit).join('')
    : '';
  const first = clean(design.first, 16) || 'Mina';
  const peer = clean(design.second, 16) || 'Theo';
  const second = first.toLowerCase() === peer.toLowerCase() ? (first === 'Leo' ? 'Zoe' : 'Leo') : peer;
  const palette = /\b(blue|green|orange|purple)\b/i.exec(prompt)?.[1]?.toLowerCase() ?? design.color;
  const tone = palette === 'green' ? 'success' : palette === 'orange' ? 'warning' : palette === 'purple' ? 'neutral' : 'info';
  const line = (name, value, text) => [{ kind: 'text', name, value, text }];
  return card(clean(design.title, 30) || 'Night Market', tone, [
    line('novaChat', first, clean(design.opening, 100) || 'Meet by the lanterns at seven?'),
    line('novaReply', second, clean(design.reply, 100) || 'Yes! I’ll save us a spot.'),
  ]);
}
