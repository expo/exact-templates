// The agent's model client: OpenAI's `/v1/chat/completions`, streamed, from OpenAI or any server that speaks it
// (Mock GPT in development, `mock-openai/server.mjs`). It streams the model's reasoning, text and tool calls, retries a
// server that fails for a moment, and gives up on one that stops sending.

import { designPrompt } from '../../studio/design.mjs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { leafKinds } from '../../../blocks.ts';
import { TOOL_DEFS } from './tools.mjs';

// Mock GPT on its default port (`bun run mock-openai`), and its model
const MOCK_GPT = 'http://127.0.0.1:4410/v1';
const MOCK_MODEL = 'mock-gpt-5-thinking';
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/**
 * The model to call: `data/agent-provider.json` in `projectDir` (`apiKey`, `baseUrl`, `model`, `retryDelayMs`,
 * `idleTimeoutMs`), under the environment's `AGENT_API_KEY`, `AGENT_BASE_URL` and `AGENT_MODEL`. With no key and no
 * base URL it is Mock GPT on its default port; with a key alone, OpenAI.
 */
export async function loadProviderConfig(projectDir) {
  let file = {};
  try {
    file = JSON.parse(await readFile(join(projectDir, 'data', 'agent-provider.json'), 'utf8')) ?? {};
  } catch {
    // The file is optional
  }
  const apiKey = process.env.AGENT_API_KEY ?? file.apiKey ?? '';
  return {
    apiKey,
    baseUrl: process.env.AGENT_BASE_URL ?? file.baseUrl ?? (apiKey ? 'https://api.openai.com/v1' : MOCK_GPT),
    model: process.env.AGENT_MODEL ?? file.model ?? (apiKey ? 'gpt-4.1-mini' : MOCK_MODEL),
    // The wait before the first retry, which doubles for each one after
    retryDelayMs: file.retryDelayMs ?? 150,
    // How long a stream may send nothing before the turn fails
    idleTimeoutMs: file.idleTimeoutMs ?? 45_000,
  };
}

/** The model a conversation's instructions ask for with `[model:<name>]`, else the configured one */
export function resolveEffectiveModel(config, ctx) {
  const asked = /\[model:([a-zA-Z0-9._:-]{2,64})\]/.exec(String(ctx?.config?.instructions ?? ''));
  return asked ? asked[1] : config.model;
}

// How an answer is laid out, which the app draws (`blocks.ts`): Markdown for what is read, and cards the model composes
// from parts for what a person sets or presses. The parts are the app's own list, so the two cannot disagree.
const ANSWER_FORMAT = [
  'Answer in Markdown: headings, short paragraphs, lists, `- [ ]` checklists a person can tick, tables, fenced code, and callouts (`> [!tip]`, `[!info]`, `[!warning]` or `[!success]` with a title, then `>` lines).',
  'When the person would act on your answer (choose, set a number, tick things, press), add a card: a ```ui fence holding JSON {"title": "…", "tone": "neutral|info|success|warning", "lines": [[part, part], [part]]}. A line lays its parts side by side, sharing its width; give each input its own line. Mix parts as the task needs, and keep a card to what the person will use. Each part is {"kind": …} with its words in "text" and:',
  ...Object.entries(leafKinds).map(([kind, reads]) => `- ${kind}: ${reads}`),
  designPrompt,
  'Normally finish with the answer alone. Only if one specific next question would materially advance the person’s stated goal, append a separate final ```ui fence containing {"lines":[[{"kind":"button","name":"novaNextStep","text":"…"}]]}. Use their voice and language, at most 90 characters. Omit it for completed tasks, direct facts, cards and generic invitations. Never suggest a question the answer already covers.',
  'A button’s `{name}` is what the person set: a choice’s text, a number with its unit, a check’s text when ticked, and `{checked}` every ticked check. A button stays off until each value it names is set. What it sends shows as the person’s own message, so word it as they would.',
].join('\n');

/** The system prompt: the agent's own, how to lay out an answer, the conversation's instructions, its people, title and memory */
export function buildSystemPrompt(ctx) {
  const parts = [ctx.agent?.systemPrompt ?? 'You are Nova, a concise, helpful AI assistant inside Chat.', ANSWER_FORMAT];
  if (ctx.config?.instructions) {
    parts.push(`Conversation instructions: ${ctx.config.instructions}`);
  }
  const names = (ctx.members ?? []).map(m => `${m.person?.name ?? m.principal} (@${m.person?.handle ?? m.principal})`).join(', ');
  if (names) {
    parts.push(`Participants: ${names}.`);
  }
  if (ctx.chat?.title) {
    parts.push(`Conversation title: ${ctx.chat.title}.`);
  }
  if ((ctx.memory ?? []).length > 0) {
    parts.push(`Remembered facts:\n${ctx.memory.map(item => `- ${item.key}: ${item.value}`).join('\n')}`);
  }
  return parts.join('\n\n');
}

/**
 * One turn of the model: sends the conversation, and the results of the tools it last called, and streams its
 * reasoning to `onThinking` and its text to `onChunk`. Resolves with the whole turn: its reasoning, text, tool calls
 * and token counts.
 */
export async function generateTurn({ config, systemPrompt, messages, toolResults, ctx, signal, onThinking, onChunk }) {
  const chatMessages = [{ role: 'system', content: systemPrompt }, ...messages];
  if (toolResults.length > 0) {
    chatMessages.push({
      role: 'user',
      content: `Tool execution results:\n${JSON.stringify(toolResults.map(t => ({ tool: t.name, output: t.output, error: t.error, denied: t.denied, reason: t.reason })))}`,
    });
  }
  const response = await fetchWithRetry(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
    body: JSON.stringify({
      model: resolveEffectiveModel(config, ctx),
      stream: true,
      stream_options: { include_usage: true },
      messages: chatMessages,
      tools: TOOL_DEFS.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
    }),
  }, { signal, delayMs: config.retryDelayMs });
  if (!response.ok) {
    throw new Error(`The model's server answered HTTP ${response.status}: ${await response.text()}`);
  }

  let text = '';
  let reasoning = '';
  const calls = new Map();
  const tokens = { promptTokens: null, completionTokens: null, reasoningTokens: null };
  for await (const data of readSSE(response.body, { signal, idleTimeoutMs: config.idleTimeoutMs })) {
    if (data === '[DONE]') {
      break;
    }
    const json = parsed(data);
    if (json?.usage) {
      tokens.promptTokens = json.usage.prompt_tokens ?? tokens.promptTokens;
      tokens.completionTokens = json.usage.completion_tokens ?? tokens.completionTokens;
      tokens.reasoningTokens = json.usage.completion_tokens_details?.reasoning_tokens ?? tokens.reasoningTokens;
    }
    const delta = json?.choices?.[0]?.delta;
    if (!delta) {
      continue;
    }
    const think = delta.reasoning_content ?? delta.reasoning;
    if (think) {
      reasoning += think;
      onThinking?.(think);
    }
    if (delta.content) {
      text += delta.content;
      onChunk?.(delta.content);
    }
    for (const call of delta.tool_calls ?? []) {
      const slot = calls.get(call.index) ?? { name: '', args: '' };
      slot.name += call.function?.name ?? '';
      slot.args += call.function?.arguments ?? '';
      calls.set(call.index, slot);
    }
  }
  const toolCalls = [...calls.values()].map(call => ({ name: call.name, args: parsed(call.args) ?? {} }));
  return {
    reasoning: reasoning || undefined,
    thought: reasoning ? reasoning.slice(0, 200) : undefined,
    text: text || undefined,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    ...tokens,
  };
}

// Retries a status that says the server failed for a moment, and a request that did not reach it, twice, waiting
// `delayMs` and then twice that (or the server's `retry-after`, up to 2 s), with a little jitter
async function fetchWithRetry(url, init, { signal, delayMs, retries = 2 }) {
  for (let attempt = 0; ; attempt++) {
    let wait;
    try {
      const response = await fetch(url, init);
      if (response.ok || !RETRYABLE_STATUS.has(response.status) || attempt >= retries) {
        return response;
      }
      await response.body?.cancel();
      const retryAfter = Number(response.headers.get('retry-after'));
      wait = retryAfter > 0 ? Math.min(2000, retryAfter * 1000) : delayMs * 2 ** attempt;
    } catch (e) {
      if (signal?.aborted || attempt >= retries) {
        throw e;
      }
      wait = delayMs * 2 ** attempt;
    }
    await sleep(wait + Math.floor(Math.random() * delayMs * 0.4), signal);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

// The `data:` payloads of a server-sent event stream, failing when the stream sends nothing for `idleTimeoutMs`
async function* readSSE(stream, { signal, idleTimeoutMs }) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal?.aborted) {
      let timer;
      const stalled = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`The model's stream sent nothing for ${idleTimeoutMs / 1000} s`)), idleTimeoutMs);
      });
      const { done, value } = await Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer));
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      yield* payloadsOf(lines);
    }
    yield* payloadsOf([buffer + decoder.decode()]);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function* payloadsOf(lines) {
  for (const line of lines) {
    const payload = line.startsWith('data:') ? line.slice(5).trim() : '';
    if (payload) {
      yield payload;
    }
  }
}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
