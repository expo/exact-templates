# Chat

Send a message as Sam, switch to Alex to read it and reply, or mention `@nova` in a group. Nova can search the conversation, make a poll, remember a fact or build a game you play in the transcript.

Keywords: chat, messaging, groups, mentions, inbox, transcript, split view, composer, keyboard, reply threads, typing, read receipts, search, offline, SQLite, Snapback, AI agent, streaming, Apple Intelligence, generative UI, voice, games, WebGPU.

![The list of conversations on an iPhone](screenshots/iphone-list.png)
![A conversation on an iPhone](screenshots/iphone-conversation.png)
![The list beside a conversation on an iPad](screenshots/ipad-split.png)

## What it shows, and where

| Try this | Where to look in `app/` |
| --- | --- |
| Scroll back through Jordan’s conversation, search for a message and open it in context. | `loadTranscript` and `searchMessages` in `app.ts`, `windowOf` in `model.ts` |
| Open two panes, resize the window and switch conversations. | `app.contract` handles selection and which rows to show. `modules/apple/Chat.swift` manages iOS sheet placement, the sidebar and the keyboard menu. |
| Long-press a conversation for a preview. A generated card has a short title and a read-only preview. | `preview.ts` and `loadPeek` in `app.ts` |
| Send a message, watch the receipt and swipe left for times. | `composer.contract`, `SendFlight` in `flight.contract` and `MessageRow` in `bubble.contract` |
| Long-press a message and choose Reply. The thread has a separate draft. Tap the backdrop to return. | `openThread`, `sendInThread` and `dismissReply` in `app.contract` |
| In Weekend Plans, type a name or `@` to complete a mention. Add Nova from the conversation menu. | `mentionPeople` in `app.contract`, `Composer` in `composer.contract`, `send` in `app.ts` |
| Open Examples or Memory in Nova’s conversation. Tap the waveform in the empty composer for Voice. | `AgentExamplesSheet`, `AgentMemorySheet`, `AgentVoiceSheet` and `LiveVoiceBar` in `agent.contract` |
| Turn on Ask Before Acting and ask Nova to make a poll. | `AgentApprovalCard` and `PollCard` in `agent.contract`, `awaitApproval` and `decideAgentStep` in `backend/schema.ts` |
| Ask Nova for a scoreboard, change the scoring rule or play four in a row. | `RichContent` in `agent.contract`, `board.ts` and [custom interfaces](app/backend/README.md#custom-interfaces) |
| With the app builder on (`backend/README.md`), ask Nova for a game. On iOS the app it builds runs in its message. | `make_app` in `backend/workers/lib/tools.mjs`, `backend/studio/builder.mjs`, `AppCard` in `agent.contract` |
| Tap Arcade and steer through a 3D course. | `backend/arcade.mjs` builds the course. `gpu/src/game.rs`, `scene.rs` and `world.wgsl` handle play, geometry and lighting. |

## Files

`app.contract` owns navigation, selection and the composer. `types.contract` describes the data it reads from `app.ts`. The data module uses one Snapback client per signed-in person. `port.ts` stores the local copy in `app:/data/chat.db`. You can read synced messages offline. Queued sends resume on reconnect.

`model.ts` groups messages and calculates the transcript window. The list follows the end while you read the newest messages. Opening a thinking disclosure pauses that behavior so the tapped row stays in place.

`blocks.ts` parses Nova’s answer on both the server and the device. A draft and its saved reply use the same row key. Text streams directly into the transcript. A standalone card appears once its controls can save changes. Copy, Read, Like and an optional next step share a footer. Tapping a suggestion sends its label.

On iOS and macOS, the microphone uses on-device US English dictation. Download English if prompted. Tap the arrow to send, the pencil to edit your words in the composer or the trash can to discard them. Turn on **Hands-Free** before speaking to send after a pause and listen again after Nova finishes reading the reply.

An iPhone can also [talk to Nova over WebRTC](app/backend/README.md#live-voice-on-ios) when the server has a Realtime key. The call controls stay below the conversation so you can use a card while talking. Try asking for a game of four in a row, then make a move.

## Adapt

- Change the sample people, group and history in `backend/seed.mjs`. Back up any development data first.
- Adjust `viewing`, `loadMore` and `kept` in `model.ts` together with `reach-margin` in `app.contract`. Keep enough rows for both margins, the visible screen and another page. Otherwise loading one edge can immediately trigger the other.
- For a different model, see [the server guide](app/backend/README.md#use-apple-intelligence-on-a-mac). The default mock gives the same answers on repeated test runs.
- Keep the course formats in `blocks.ts` and `Course::read` compatible with saved games.

## Verified

At the [pinned Exact commit](exact.json), the generated app’s Chat suite passes on web and macOS. On the folded iOS 27.1 Duo simulator it passes but for two thread tests, which tap the thread before it settles above the keyboard (`QUEUE.md`). The two-person test covers typing, delivery, previews and read receipts. On the unfolded simulator, the Mac model produced a bill calculator and a French grammar explanation with a suggested exercise. The suggestion survived reopening the conversation and sent its visible text. The voice tests use simulated speech and Realtime events. Live calls, interruption timing and camera capture need a device and a server with a Realtime key.

## Needs

Create a project from the repository root. The server setup builds the pinned Snapback SDK and links it into the app.

```sh
bun new.mjs chat ../my-chat --name "My Chat" --bundle-id com.example.chat
cd ../my-chat
(cd backend && bun snapback6.mjs && bun run codegen)
for module in device media-capture recording speech-recognition speech-synthesis; do
  bun exact.mjs add "$module"
done
bun exact.mjs web-build
```

Run `bun dev.mjs --memory` from the generated app’s `backend/` directory for tests. Keep that server running while you run `bun exact.mjs test web`, `bun exact.mjs test macos` or `bun exact.mjs test ios` in the app directory. The tests reset the server. The iOS runner reads its address from the web build.

The app also has `bun test`, `bun two-people.e2e.mjs`, `bun selection.e2e.mjs` and `bun exact.mjs test rust`. Build once before running the Rust tests. Arcade needs a GPU surface and WebGPU on the web.

## Limits

- Development personas share a server. Use sample data. Production sign-in and hosting are outside this template.
- The conversation list retains every loaded row. Only the transcript is virtualized.
- Very large text can clip names or push controls off the web viewport. The timestamp gesture is enabled on iOS only.
- Simulator checks do not establish frame timing or behavior after a physical Duo sleeps and folds. Hardware and floating keyboards still need testing.

See [open work](QUEUE.md) for the remaining checks.
