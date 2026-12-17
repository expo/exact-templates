// What the agent is doing, in at most five words, for the line that shimmers while it works

/**
 * The heading of the newest paragraph of a reasoning summary, which OpenAI's reasoning models start with a bold
 * title ("**Designing the board layout**"), cut to five words; empty until a heading has closed
 */
export function statusOf(summary) {
  const headings = [...summary.matchAll(/\*\*([^*\n]{2,80})\*\*/g)];
  const heading = headings.at(-1)?.[1]?.trim() ?? '';
  return short(heading);
}

/** `text` in at most five words and 40 characters, without a closing period */
export function short(text) {
  const words = text.replace(/[.:;!]+$/, '').split(/\s+/).filter(Boolean).slice(0, 5);
  let status = words.join(' ');
  while (status.length > 40 && words.length > 1) {
    words.pop();
    status = words.join(' ');
  }
  return status.slice(0, 40);
}
