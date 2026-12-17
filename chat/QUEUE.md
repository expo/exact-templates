# Chat work queue

## Reproduce on a device

- Lock the Duo on each display, fold it while asleep and return unfolded with the list visible. Compare the transcript’s left edge with the composer. Check whether the sidebar title collapses on return or during a foreground fold.
- If a pane stops scrolling, record which gestures still work before tapping anything. Compare Chat and Landmarks. Check the scroll view’s pan recognizer, hit testing and keyboard dismissal.
- On a 120 Hz device, profile steady scrolling separately from loading an older page. Check how often the scroll callback must build visible rows and how much time Exact spends applying batches and retiring offscreen rows. Use `--timing platform` for flings. The frozen clock can report zero velocity.
- Check the 30,000-message conversation for black rows in dark mode. Measure how many views and layers a visible message needs.
- Exercise Return, rapid sends, keyboard dismissal and cancelling a drag halfway through. Check the composer with hardware and floating keyboards, and above the home indicator on older iOS versions.
- Run the full suite on the open Duo, iPhone 18 Pro and iPad. Refresh the screenshots.

## Conversation UI

- **Two iOS thread tests tap before the thread settles above the keyboard** (2026-12-16). `a reply written in its thread quotes the thread's first message…` and `a non-tailed balloon replies from its menu…` tap `thread-rows` right after Reply. Under the test clock the composer is already above the keyboard while the thread's list still spans the screen, so the composer covers the list's middle and the tap is refused, even after `clock settle`. Driven step by step, the list ends at the composer's top and the thread shows above it. They fail the same way on Exact `f9a123e2a7` with this branch's composer changes (Voice, the live call in the field), so those made the difference. Find what the list's height waits on under the test clock, or tap a point the composer never covers.
- **Join each app card's app in the data module** (2026-12-16). `AppCard` in `agent.contract` finds its app with `agentApps.filter`, so each update walks every shown row times every app in the conversation, and Exact warns (`lower-row-lookup`). With a handful of apps per conversation it costs little; giving a card's block its app where the transcript's source reads its messages would remove the walk.
- **The transcript's offset holds still while Nova adds to it** (2026-12-15, reported on the phone). After a send, when Nova's reply arrives, or when its text, cards and a built app grow, the transcript can slide up and down. Several decisions move the offset: `following` (`heldEnd`, `endKey`), `revealedRow`, the `scrollIntoView` calls in `sendText`, `handOff` and `revealFound`, the send's flight, Exact's own scroll anchoring, and inset changes (the keyboard, `barResized`). Record, per frame on the phone, the content height, insets, offset and which decision moved it; read the cause from that; then make the offset one function of content, insets and where the reader is. Exact's branch `ide/scroll-pan-trace` keeps a pan admission trace from earlier probes.

- Mark a conversation read only while the app is in front. Check launch selection on a portrait iPad and the first frame after reopening a conversation outside the first page.
- Keep the tapped row steady when a disclosure changes height. Check hit testing during a deletion or a send that scrolls the list. A swipe can reach a neighboring row while rows are moving.
- Check the row highlight, menu position, avatar alignment and preview width while scrolling or rotating with a preview open. Cover committing a preview through the platform gesture.
- Check the largest text sizes on web and iOS, especially names, contact actions, Cancel and Send. Fit wrapped bubbles to the longest line and check the one-pixel height difference at fractional scales.
- Refine the selection toolbar, sidebar search and message search results. Show progress for sends that stall. Check gestures for timestamps and dismissing the keyboard on macOS, web and Android.
- Animate the height change when an approval appears or the field clears. Check interactive dismissal and the composer’s position when a field grows.

## Messaging and Nova

- Retry a failed run against its original message without sending the question again.
- Check live voice on an iPhone against a server with a Realtime key. Interrupt Nova, play four in a row while talking, decline a camera request and confirm a single photo. Verify audio routing with headphones and the speaker.
- Add membership changes, media attachments, voice recordings, editing, unsending and a reaction picker. Show link previews, scheduled sends, pinned and muted chats, unread state and recently deleted conversations.
- Replace development personas with sign-in before hosting a shared server. Move to a released Snapback SDK once it supports draft streams.

## Test infrastructure and Exact

- Isolate the web verifier’s large-text run from the Chat suite. Both reset the server. For now, run `bun exact.mjs test web` on a dedicated memory server.
- Teach the iOS runner to read the backend origin from its own build and let `fresh` restore Snapback 6 snapshots directly. Until then, build web first and keep the reset adapter in `backend/dev.mjs`.
- Check the split layout and native menus on Exact’s main branch before moving the pin. Verify painted-host previews and Android header actions.
- Check that recycled rows report visibility correctly, the first screen can use kept answers and a smooth reveal finishes when the target row is shorter than estimated.
- On iOS, when `openVoice` blurs the composer and opens the Voice sheet, the keyboard goes down but the field’s `blur` event never reaches the app. Find out whether every programmatic blur loses its event or only one followed by `showModal`, and report it to Exact with a minimal example. Until then, `openVoice` calls `keysEnded()` itself.
- Keep runtime-only failures separate from Chat regressions. Recheck nested links, external displays, interactive cancellation at zero progress, the sidebar’s initial layout and keyboard focus with minimal platform examples.
