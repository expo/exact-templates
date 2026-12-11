// Mock GPT: a server that simulates OpenAI's `/v1/chat/completions` (streamed and not, with reasoning, tool calls and
// token usage) for development and tests, answering from its planner (`planner.mjs`). The agent talks to it as it
// would to OpenAI.
//
//   bun mock-openai/server.mjs        (http://127.0.0.1:4410; MOCK_GPT_PORT, MOCK_GPT_HOST, MOCK_GPT_DELAY_MS)
//
// `/debug/*` lets a test see the requests and make the next ones fail, stall or end without a final newline.

import { createServer } from 'node:http';
import process from 'node:process';
import { DEFAULT_MODEL, planCompletion, sliceChunks } from './planner.mjs';

export { DEFAULT_MODEL };

export function startMockOpenAI({
  port = Number(process.env.MOCK_GPT_PORT ?? 4410),
  host = process.env.MOCK_GPT_HOST ?? '127.0.0.1',
  delayMs = Number(process.env.MOCK_GPT_DELAY_MS ?? 20),
} = {}) {
  const state = { delayMs, requests: [], failNext: { remaining: 0, status: 503 }, stallAfterChunks: null, noFinalNewline: false, garbleFirst: false };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}`);
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, authorization, x-mock-delay-ms');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, provider: 'mock-gpt', models: [DEFAULT_MODEL, 'mock-gpt-5-mini'], delayMs: state.delayMs });
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const created = Math.floor(Date.now() / 1000);
      return sendJson(res, 200, {
        object: 'list',
        data: [DEFAULT_MODEL, 'mock-gpt-5-mini'].map((id) => ({ id, object: 'model', created, owned_by: 'mock-gpt' })),
      });
    }
    if (req.method === 'GET' && url.pathname === '/debug/requests') {
      return sendJson(res, 200, { requests: state.requests });
    }
    if (req.method === 'POST' && url.pathname === '/debug/reset') {
      state.requests.length = 0;
      state.failNext = { remaining: 0, status: 503 };
      state.stallAfterChunks = null;
      state.noFinalNewline = false;
      state.garbleFirst = false;
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/debug/config') {
      const body = await readJson(req);
      if (typeof body?.delayMs === 'number' && body.delayMs >= 0) state.delayMs = body.delayMs;
      // A stream that stops sending after this many chunks, without ending, as a stuck upstream does
      if (body?.stallAfterChunks === null || Number.isInteger(body?.stallAfterChunks)) state.stallAfterChunks = body.stallAfterChunks;
      // A stream whose last line is a chunk without its blank line and without `[DONE]`
      if (typeof body?.noFinalNewline === 'boolean') state.noFinalNewline = body.noFinalNewline;
      // A stream that opens with a data line that is not JSON
      if (typeof body?.garbleFirst === 'boolean') state.garbleFirst = body.garbleFirst;
      return sendJson(res, 200, { ok: true, delayMs: state.delayMs, stallAfterChunks: state.stallAfterChunks, noFinalNewline: state.noFinalNewline, garbleFirst: state.garbleFirst });
    }
    if (req.method === 'POST' && url.pathname === '/debug/fail-next') {
      const body = await readJson(req);
      state.failNext = { remaining: Math.max(0, Number(body?.count ?? 1)), status: Number(body?.status ?? 503) };
      return sendJson(res, 200, { ok: true, failNext: state.failNext });
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const body = await readJson(req);
      if (!body || !Array.isArray(body.messages)) {
        return sendJson(res, 400, { error: { message: 'messages array is required', type: 'invalid_request_error' } });
      }
      const model = body.model ?? DEFAULT_MODEL;
      state.requests.push({ at: Date.now(), model, stream: Boolean(body.stream), messageCount: body.messages.length, toolCount: Array.isArray(body.tools) ? body.tools.length : 0 });
      if (state.failNext.remaining > 0) {
        state.failNext.remaining -= 1;
        res.setHeader('retry-after', '0');
        return sendJson(res, state.failNext.status, { error: { message: `Simulated transient upstream error (${state.failNext.status})`, type: 'server_error' } });
      }
      const headerDelay = Number(req.headers['x-mock-delay-ms']);
      const basePace = Number.isFinite(headerDelay) && headerDelay >= 0 ? headerDelay : state.delayMs;
      const pace = model === 'mock-gpt-5-mini' ? Math.max(0, Math.floor(basePace / 2)) : basePace;
      const plan = planCompletion({ messages: body.messages, tools: body.tools ?? [], model });
      if (body.stream) {
        await writeSse(req, res, { model, plan, delayMs: pace, stallAfterChunks: state.stallAfterChunks, noFinalNewline: state.noFinalNewline, garbleFirst: state.garbleFirst });
        return;
      }
      return sendJson(res, 200, buildJsonCompletion(model, plan));
    }
    sendJson(res, 404, { error: { message: `Unknown route ${req.method} ${url.pathname}`, type: 'not_found' } });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const baseUrl = `http://${host}:${actualPort}`;
      resolve({ url: baseUrl, v1Url: `${baseUrl}/v1`, port: actualPort, state, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

async function writeSse(req, res, { model, plan, delayMs, stallAfterChunks, noFinalNewline, garbleFirst }) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
  let closed = false;
  req.on('close', () => { closed = true; });
  const id = `chatcmpl-mock-${Date.now().toString(36)}`;
  const created = Math.floor(Date.now() / 1000);
  const pace = plan.slow ? Math.max(delayMs, 45) : delayMs;
  let sent = 0;
  const emit = (delta, finishReason = null, usage = null) => {
    if (closed || (stallAfterChunks !== null && sent >= stallAfterChunks)) return;
    sent += 1;
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: delta === null ? [] : [{ index: 0, delta, finish_reason: finishReason }], ...(usage ? { usage } : {}) })}\n\n`);
  };

  if (garbleFirst) res.write('data: {not json\n\n');
  emit({ role: 'assistant' });
  for (const part of sliceChunks(plan.reasoning, plan.slow ? 18 : 32)) {
    if (closed) return;
    emit({ reasoning_content: part });
    if (pace > 0) await sleep(pace);
  }
  if (plan.toolCalls.length > 0) {
    for (let index = 0; index < plan.toolCalls.length; index++) {
      const tc = plan.toolCalls[index];
      emit({ tool_calls: [{ index, id: tc.id, type: 'function', function: { name: tc.name, arguments: '' } }] });
      for (const piece of sliceChunks(JSON.stringify(tc.arguments ?? {}), 28)) {
        if (closed) return;
        emit({ tool_calls: [{ index, function: { arguments: piece } }] });
        if (pace > 0) await sleep(Math.min(pace, 15));
      }
    }
    emit({}, 'tool_calls');
  } else {
    for (const part of sliceChunks(plan.content, plan.slow ? 20 : 34)) {
      if (closed) return;
      emit({ content: part });
      if (pace > 0) await sleep(pace);
    }
    emit({}, 'stop');
  }
  if (stallAfterChunks !== null) {
    return;
  }
  if (noFinalNewline) {
    if (!closed) { res.end(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: usageOf(plan) })}`); }
    return;
  }
  emit(null, null, usageOf(plan));
  if (!closed) { res.write('data: [DONE]\n\n'); res.end(); }
}

function buildJsonCompletion(model, plan) {
  const hasTools = plan.toolCalls.length > 0;
  return {
    id: `chatcmpl-mock-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      finish_reason: hasTools ? 'tool_calls' : 'stop',
      message: {
        role: 'assistant',
        reasoning_content: plan.reasoning,
        content: hasTools ? null : plan.content,
        ...(hasTools ? { tool_calls: plan.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) } })) } : {}),
      },
    }],
    usage: usageOf(plan),
  };
}

const usageOf = (plan) => ({
  prompt_tokens: plan.promptTokens,
  completion_tokens: plan.completionTokens + plan.reasoningTokens,
  total_tokens: plan.promptTokens + plan.completionTokens + plan.reasoningTokens,
  completion_tokens_details: { reasoning_tokens: plan.reasoningTokens },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}
function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

if (import.meta.main) {
  const started = await startMockOpenAI();
  console.log(started.url);
  console.error(`mock-gpt listening at ${started.v1Url} (model: ${DEFAULT_MODEL}, delayMs: ${started.state.delayMs})`);
  const shutdown = async () => { await started.close(); process.exit(0); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
