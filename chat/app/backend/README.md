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

## Use OpenAI

Nova answers with an OpenAI model when `data/agent-provider.json` names one and the login keychain item that holds the API key:

```json
{
  "keychain": "OPENAI_API_KEY",
  "model": "gpt-6.2-sol",
  "models": {
    "mock-gpt-5-thinking": { "model": "gpt-6.2-sol" },
    "mock-gpt-5-mini": { "model": "gpt-6.2-sol", "effort": "low" }
  }
}
```

The app’s Thinking and Fast modes ask for Mock GPT’s `mock-gpt-5-thinking` and `mock-gpt-5-mini`. `models` maps each to one of the provider’s models, with an optional reasoning effort. A conversation that asks for a model `models` doesn’t list gets `model`.

To add the keychain item, run `security add-generic-password -s OPENAI_API_KEY -a "$USER" -l "OpenAI API Key" -w` and paste the key at the prompt. The worker reads the file before each run and the key before each turn. It calls OpenAI’s [Responses API](https://platform.openai.com/docs/api-reference/responses), which takes function tools together with a reasoning model’s reasoning, and shows the model’s reasoning summary as Nova’s thinking. Other servers get chat completions; `api` chooses `responses` or `chat` for a server that offers both.

## Use Apple Intelligence on a Mac

On an Apple silicon Mac with Apple Intelligence enabled, macOS 26.4 or later and the matching SDK or newer, run `bun dev.mjs --memory --apple`. The launcher compiles `apple-model/Reply.swift` and checks [model availability](https://developer.apple.com/documentation/foundationmodels/systemlanguagemodel).

To connect an existing development server, run `bun apple-model/server.mjs` on the same Mac. Save the previous `data/agent-provider.json` and use this configuration while the model runs.

```json
{ "baseUrl": "http://127.0.0.1:4412/v1", "model": "apple-foundation" }
```

The worker reads the file before each run. `AGENT_BASE_URL`, `AGENT_API`, `AGENT_MODEL`, `AGENT_API_KEY` and `AGENT_KEYCHAIN` override its settings. Restore the previous settings before stopping the local model.

Try “Split a $120 bill between four people with a 20% tip.” The model chooses the fields and starting values. The app updates the total as you change the inputs. Check the numbers and rules yourself.

After a text answer, the Mac model can suggest one action toward an unfinished goal it identifies in the reader’s words. Other providers can offer a `novaNextStep` button as described in `workers/lib/providers.mjs`. Tapping it sends its label. Copy and Read omit the suggestion.

## Live Voice on iOS

Live Voice is optional. Without a Realtime key, Voice uses the device’s speech recognizer. Hands-Free takes turns with Nova and works with the local Mac model.

The iOS app connects to [OpenAI Realtime over WebRTC](https://developers.openai.com/api/docs/guides/voice-webrtc?api=realtime). Snapback carries only the call’s setup. A signed-in person calls Nova with `callNova` in their own Nova conversation, which holds the device’s offer. The voice worker (`workers/voice.mjs`) sends the offer to OpenAI with the API key and writes OpenAI’s answer to the call’s row in `voiceCalls`. Microphone and speaker audio then travels directly between the device and OpenAI. The API key never leaves the server.

The worker also joins each call from the server ([server-side controls](https://developers.openai.com/api/docs/guides/realtime-server-controls)). It saves both sides’ words and Nova’s cards in the caller’s Nova conversation in the order they were said, and it answers Nova’s tools. It never writes audio or photos. OpenAI’s [data controls](https://developers.openai.com/api/docs/guides/your-data) apply to the provider.

The worker enforces limits for each person and for the server:

- One call at a time per person.
- At most 30 calls a day per person, with 5 seconds between calls.
- At most 3 calls at once on the server.
- Each call ends after 15 minutes.

The worker also hangs up a call whose session someone else changes. When the worker starts, it hangs up any call a previous worker left live (`data/voice-calls.json`). `LIMITS` in `workers/voice.mjs` holds these numbers. The daily count restarts with the worker. A production service would keep it in its store.

To turn on live voice, start the development server with `CHAT_VOICE_KEYCHAIN` set to the service of a login keychain item that holds the API key. Alternatively, set `CHAT_VOICE_KEY_FILE` to a private file outside the project. The worker reads the key as each call starts. To add the keychain item, run `security add-generic-password -s OPENAI_API_KEY -a "$USER" -l "OpenAI API Key" -w` and paste the key at the prompt. The worker uses `gpt-realtime-2.1`; set `CHAT_VOICE_MODEL` to change it. Use HTTPS for the app’s backend origin on a phone. Then open Nova’s conversation on the iPhone, tap the waveform and choose **Start**.

During a call, Nova can offer a camera button. Tapping it opens the camera. Confirming a photo sends that image to the active session. Board moves, selected options and numeric or Boolean state from custom cards update the call’s context. The app omits free-form text in custom card state. Closing the call or leaving the conversation releases the microphone.

## Custom interfaces

Ask for a scoreboard worth three points per tap, then ask to change the scoring rule. Nova receives the preceding program for revisions. Each person’s inputs stay in their own `cardStates` row.

A `ui` block can carry a self-contained component in `program`. The renderer in `studio/contract.mjs` supports a subset of Contract with state, derived values, actions, controls and basic SVG. See `studio/scores.contract` and `studio/palette.contract`. Chat renders the exact `four.contract` example with native buttons. Revisions run in the sandbox.

The script alternative uses the functions in `studio/library.js`. The bridge strips TypeScript types before preview. QuickJS runs the card with time and memory limits and without direct host, DOM or network access. A program must fit in 4,000 characters and the message’s formatting budget. The preview tries up to six controls independently. It can miss errors that require a sequence of actions.

Run `bun studio/build.mjs` after changing the renderer or starters to rebuild `../assets/nova.html` and `../starters.generated.ts`. To make a result selectable, use `user-select="text"` in Contract, `text(value, true)` in a script or `class="selectable"` in HTML. Inputs remain editable.

## Apps Nova builds

With OpenAI's Responses API, Nova can build an app with Exact for a message, and on iOS the message runs it natively. Turn the builder on in `data/agent-provider.json`:

```json
"builder": { "enabled": true }
```

`builder.exact` names the Exact checkout that builds the apps, by default the app's own (`.exact/checkout`), and `builder.model` and `builder.effort` choose the model and reasoning effort, by default `model` and `high`. `AGENT_BUILDER=1` and `AGENT_BUILDER_EXACT` set `enabled` and `exact` for one server.

Nova then calls `make_app` for a game or a tool. Sol writes one Contract program, with TypeScript in `app.ts` where the app needs logic, and `studio/builder.mjs` builds it with the checkout's compiler and `exact-js-bake` until it builds without errors, then saves it in the conversation's `apps`. Each server process builds `exact-js-bake` in the checkout before its first app, which takes a minute or two. On iOS the message's card runs the app as a guest app, in a sandbox with no network or storage. Exact's guest tag, `exact-app_experimental`, is experimental and may change or go away. Elsewhere the card shows the app's title.

To try the builder, run `bun studio/try-builder.mjs "<request>" out.contract`, or start a test server with `bun dev.mjs --memory --port 4401 --provider-file`, which answers with `data/agent-provider.json`'s model instead of Mock GPT.

## Reviewing generated UI

The persistent server keeps UI requests, answers, rejected drafts and preview errors in `data/designs.sqlite`. The Mac bridge records its own requests. For other providers the worker records them. Detection can miss unusual requests. An ordinary suggested reply alone does not count as a design.

Keep this database private. Prompts and responses can contain personal details. The log excludes surrounding messages, voice requests and saved inputs. Each write removes entries older than 30 days and keeps at most 2,000 examples. Use `--memory` to avoid a persistent feedback database with the built-in providers.

Run `bun studio/feedback.mjs` to list examples or `bun studio/feedback.mjs 12` to inspect one. Rate an example with `bun studio/feedback.mjs 12 good "Correct score after undo"` or `bun studio/feedback.mjs 12 bad "Wrong column count"`. The rating is separate from whether generation succeeded.
