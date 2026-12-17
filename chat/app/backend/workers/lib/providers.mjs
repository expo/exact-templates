// The agent's model client: OpenAI's Responses API (`/v1/responses`), or `/v1/chat/completions` from any server that
// speaks it (Mock GPT in development, `mock-openai/server.mjs`), streamed. It streams the model's reasoning, text and
// tool calls, retries a server that fails for a moment, and gives up on one that stops sending.

import { designPrompt } from '../../studio/design.mjs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { leafKinds } from '../../../blocks.ts';
import { keychainPassword } from './keychain.mjs';
import { TOOL_DEFS } from './tools.mjs';

// Mock GPT on its default port (`bun run mock-openai`), and its model
const MOCK_GPT = 'http://127.0.0.1:4410/v1';
const MOCK_MODEL = 'mock-gpt-5-thinking';
const OPENAI = 'https://api.openai.com/v1';
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/**
 * The model to call: `data/agent-provider.json` in `projectDir` (`apiKey`, `keychain`, `baseUrl`, `api`, `model`,
 * `models`, `retryDelayMs`, `idleTimeoutMs`), under the environment's `AGENT_API_KEY`, `AGENT_KEYCHAIN`, `AGENT_BASE_URL`,
 * `AGENT_API` and `AGENT_MODEL`, and `AGENT_BUILDER` (`1` turns the app builder on) and `AGENT_BUILDER_EXACT`. `keychain` names the login keychain item that holds the key by its service, which
 * each turn reads when there is no `apiKey`. With no key and no base URL it is Mock GPT on its default port; with a key
 * alone, OpenAI. `api` is `responses` for OpenAI and `chat` (chat completions) for other servers. `models` maps the
 * model a conversation asks for (`resolveModel`) to one of this server's, `{ model, effort }`. `builder` sets the app
 * builder's `model`, `effort` and `exact`, the Exact checkout whose compiler builds its plans, and `enabled`, which
 * offers it to the agent (`appsEnabled`).
 */
export async function loadProviderConfig(projectDir) {
  let file = {};
  try {
    file = JSON.parse(await readFile(join(projectDir, 'data', 'agent-provider.json'), 'utf8')) ?? {};
  } catch {
    // The file is optional
  }
  const apiKey = process.env.AGENT_API_KEY ?? file.apiKey ?? '';
  const keychain = process.env.AGENT_KEYCHAIN ?? file.keychain ?? '';
  const baseUrl = process.env.AGENT_BASE_URL ?? file.baseUrl ?? (apiKey || keychain ? OPENAI : MOCK_GPT);
  return {
    apiKey,
    keychain,
    baseUrl,
    api: process.env.AGENT_API ?? file.api ?? (baseUrl.replace(/\/$/, '') === OPENAI ? 'responses' : 'chat'),
    model: process.env.AGENT_MODEL ?? file.model ?? (apiKey || keychain ? 'gpt-4.1-mini' : MOCK_MODEL),
    models: file.models,
    // The app builder's model, effort and Exact checkout (`studio/builder.mjs`), where they differ from the defaults
    builder: {
      ...file.builder,
      ...(process.env.AGENT_BUILDER ? { enabled: process.env.AGENT_BUILDER === '1' } : {}),
      ...(process.env.AGENT_BUILDER_EXACT ? { exact: process.env.AGENT_BUILDER_EXACT } : {}),
    },
    // The wait before the first retry, which doubles for each one after
    retryDelayMs: file.retryDelayMs ?? 150,
    // How long a stream may send nothing before the turn fails
    idleTimeoutMs: file.idleTimeoutMs ?? 45_000,
  };
}

/**
 * The model to call for a conversation, and its reasoning effort: the one its instructions ask for with
 * `[model:<name>]` (the app's mode menu asks for Mock GPT's `mock-gpt-5-thinking` or `mock-gpt-5-mini`), as the
 * configuration's `models` maps it where it has them, an unlisted one being the configured model; else the configured one
 */
export function resolveModel(config, ctx) {
  const asked = /\[model:([a-zA-Z0-9._:-]{2,64})\]/.exec(String(ctx?.config?.instructions ?? ''))?.[1];
  if (!config.models) {
    return { model: asked ?? config.model };
  }
  const chosen = asked === undefined ? undefined : config.models[asked];
  return { model: chosen?.model ?? config.model, effort: chosen?.effort };
}

/** Whether the agent offers `make_app`: on the Responses API, which the builder calls, once `builder.enabled` is set */
export function appsEnabled(config) {
  return config.api === 'responses' && config.builder?.enabled === true;
}

/** The model to call for a conversation (`resolveModel`) */
export function resolveEffectiveModel(config, ctx) {
  return resolveModel(config, ctx).model;
}

// How an answer is laid out, which the app draws (`blocks.ts`): Markdown for what is read, and cards the model composes
// from parts for what a person sets or presses. The parts are the app's own list, so the two cannot disagree.
// An app Nova builds with Exact (`make_app`), on the Responses API, which the builder calls; elsewhere, a design the
// card's interpreter runs (`designPrompt`)
const APPS_PROMPT = 'For a game, a tool, or anything a person would play with beyond a card, call make_app; it builds the app with Exact and attaches it under your answer. Never write the app’s code in your answer.';

const answerFormat = apps => [
  'Answer in Markdown: headings, short paragraphs, lists, `- [ ]` checklists a person can tick, tables, fenced code, and callouts (`> [!tip]`, `[!info]`, `[!warning]` or `[!success]` with a title, then `>` lines).',
  'When the person would act on your answer (choose, set a number, tick things, press), add a card: a ```ui fence holding JSON {"title": "…", "tone": "neutral|info|success|warning", "lines": [[part, part], [part]]}. A line lays its parts side by side, sharing its width; give each input its own line. Mix parts as the task needs, and keep a card to what the person will use. Each part is {"kind": …} with its words in "text" and:',
  ...Object.entries(leafKinds).map(([kind, reads]) => `- ${kind}: ${reads}`),
  apps ? APPS_PROMPT : designPrompt,
  'Normally finish with the answer alone. Only if one specific next question would materially advance the person’s stated goal, append a separate final ```ui fence containing {"lines":[[{"kind":"button","name":"novaNextStep","text":"…"}]]}. Use their voice and language, at most 90 characters. Omit it for completed tasks, direct facts, cards and generic invitations. Never suggest a question the answer already covers.',
  'A button’s `{name}` is what the person set: a choice’s text, a number with its unit, a check’s text when ticked, and `{checked}` every ticked check. A button stays off until each value it names is set. What it sends shows as the person’s own message, so word it as they would.',
].join('\n');

/** The system prompt: the agent's own, how to lay out an answer, the conversation's instructions, its people, title and memory */
export function buildSystemPrompt(ctx, { apps = false } = {}) {
  const parts = [ctx.agent?.systemPrompt ?? 'You are Nova, a concise, helpful AI assistant inside Chat.', answerFormat(apps)];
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
  const history = [...messages];
  if (toolResults.length > 0) {
    history.push({
      role: 'user',
      content: `Tool execution results:\n${JSON.stringify(toolResults.map(t => ({ tool: t.name, output: t.output, error: t.error, denied: t.denied, reason: t.reason })))}`,
    });
  }
  const api = config.api === 'responses' ? RESPONSES : CHAT_COMPLETIONS;
  const apiKey = config.apiKey || (config.keychain ? await keychainPassword(config.keychain) : '');
  const response = await fetchWithRetry(`${config.baseUrl.replace(/\/$/, '')}/${api.path}`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(api.request({ ...resolveModel(config, ctx), systemPrompt, history, apps: appsEnabled(config) })),
  }, { signal, delayMs: config.retryDelayMs });
  if (!response.ok) {
    throw new Error(`The model's server answered HTTP ${response.status}: ${await response.text()}`);
  }

  const turn = { text: '', reasoning: '', calls: new Map(), tokens: { promptTokens: null, completionTokens: null, reasoningTokens: null } };
  for await (const data of readSSE(response.body, { signal, idleTimeoutMs: config.idleTimeoutMs })) {
    if (data === '[DONE]') {
      break;
    }
    api.read(parsed(data), turn, {
      thinking(delta) {
        turn.reasoning += delta;
        onThinking?.(delta);
      },
      chunk(delta) {
        turn.text += delta;
        onChunk?.(delta);
      },
    });
  }
  const toolCalls = [...turn.calls.values()].map(call => ({ name: call.name, args: parsed(call.args) ?? {} }));
  return {
    reasoning: turn.reasoning || undefined,
    thought: turn.reasoning ? turn.reasoning.slice(0, 200) : undefined,
    text: turn.text || undefined,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    ...turn.tokens,
  };
}

// How a turn is asked for and read: the request's body from the model, system prompt and history, and what each
// event of its stream adds to the turn
const CHAT_COMPLETIONS = {
  path: 'chat/completions',
  request: ({ model, effort, systemPrompt, history }) => ({
    model,
    ...(effort ? { reasoning_effort: effort } : {}),
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'system', content: systemPrompt }, ...history],
    tools: TOOL_DEFS.filter(t => t.name !== 'make_app').map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
  }),
  read(json, turn, emit) {
    if (json?.usage) {
      turn.tokens.promptTokens = json.usage.prompt_tokens ?? turn.tokens.promptTokens;
      turn.tokens.completionTokens = json.usage.completion_tokens ?? turn.tokens.completionTokens;
      turn.tokens.reasoningTokens = json.usage.completion_tokens_details?.reasoning_tokens ?? turn.tokens.reasoningTokens;
    }
    const delta = json?.choices?.[0]?.delta;
    if (!delta) {
      return;
    }
    const think = delta.reasoning_content ?? delta.reasoning;
    if (think) {
      emit.thinking(think);
    }
    if (delta.content) {
      emit.chunk(delta.content);
    }
    for (const call of delta.tool_calls ?? []) {
      const slot = turn.calls.get(call.index) ?? { name: '', args: '' };
      slot.name += call.function?.name ?? '';
      slot.args += call.function?.arguments ?? '';
      turn.calls.set(call.index, slot);
    }
  },
};

// OpenAI's reasoning models take function tools with their reasoning only here. The server keeps nothing (`store`),
// and streams a summary of the reasoning, which reads as the agent's thinking
// (https://platform.openai.com/docs/api-reference/responses-streaming)
const RESPONSES = {
  path: 'responses',
  request: ({ model, effort, systemPrompt, history, apps }) => ({
    model,
    stream: true,
    store: false,
    instructions: systemPrompt,
    input: history,
    reasoning: { summary: 'auto', ...(effort ? { effort } : {}) },
    tools: TOOL_DEFS.filter(t => apps || t.name !== 'make_app').map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false })),
  }),
  read(json, turn, emit) {
    switch (json?.type) {
      case 'response.reasoning_summary_part.added':
        // Separate the summary's paragraphs, each of which starts with its own heading
        if (json.summary_index > 0) {
          emit.thinking('\n\n');
        }
        break;
      case 'response.reasoning_summary_text.delta':
        emit.thinking(json.delta);
        break;
      case 'response.output_text.delta':
        emit.chunk(json.delta);
        break;
      case 'response.output_item.done':
        if (json.item?.type === 'function_call') {
          turn.calls.set(json.output_index, { name: json.item.name, args: json.item.arguments });
        }
        break;
      case 'response.completed':
      case 'response.incomplete': {
        const usage = json.response?.usage;
        turn.tokens.promptTokens = usage?.input_tokens ?? null;
        turn.tokens.completionTokens = usage?.output_tokens ?? null;
        turn.tokens.reasoningTokens = usage?.output_tokens_details?.reasoning_tokens ?? null;
        break;
      }
      case 'response.failed':
        throw new Error(`The model failed: ${json.response?.error?.message ?? 'no reason given'}`);
      case 'error':
        throw new Error(`The model's stream failed: ${json.message ?? json.error?.message ?? 'no reason given'}`);
    }
  },
};

// Retries a status that says the server failed for a moment, and a request that did not reach it, twice, waiting
// `delayMs` and then twice that (or the server's `retry-after`, up to 2 s), with a little jitter
export async function fetchWithRetry(url, init, { signal, delayMs, retries = 2 }) {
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
export async function* readSSE(stream, { signal, idleTimeoutMs }) {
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

export function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
