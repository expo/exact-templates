// The agent, `service:agent`, on Snapback 6. It takes each `agent.run` effect, reads the conversation in one call
// (`agentContext`), runs the model's turns and tools, and streams its thinking and reply to the conversation's
// members under the run's key. Its reply's op (`agentReply`) acks the effect and hands the stream over to the
// message in the same commit, so members never see the draft and the message together. It also sends the messages
// it held (`agent.scheduled`). It talks to its model through `lib/providers.mjs`.
//
//   SNAPBACK6_URL=http://127.0.0.1:4400 SNAPBACK6_SERVICE_TOKEN=… bun workers/agent.mjs

import { resolve } from 'node:path';
import { recordDesign } from '../studio/feedback.mjs';
import { preview } from '../studio/design.mjs';
import { statusOf } from './lib/status.mjs';
import { buildApp } from '../studio/builder.mjs';
import { EFFECTS, createServiceApi, partitions, serviceOps } from '../generated.ts';
import { appsEnabled, buildSystemPrompt, generateTurn, loadProviderConfig, resolveEffectiveModel } from './lib/providers.mjs';
import { buildFormattingPayload, parseRichBlocks, toPlainText } from './lib/rich.mjs';
import { logError, runFromEnvironment, watch } from './lib/service.mjs';
import { APPROVALS, phrases } from './lib/tools.mjs';

const AGENT = 'service:agent';
const ENDED = new Set(['completed', 'cancelled', 'failed']);
// What a draft holds of its thinking and its reply, as the stored run and message do
const DRAFT_CHARS = 4000;

/**
 * Starts taking the agent's effects from `service`; `projectDir` holds `data/agent-provider.json`, which picks the
 * model (`lib/providers.mjs`). Each wait for effects holds the server for up to `waitMs`, which also bounds how long
 * `stop()` takes to settle. `turn` runs one turn of the model (`generateTurn`, unless a test scripts its own), and
 * `onSettled(effect, outcome, error?)` hears how each effect's handling ended: `replied`, `paused`, `cancelled`,
 * `ended` (the run had already ended), `lease-lost`, `sent`, `already-sent` or `failed`.
 */
export function startAgent({ service, projectDir, waitMs = 15_000, turn = generateTurn, onSettled, onError = logError('agent') }) {
  const api = createServiceApi(service);
  // The reply's op and the held message's op ack their effects in their commit, and a lost lease is no longer this
  // worker's to ack
  const acked = ['replied', 'sent', 'lease-lost'];
  const runs = watch(service, { opTags: [EFFECTS.AGENT_RUN], acked, onSettled, leaseMs: 60_000, maxAttempts: 3, waitMs, onError },
    (effect, { signal }) => handleRun({ service, api, projectDir, turn }, effect, signal));
  const held = watch(service, { opTags: [EFFECTS.AGENT_SCHEDULED], acked, onSettled, waitMs, onError }, effect => sendHeld(api, effect));
  return {
    async stop() {
      await Promise.all([runs.stop(), held.stop()]);
    },
  };
}

// One run, started by a send or resumed by a person's decision. A run that already ended (a redelivered effect)
// acks without doing anything; one that pauses for approval acks and waits for the decision's own effect.
async function handleRun({ service, api, projectDir, turn }, effect, signal) {
  const { chat, run, mode, step, approved, reason } = effect.payload;
  const ctx = await contextOf(service, chat, run);
  if (!ctx.run || ENDED.has(ctx.run.status)) {
    return 'ended';
  }
  const providerConfig = await loadProviderConfig(projectDir);
  const model = resolveEffectiveModel(providerConfig, ctx);
  const trigger = ctx.recent.find(m => m.key === ctx.run.triggerMessage);
  // The agent has read the message that started its run, which its sender sees as Read; a receipt is not worth
  // failing the run for
  if (mode === 'start' && trigger?.ordinal) {
    await api.ops.agentSeen(chat, { through: trigger.ordinal }).catch(() => {});
  }
  const replyKey = `${ctx.run.triggerMessage}.reply`;
  const stopped = new AbortController();
  signal.addEventListener('abort', () => stopped.abort(), { once: true });
  // The run holds its effect's lease while it streams, renewed at half the lease, since a turn or a tool (an app's
  // build) can outlast it
  const draft = service.createStreamPublisher({
    partition: partitionOf(chat),
    key: run,
    messageKey: replyKey,
    signal: stopped.signal,
    autoRenewLease: { effectId: effect.effectId, leaseToken: effect.leaseToken, leaseMs: 60_000 },
  });
  const cancelled = watchCancel(service, chat, run, stopped);
  const tools = { service, api, ctx, chat, run, effect, citations: [], apps: [], draft, config: providerConfig, signal: stopped.signal };
  let nextPos = ctx.steps.length;
  const toolResults = [];
  let thinking = ctx.run.thinking ?? '';
  let thinkingMs = ctx.run.thinkingMs ?? 0;
  const tokens = { promptTokens: ctx.run.promptTokens ?? 0, completionTokens: ctx.run.completionTokens ?? 0, reasoningTokens: ctx.run.reasoningTokens ?? 0 };
  const startedAt = Date.now();
  // The local model records its own failed drafts as well as the final response
  const feedback = { model, prompt: trigger?.body ?? '', response: '', rejected: [] };

  try {
    if (mode === 'resume') {
      const waiting = ctx.steps.find(s => s.id === step);
      if (waiting) {
        if (approved) {
          const outcome = await executeTool(tools, waiting.tool, waiting.input?.args ?? {}, nextPos);
          nextPos = outcome.nextPos;
          toolResults.push(outcome.toolResult);
        } else {
          toolResults.push({ name: waiting.tool, args: waiting.input?.args ?? {}, denied: true, reason: reason || null });
        }
      }
    }

    const systemPrompt = buildSystemPrompt(ctx, { apps: appsEnabled(providerConfig) });
    const messages = toLlmMessages(ctx);
    const requireApproval = Boolean(ctx.config?.requireApproval ?? ctx.agent?.requireApproval ?? false);
    let finalMarkdown = '';

    for (let round = 0; round < 3; round++) {
      if (await cancelled.now()) {
        return await endCancelled(draft);
      }
      const turnStart = Date.now();
      let thinkEndedAt = 0;
      let streamedBody = '';
      let turnThinking = '';
      let shown = '';
      await updateRun(api, chat, run, { status: 'thinking', summary: 'Thinking', model });
      draft.replace({ status: 'thinking', label: 'Thinking', thinking: thinking.slice(0, DRAFT_CHARS), body: '', startedAt });

      const result = await turn({
        config: providerConfig,
        systemPrompt,
        messages,
        toolResults,
        ctx,
        signal: stopped.signal,
        onThinking: (delta) => {
          cancelled.soon();
          turnThinking += delta;
          appendCapped(draft, 'thinking', delta);
          // The status line reads the newest heading of the reasoning's summary
          const status = statusOf(turnThinking);
          if (status && status !== shown) {
            shown = status;
            draft.patch({ label: status });
          }
        },
        onChunk: (delta) => {
          cancelled.soon();
          if (thinkEndedAt === 0) {
            thinkEndedAt = Date.now();
            draft.patch({ status: 'streaming', label: 'Writing' });
            void updateRun(api, chat, run, { status: 'responding', summary: 'Writing', model }).catch(() => {});
          }
          streamedBody += delta;
          appendCapped(draft, 'body', delta);
        },
      });
      await draft.flush();

      thinking = joinThinking(thinking, turnThinking || result.reasoning || '');
      thinkingMs += Math.max(1, (thinkEndedAt || Date.now()) - turnStart);
      tokens.promptTokens += result.promptTokens ?? 0;
      tokens.completionTokens += result.completionTokens ?? 0;
      tokens.reasoningTokens += result.reasoningTokens ?? 0;

      const thought = (result.thought ?? turnThinking).trim();
      if (thought && nextPos < 49) {
        await recordStep(api, chat, run, nextPos++, { kind: 'thought', label: thought.slice(0, 200), status: 'succeeded' });
      }
      if (!result.toolCalls?.length) {
        finalMarkdown = (result.text ?? streamedBody).trim();
        break;
      }
      for (const call of result.toolCalls) {
        if (await cancelled.now()) {
          return await endCancelled(draft);
        }
        if (APPROVALS.has(call.name) && requireApproval) {
          const paused = await api.ops.awaitApproval(chat, {
            run,
            position: nextPos++,
            tool: call.name,
            label: APPROVALS.get(call.name)(call.args).slice(0, 200),
            input: jsonField({ args: call.args }),
            thinking: thinking.slice(0, DRAFT_CHARS) || null,
            thinkingMs,
            ...tokens,
          });
          if (!paused.accepted && paused.code !== 'RUN_CANCELLED') {
            throw new Error(`awaitApproval refused: ${paused.code} ${paused.detail ?? ''}`.trim());
          }
          await draft.clear();
          return 'paused';
        }
        await updateRun(api, chat, run, { status: 'tool_use', summary: phrases(call.name).doing, model, thinking: thinking || null, thinkingMs });
        draft.patch({ status: 'tool_use', label: phrases(call.name).doing });
        const outcome = await executeTool(tools, call.name, call.args, nextPos);
        nextPos = outcome.nextPos;
        toolResults.push(outcome.toolResult);
      }
    }

    if (await cancelled.now()) {
      return await endCancelled(draft);
    }
    finalMarkdown ||= 'Done.';
    feedback.response = finalMarkdown;
    // The app the run built goes under the answer as its card, the last where it built more than one
    for (const app of tools.apps.slice(-1)) {
      finalMarkdown += `\n\n\`\`\`ui\n${JSON.stringify({ title: app.title, lines: [[{ kind: 'text', name: 'novaApp', text: 'App', copy: app.key }]] })}\n\`\`\``;
    }
    let blocks = parseRichBlocks(finalMarkdown, tools.citations);
    const designs = blocks.filter(block => block.design && block.text !== 'app');
    if (designs.length > 0) {
      try {
        for (const block of designs) {
          await preview(JSON.parse(block.design).source);
        }
      } catch (e) {
        feedback.rejected.push({ source: finalMarkdown, problem: e.message });
        feedback.failed = true;
        finalMarkdown = 'The controls didn’t work in the preview. Try asking for one change at a time.';
        blocks = parseRichBlocks(finalMarkdown);
      }
    }
    const body = (toPlainText(finalMarkdown) || 'I couldn’t finish that reply. Please try again.').slice(0, DRAFT_CHARS);
    const formatting = buildFormattingPayload({
      blocks,
      thinking,
      thinkingMs,
      model,
      steps: toolResults.map((result, index) => ({
        id: `tr-${index}`,
        position: index,
        kind: result.denied ? 'approval' : 'tool_call',
        tool: result.name,
        label: stepLabel(result),
        status: result.denied ? 'denied' : (result.error ? 'failed' : 'succeeded'),
        at: startedAt,
        finishedAt: Date.now(),
      })),
    });
    await draft.flush();
    const posted = await serviceOps.agentReply(clearingStream(service, draft.clearStreamRef()), chat, {
      run,
      key: replyKey,
      body,
      formatting: JSON.stringify(formatting),
      replyTo: ctx.chat.kind === 'group' && trigger ? trigger.key : null,
      thread: ctx.chat.kind === 'group' && trigger ? (trigger.thread ?? trigger.key) : null,
      hasLink: /https?:\/\//iu.test(body),
      thinking: thinking.slice(0, DRAFT_CHARS) || null,
      thinkingMs,
      ...tokens,
    }, { idempotencyKey: `agent-reply/${chat}/${run}`, ackEffectId: effect.effectId, leaseToken: effect.leaseToken });
    if (!posted.accepted) {
      if (posted.code === 'RUN_CANCELLED') {
        return await endCancelled(draft);
      }
      throw new Error(`agentReply refused: ${posted.code} ${posted.detail ?? ''}`.trim());
    }
    if (providerConfig.model !== 'apple-foundation') {
      recordDesign(projectDir, feedback);
    }
    draft.stop('replied');
    return 'replied';
  } catch (e) {
    // A lost lease means another worker may hold the run now: leave its stream and its run to it
    if (signal.aborted) {
      draft.stop('lease lost');
      return 'lease-lost';
    }
    if (await cancelled.now()) {
      return await endCancelled(draft);
    }
    if (providerConfig.model !== 'apple-foundation') {
      recordDesign(projectDir, { ...feedback, failed: true });
    }
    await updateRun(api, chat, run, { status: 'failed', model, error: String(e instanceof Error ? e.message : e).slice(0, 400) }).catch(() => {});
    await draft.clear().catch(() => {});
    throw e;
  } finally {
    cancelled.stop();
  }
}

// A message the agent held, sent when its delay has passed; one already sent is done
async function sendHeld(api, effect) {
  const { chat, key } = effect.payload;
  const sent = await api.ops.sendScheduled(chat, { key }, { ackEffectId: effect.effectId, leaseToken: effect.leaseToken });
  if (sent.accepted) {
    return 'sent';
  }
  if (sent.code !== 'NOT_FOUND' && sent.code !== 'KEY_TAKEN') {
    throw new Error(`sendScheduled refused: ${sent.code} ${sent.detail ?? ''}`.trim());
  }
  return 'already-sent';
}

/** A step an answer shows, in plain words: what the tool did, or that it was not allowed or did not work */
function stepLabel(result) {
  const said = phrases(result.name);
  return result.denied ? `Not allowed to ${said.verb}` : (result.error ? `Couldn’t ${said.verb}` : said.done);
}

async function executeTool(tools, name, args, nextPos) {
  const { api, chat, run } = tools;
  const position = Math.min(nextPos, 48);
  let next = nextPos < 49 ? nextPos + 1 : nextPos;
  await recordStep(api, chat, run, position, { kind: 'tool_call', tool: name, label: phrases(name).doing, input: args ?? {}, status: 'running' });
  try {
    const output = await runTool(tools, name, args ?? {});
    await recordStep(api, chat, run, position, { kind: 'tool_call', tool: name, label: phrases(name).done, input: args ?? {}, output, status: 'succeeded' });
    if (name === 'search_messages' && Array.isArray(output?.matches)) {
      for (const hit of output.matches.slice(0, 3)) {
        tools.citations.push(hit);
        if (next < 49) {
          await recordStep(api, chat, run, next++, {
            kind: 'citation',
            tool: 'search_messages',
            label: `${hit.senderName}: ${String(hit.body ?? '').slice(0, 140)}`,
            output: { messageId: hit.id, key: hit.key, ordinal: hit.ordinal },
            status: 'succeeded',
          });
        }
      }
    }
    return { nextPos: next, toolResult: { name, args: args ?? {}, output, error: null } };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await recordStep(api, chat, run, position, { kind: 'tool_call', tool: name, label: `Couldn’t ${phrases(name).verb}`, input: args ?? {}, output: { error }, status: 'failed' });
    return { nextPos: next, toolResult: { name, args: args ?? {}, output: null, error } };
  }
}

async function runTool({ service, api, ctx, chat, run, apps, draft, config, signal }, name, args) {
  const nameOf = account => ctx.members.find(m => m.principal === account)?.person?.short ?? account;
  const trigger = ctx.run.triggerMessage;
  switch (name) {
    case 'make_app': {
      const request = String(args.request ?? '').trim().slice(0, 2000);
      if (!request) {
        throw new Error('Say what the app should be.');
      }
      const last = args.revise ? (await service.queryFn('lastApp', { partition: partitionOf(chat) })).data.rows[0] : undefined;
      const previous = last && { program: last.program, script: last.script ?? '' };
      const app = await buildApp({
        config,
        request,
        previous,
        signal,
        onStatus: status => draft.patch({ label: status }),
        onThinking: delta => appendCapped(draft, 'thinking', delta),
      });
      const key = `app-${run}-${apps.length}`;
      const saved = await api.ops.saveApp(chat, {
        key,
        title: app.title,
        program: app.program,
        plan: app.plan.toString('base64'),
        script: app.script,
        logic: app.logic?.toString('base64') ?? '',
        receipt: app.receipt,
      });
      if (!saved.accepted) {
        throw new Error(`saveApp refused: ${saved.code} ${saved.detail ?? ''}`.trim());
      }
      apps.push({ key, title: app.title });
      return { title: app.title, summary: app.summary, attached: true };
    }
    case 'search_messages': {
      const q = String(args.query ?? '').trim().slice(0, 100);
      const rows = q ? (await service.queryFn('searchRoom', { partition: partitionOf(chat), q })).data.rows : [];
      const matches = rows
        .filter(row => row._key !== trigger)
        .map(row => ({ id: row._key, key: row._key, ordinal: row.ordinal, senderName: nameOf(row.sender), body: row.body }));
      return { query: q, count: matches.length, matches: matches.slice(0, 10) };
    }
    case 'summarize_thread': {
      const count = Math.max(1, Math.min(30, Number(args.count ?? 15)));
      const slice = [...ctx.recent].sort((a, b) => a.ordinal - b.ordinal).filter(m => m.key !== trigger && m.body).slice(-count);
      return {
        messageCount: slice.length,
        participants: [...new Set(slice.map(m => nameOf(m.sender)))],
        highlights: slice.slice(-5).map(m => `${nameOf(m.sender)}: ${String(m.body).slice(0, 120)}`),
      };
    }
    case 'get_conversation_info':
      return {
        kind: ctx.chat.kind,
        title: ctx.chat.title ?? null,
        members: ctx.members.map(m => m.person?.name ?? m.principal),
        polls: ctx.polls.map(p => ({ question: p.question, closed: p.closed })),
        memory: ctx.memory.map(m => ({ key: m.key, value: m.value })),
      };
    case 'remember': {
      const key = String(args.key ?? '').trim().slice(0, 64);
      const value = String(args.value ?? '').trim().slice(0, 1000);
      if (!key || !value) {
        throw new Error('remember requires a key and a value');
      }
      accepted(await api.ops.rememberFact(chat, { key, value }), 'rememberFact');
      return { key, value };
    }
    case 'forget': {
      const key = String(args.key ?? '').trim().slice(0, 64);
      if (!key) {
        throw new Error('forget requires a key');
      }
      accepted(await api.ops.forgetFact(chat, { key }), 'forgetFact');
      return { key, removed: true };
    }
    case 'create_poll': {
      const question = String(args.question ?? '').trim().slice(0, 200);
      const choices = (Array.isArray(args.choices) ? args.choices : []).map(c => String(c).trim().slice(0, 80)).filter(Boolean).slice(0, 12);
      if (!question || choices.length < 2) {
        throw new Error('create_poll requires a question and at least 2 choices');
      }
      const key = `${trigger}.poll`;
      accepted(await api.ops.agentPoll(chat, { key, question, choices, multiple: Boolean(args.multiple), run }, { idempotencyKey: `agent-poll/${chat}/${key}` }), 'agentPoll');
      return { question, choices, multiple: Boolean(args.multiple), key };
    }
    case 'schedule_message': {
      const body = String(args.body ?? '').trim().slice(0, 4000);
      const delayMinutes = Math.max(1, Math.min(10_080, Number(args.delayMinutes ?? 5)));
      if (!body) {
        throw new Error('schedule_message requires a body');
      }
      const key = `${trigger}.later`;
      accepted(await api.ops.agentSchedule(chat, { key, body, delayMs: delayMinutes * 60_000 }, { idempotencyKey: `agent-schedule/${chat}/${key}` }), 'agentSchedule');
      return { body, delayMinutes, sendAt: Date.now() + delayMinutes * 60_000, key };
    }
    case 'react_to_message': {
      const kind = String(args.kind ?? 'like');
      accepted(await api.ops.agentReact(chat, { message: String(args.messageId ?? ''), kind, emoji: kind === 'emoji' ? String(args.emoji ?? '👍') : null }), 'agentReact');
      return { reacted: true };
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

// The run's context in the shape `lib/` reads: the conversation, its members with their profiles, the agent and how
// it takes part, the run and its steps, and the conversation's memory, polls and last messages
async function contextOf(service, chat, run) {
  const [{ data }, members] = await Promise.all([
    service.queryFn('agentContext', { chat, run }),
    service.getMembers(partitions.chats(chat)),
  ]);
  const profiles = new Map(data.profiles.map(p => [p._key, p]));
  return {
    chat: data.chat && { id: chat, kind: data.chat.kind, title: data.chat.title ?? null },
    agent: data.agent && { model: data.agent.model, systemPrompt: data.agent.system_prompt, requireApproval: data.agent.require_approval },
    config: data.config && { enabled: data.config.enabled, mode: data.config.mode, instructions: data.config.instructions ?? null, requireApproval: data.config.require_approval },
    members: members.map(m => ({ principal: m.accountId, person: profiles.get(m.accountId) ?? null })),
    run: data.run && {
      id: run,
      status: data.run.status,
      triggerMessage: data.run.trigger_message,
      thinking: data.run.thinking ?? null,
      thinkingMs: data.run.thinking_ms ?? null,
      promptTokens: data.run.prompt_tokens ?? null,
      completionTokens: data.run.completion_tokens ?? null,
      reasoningTokens: data.run.reasoning_tokens ?? null,
    },
    steps: data.steps
      .map(s => ({ id: s._key, position: s.position, kind: s.kind, tool: s.tool ?? null, label: s.label ?? null, input: parsed(s.input), output: parsed(s.output), status: s.status }))
      .sort((a, b) => a.position - b.position),
    memory: data.memory.map(m => ({ key: m._key, value: m.value })),
    polls: data.polls.map(p => ({ id: p._key, message: p._key, question: p.question, multiple: p.multiple, closed: p.closed })),
    recent: data.recent.rows.map(m => ({
      id: m._key,
      key: m._key,
      ordinal: m.ordinal,
      sender: m.sender,
      kind: m.kind,
      body: m.body ?? null,
      formatting: m.sender === AGENT ? m.formatting : null,
      replyTo: m.reply_to ?? null,
      thread: m.thread ?? null,
      mentions: m.mentions ?? [],
      at: m.at,
      agentRun: m.agent_run ?? null,
    })),
  };
}

// Stops the run when someone cancels it: `now()` asks the server, and `soon()`, called as tokens arrive, asks at most
// every 300 ms and aborts the model's request when it is
function watchCancel(service, chat, run, stopped) {
  let lastAt = 0;
  let asking = false;
  const ask = async () => {
    const { data } = await service.queryFn('runStatus', { partition: partitionOf(chat), run });
    if (data?.row?.status === 'cancelled') {
      stopped.abort();
    }
    return stopped.signal.aborted;
  };
  return {
    now: () => (stopped.signal.aborted ? Promise.resolve(true) : ask()),
    soon() {
      if (stopped.signal.aborted || asking || Date.now() - lastAt < 300) {
        return;
      }
      lastAt = Date.now();
      asking = true;
      void ask().catch(() => {}).finally(() => {
        asking = false;
      });
    },
    stop() {
      stopped.abort();
    },
  };
}

// A cancelled run's draft goes away; the person's cancel already ended the run
async function endCancelled(draft) {
  await draft.clear().catch(() => {});
  return 'cancelled';
}

// Appends to a draft's field until it holds `DRAFT_CHARS`, as the stored run and message do
function appendCapped(draft, field, delta) {
  const room = DRAFT_CHARS - String(draft.state.draft[field] ?? '').length;
  if (room > 0) {
    draft.append(field, delta.slice(0, room));
  }
}

async function updateRun(api, chat, run, patch) {
  const res = await api.ops.updateAgentRun(chat, {
    run,
    status: patch.status,
    summary: patch.summary ?? null,
    model: patch.model ?? null,
    thinking: patch.thinking?.slice(0, DRAFT_CHARS) ?? null,
    thinkingMs: patch.thinkingMs ?? null,
    error: patch.error ?? null,
    promptTokens: patch.promptTokens ?? null,
    completionTokens: patch.completionTokens ?? null,
    reasoningTokens: patch.reasoningTokens ?? null,
  });
  if (!res.accepted && res.code !== 'RUN_CANCELLED') {
    throw new Error(`updateAgentRun refused: ${res.code} ${res.detail ?? ''}`.trim());
  }
}

async function recordStep(api, chat, run, position, step) {
  const res = await api.ops.recordAgentStep(chat, {
    run,
    position,
    kind: step.kind,
    tool: step.tool ?? null,
    label: step.label ?? null,
    input: jsonField(step.input),
    output: jsonField(step.output),
    status: step.status,
  });
  if (!res.accepted && res.code !== 'RUN_CANCELLED' && res.code !== 'STEP_DECIDED') {
    throw new Error(`recordAgentStep refused: ${res.code} ${res.detail ?? ''}`.trim());
  }
}

// The generated service ops take no `clearStream`, which `ServiceClient.callOp` does (expo/snapback6#3): this view of
// the client adds it to the op's call, so the reply and the stream's hand-over commit together
function clearingStream(service, clearStream) {
  return { callOp: req => service.callOp(clearStream ? { ...req, clearStream } : req) };
}

function toLlmMessages(ctx) {
  const nameOf = account => ctx.members.find(m => m.principal === account)?.person?.short ?? account;
  return [...ctx.recent]
    .sort((a, b) => a.ordinal - b.ordinal)
    .filter(m => m.body)
    .slice(-20)
    .map((m, index, rows) => {
      if (m.sender !== AGENT) {
        return { role: 'user', content: `${nameOf(m.sender)}: ${m.body}` };
      }
      // Keep the previous design editable. A reader's inputs live in a
      // separate collection and never become part of the model's history.
      const card = index === rows.length - 2 && parsed(m.formatting)?.blocks?.find(block => block.kind === 'card');
      if (!card) {
        return { role: 'assistant', content: m.body };
      }
      const part = card.lines?.[0]?.[0];
      const recipe = part?.name === 'novaDesign' ? { title: card.title, program: part.copy } : card;
      return { role: 'assistant', content: m.body + '\n```ui\n' + JSON.stringify(recipe) + '\n```' };
    });
}

function joinThinking(previous, next) {
  return (!next ? previous : (previous ? `${previous}\n${next}` : next)).slice(0, DRAFT_CHARS);
}

function accepted(res, name) {
  if (!res.accepted) {
    throw new Error(`${name} refused: ${res.code} ${res.detail ?? ''}`.trim());
  }
}

// A step's input or output as the JSON its text field holds, or a note that it did not fit
function jsonField(value) {
  if (value === undefined || value === null) {
    return null;
  }
  const json = JSON.stringify(value);
  return new TextEncoder().encode(json).length <= 4000 ? json : JSON.stringify({ truncated: true });
}

function parsed(text) {
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function partitionOf(chat) {
  return `root:chats:${chat}`;
}

if (import.meta.main) {
  runFromEnvironment('agent', service => startAgent({ service, projectDir: resolve(import.meta.dirname, '..') }));
}
