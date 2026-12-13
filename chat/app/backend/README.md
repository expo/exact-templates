# Chat server

Run these commands from the generated app’s `backend/` directory. The [template guide](../../TEMPLATE.md) covers the client.

## Run it

```sh
bun snapback6.mjs
bun run codegen
bun dev.mjs --memory
```

The setup script builds the Snapback revision in `snapback6.json` and links the same SDK into the server and client. Code generation writes `generated.ts` here and `server.generated.ts` in the app directory.

The development server listens at `http://127.0.0.1:4400`. Sign in as Sam, Alex, Priya or Jordan. Mock GPT answers locally by default.

**Run tests against a disposable server.** Exact’s `fresh` step resets all conversations. With `--memory`, the server uses a temporary store, a separate notification log and its own mock model port.

For conversations that survive restarts, run `bun dev.mjs` without flags. Back up `data/` before changing `schema.ts` or `seed.mjs`. Either change or `--fresh` replaces the store on startup. The launcher keeps only the last store in `data/snapback6.previous`.

Run `bun run test` for the backend suite, `bun run coverage` for untested operations and reads, and `bun run verify` for schema checks and simulation.

## Data and workers

`schema.ts` defines three scopes. The directory contains public profiles and available agents. Members of a chat share messages, receipts, polls, reactions, agent settings, runs, approvals and memory. Each person has private drafts, hidden messages, read positions and card inputs.

Typing uses presence. Nova streams a draft under the run key. Saving the reply and clearing its stream happen in one transaction.

| Worker | Responsibility |
| --- | --- |
| `workers/agent.mjs` | Reads the conversation, calls the model and tools, pauses for approval and handles scheduled messages. Tool definitions live in `workers/lib/tools.mjs`. |
| `workers/notify.mjs` | Writes notifications to `data/notifications.jsonl` in persistent development mode. |
| `workers/unfurl.mjs` | Reads metadata for the first link in a message, up to 512 KiB in five seconds. |

Development personas and the notification log are for local testing. A hosted deployment needs authentication and a push provider.

## Use Apple Intelligence on a Mac

On an Apple silicon Mac with Apple Intelligence enabled, macOS 26.4 or later and the matching SDK or newer, run `bun dev.mjs --memory --apple`. The launcher compiles `apple-model/Reply.swift` and checks [model availability](https://developer.apple.com/documentation/foundationmodels/systemlanguagemodel).

To connect an existing development server, run `bun apple-model/server.mjs` on the same Mac. Save the previous `data/agent-provider.json` and use this configuration while the model runs.

```json
{ "baseUrl": "http://127.0.0.1:4412/v1", "model": "apple-foundation" }
```

The worker reads the file before each run. `AGENT_BASE_URL`, `AGENT_MODEL` and `AGENT_API_KEY` override its settings for a compatible chat completions provider. Restore the previous settings before stopping the local model.

Try “Split a $120 bill between four people with a 20% tip.” The model chooses the fields and starting values. The app updates the total as you change the inputs. Check the numbers and rules yourself.

After a text answer, the Mac model can suggest one action toward an unfinished goal it identifies in the reader’s words. Other providers can offer a `novaNextStep` button as described in `workers/lib/providers.mjs`. Tapping it sends its label. Copy and Read omit the suggestion.

## Custom interfaces

Ask for a scoreboard worth three points per tap, then ask to change the scoring rule. Nova receives the preceding program for revisions. Each person’s inputs stay in their own `cardStates` row.

A `ui` block can carry a self-contained component in `program`. The renderer in `studio/contract.mjs` supports a subset of Contract with state, derived values, actions, controls and basic SVG. See `studio/scores.contract` and `studio/palette.contract`. Chat renders the exact `four.contract` example with native buttons. Revisions run in the sandbox.

The script alternative uses the functions in `studio/library.js`. The bridge strips TypeScript types before preview. QuickJS runs the card with time and memory limits and without direct host, DOM or network access. A program must fit in 4,000 characters and the message’s formatting budget. The preview tries up to six controls independently. It can miss errors that require a sequence of actions.

Run `bun studio/build.mjs` after changing the renderer or starters to rebuild `../assets/nova.html` and `../starters.generated.ts`. To make a result selectable, use `user-select="text"` in Contract, `text(value, true)` in a script or `class="selectable"` in HTML. Inputs remain editable.

## Reviewing generated UI

The persistent server keeps UI requests, answers, rejected drafts and preview errors in `data/designs.sqlite`. The Mac bridge records its own requests. For other providers the worker records them. Detection can miss unusual requests. An ordinary suggested reply alone does not count as a design.

Keep this database private. Prompts and responses can contain personal details. The log excludes surrounding messages, voice requests and saved inputs. Each write removes entries older than 30 days and keeps at most 2,000 examples. Use `--memory` to avoid a persistent feedback database with the built-in providers.

Run `bun studio/feedback.mjs` to list examples or `bun studio/feedback.mjs 12` to inspect one. Rate an example with `bun studio/feedback.mjs 12 good "Correct score after undo"` or `bun studio/feedback.mjs 12 bad "Wrong column count"`. The rating is separate from whether generation succeeded.
