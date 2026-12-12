# The chat's backend

A Snapback 6 server and the workers that act on what it asks of them. `schema.ts` is the server: its groups, collections, ops, queries and effects. `workers/` holds the three workers (`agent.mjs`, `notify.mjs` and `unfurl.mjs`), with what they share in `workers/lib/`. `seed.mjs` is the people, `@nova` and the conversations a development server starts with, written through the server's ops. `mock-openai/` is Mock GPT, a server that simulates OpenAI's chat completions for the agent.

## Run it

- `bun snapback6.mjs` builds the Snapback 6 commit that `snapback6.json` pins, into `~/.snapback6/<commit>`, linked as `.snapback6/checkout`, and adds its SDK to the app. npm's `@expo/snapback6` 0.2.5 predates the ephemeral streams the agent's draft uses (expo/snapback6 `324a956`, LLP 5000.031.000), so until a release has them the backend builds that commit.
- `bun run codegen` writes the server's typed API, `generated.ts` here and `../server.generated.ts` for the app.
- `bun dev.mjs` runs it for development on `http://127.0.0.1:4400`: `snapback6 dev` with its store in `data/snapback6/`, seeded when empty, beside Mock GPT on `http://127.0.0.1:4410` and the three workers. `--fresh` starts again from the seed. Use `--memory` for tests. Each run gets a temporary store, its own notification log and its own Mock GPT port. Even with `--fresh`, this leaves the development store alone. People sign in as `sam`, `alex`, `priya` or `jordan` through `POST /dev/persona`. It also answers `GET /dev/status` and `POST /dev/reset`, which Exact's test runner calls before each test that begins with `fresh`: a reset puts the store back to the seed.
- `bun run test` runs the tests in about 6 s; `bun run coverage` also lists the lines, op outcomes and reads they leave out; `bun run verify` checks, audits, proves, simulates and benchmarks `schema.ts`.

## What it holds

- `directory` (everyone): `profiles`, people and the agent by account, and `agents`, the agents people talk to.
- `chats` (a room's members): one room for each conversation, direct, group or with the agent, holding its `messages` (by the key the sender's app gave each, in the order they were sent by `ordinal`), each member's receipts (`memberStates`), `reactions`, `polls` and `votes`, and the agent's configuration, runs, steps, memory and scheduled sends. A reply names the message it answers (`reply_to`) and its thread's first message (`thread`).
- `personal` (each person): their settings for each conversation (`chatSettings`: how far they have read and what they deleted), the messages they deleted (`hidden`), their `drafts`, and what they chose in cards (`cardStates`).

Typing is presence (topic `typing`), and the agent's draft is an ephemeral stream under its run's key, which its reply's op clears; neither is a row.

## Workers

- `workers/agent.mjs` takes `agent.run` and `agent.scheduled`: it reads the conversation (`agentContext`), runs the model's turns and tools, streams its thinking and reply as the run's draft, pauses for a member's approval where the conversation asks for it, stops when a member cancels the run, and sends what it scheduled when it is due. Its tools are in `workers/lib/tools.mjs`, its model client in `workers/lib/providers.mjs`, and its reply's blocks in `workers/lib/rich.mjs`.
- `workers/notify.mjs` takes `chat.notify`: with no push provider connected it appends each notification to `data/notifications.jsonl`.
- `workers/unfurl.mjs` takes `chat.unfurl`: it reads at most 512 KiB of a message's first link within 5 seconds and attaches the page's title, description, image and site.

Each runs as a process (`SNAPBACK6_URL=… SNAPBACK6_SERVICE_TOKEN=… bun workers/agent.mjs`) or in one, as `dev.mjs` runs them.

The agent talks to its model as OpenAI's chat completions. `data/agent-provider.json` (`apiKey`, `baseUrl`, `model`, `retryDelayMs`, `idleTimeoutMs`), under the environment's `AGENT_API_KEY`, `AGENT_BASE_URL` and `AGENT_MODEL`, chooses the model: with no key and no base URL it is Mock GPT, with a key alone OpenAI.

```json
{ "apiKey": "sk-...", "model": "gpt-4.1-mini" }
```

## Limits

- The agent is not a member of its rooms: its receipts are kept under its account by `agentSeen`, which it calls for the message that starts a run.
- People sign in only as development personas; a sign-in screen for `snapback6 serve` is in the template's queue.
- Group membership changes, edits, unsends, attachments, blocks and people's own scheduled sends have no ops yet, as the app draws none of them.
