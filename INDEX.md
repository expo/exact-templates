# Templates

Each entry is a whole Exact app to start from. Its folder's `TEMPLATE.md` says what it shows and where, with screenshots; `bun new.mjs <name> <path> --name <name> --bundle-id <id>` makes an app from it.

## chat

[Chat](chat/TEMPLATE.md) combines direct messages, group conversations and an assistant called Nova. The app keeps a local SQLite copy and sends queued messages when it reconnects to the Snapback 6 server. Nova can stream a reply, ask for approval or build an interactive card.

Keywords: chat, messaging, transcript, split view, keyboard, composer, gestures, replies, mentions, typing, receipts, offline, SQLite, Snapback, AI agent, streaming, generative UI, Apple Intelligence, voice, games, WebGPU.

Verified on web, macOS and the folded iOS 27.1 Duo simulator. [Exact version](chat/exact.json).

## landmarks

A gallery of the world's landmarks, ported from Apple's sample "Landmarks: Building an app with Liquid Glass": a sidebar of Landmarks, Map and Collections, a landmark's page with an Info inspector, and collections to make and edit. Its photos come from Apple: `scripts/fetch-images.sh` fetches them, and every build runs it first (`before_build`).

Keywords: landmarks, places, travel, gallery, photos, featured hero, background extension, map, MapKit, collections, favorites, sidebar, split view, inspector, segmented control, cards in a row that scrolls sideways, grid, long-press menu, share, badges, edit mode, Liquid Glass, foldable, iPhone Duo, port of an Apple sample.

Hosts verified: web, and iOS 27.1 on the iPhone Duo, open and closed; on macOS all but four tests pass (see `TEMPLATE.md`). Built on Exact `023b9130ab` (`landmarks/exact.json`).

## softwear

A clothing store with a searchable catalogue, product photos and pinch zoom, inventory-aware bag, promo codes, checkout and accounts. A Bun and SQLite demo API serves the web and installed apps.

Keywords: store, shop, shopping, ecommerce, clothing, apparel, catalogue, catalog, product, inventory, stock, size, colour, filters, search, bag, cart, checkout, promo code, account, orders, favorites, photo gallery, pinch zoom, native module, REST, SQLite, server rendering, tabs.

Hosts tested: web (28 UI tests pass; full verification has findings listed in `softwear/TEMPLATE.md`). Built on Exact `1cbce180d4` (`softwear/exact.json`).
