# Templates

Each entry is a whole Exact app to start from. Its folder's `TEMPLATE.md` says what it shows and where, with screenshots; `bun new.mjs <name> <path> --name <name> --bundle-id <id>` makes an app from it.

## chat

A chat app: a list of conversations, a transcript that follows its newest message, and a composer on the keyboard. Conversations, real-time typing, read receipts, groups, and agentic chat (`@nova` with a local Mock GPT API server, thinking states, coalesced streaming, 20 generative UI primitives, a 12-example Agentic UI gallery, Context & Ibex security inspector, and native Voice Mode) run on a Snapback 6 server (`chat/app/backend/`), which each person's client keeps on the device in SQLite, answering from it at once and offline and sending what was queued when the server is back.

Keywords: chat, messaging, messenger, conversation, inbox, thread, transcript, bubbles, composer, keyboard, typing indicator, read receipt, reply, context menu, peek, popover, Liquid Glass, split view, sidebar, drafts, local persistence, SQLite, paged list, launch speed, server, backend, Snapback, real time, agentic chat, AI agent, tool calling, streaming, thinking states, rich content, voice mode, mock GPT, human approval.

Hosts verified: web; iOS 27 on iPhone and the closed iPhone Duo. Built on Exact's main at `1fe690b458` (`chat/exact.json`).

## landmarks

A gallery of the world's landmarks, ported from Apple's sample "Landmarks: Building an app with Liquid Glass": a sidebar of Landmarks, Map and Collections, a landmark's page with an Info inspector, and collections to make and edit. Its photos come from Apple: `scripts/fetch-images.sh` fetches them, and every build runs it first (`before_build`).

Keywords: landmarks, places, travel, gallery, photos, featured hero, background extension, map, MapKit, collections, favorites, sidebar, split view, inspector, segmented control, cards in a row that scrolls sideways, grid, long-press menu, share, badges, edit mode, Liquid Glass, foldable, iPhone Duo, port of an Apple sample.

Hosts verified: web, and iOS 27.1 on the iPhone Duo, open and closed; on macOS all but four tests pass (see `TEMPLATE.md`). Built on Exact `023b9130ab` (`landmarks/exact.json`).

## softwear

A clothing store with a searchable catalogue, product photos and pinch zoom, inventory-aware bag, promo codes, checkout and accounts. A Bun and SQLite demo API serves the web and installed apps.

Keywords: store, shop, shopping, ecommerce, clothing, apparel, catalogue, catalog, product, inventory, stock, size, colour, filters, search, bag, cart, checkout, promo code, account, orders, favorites, photo gallery, pinch zoom, native module, REST, SQLite, server rendering, tabs.

Hosts tested: web (28 UI tests pass; full verification has findings listed in `softwear/TEMPLATE.md`). Built on Exact `1cbce180d4` (`softwear/exact.json`).
