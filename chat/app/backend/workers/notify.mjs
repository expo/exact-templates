// Notifies a conversation's other members of each message (`chat.notify`). With no push provider connected, it appends
// the notifications to `data/notifications.jsonl` in `projectDir`. A provider connected here takes each line's
// `idempotencyKey`, the effect's, so that an effect redelivered after a crash does not alert anyone twice.
//
//   SNAPBACK6_URL=http://127.0.0.1:4400 SNAPBACK6_SERVICE_TOKEN=… bun workers/notify.mjs

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { EFFECTS, partitions } from '../generated.ts';
import { logError, runFromEnvironment, watch } from './lib/service.mjs';

/**
 * Starts notifying; `onSettled(effect, outcome, error?)` hears `notified` (with whom in `data/notifications.jsonl`),
 * `gone` (the message no longer exists) or `failed`
 */
export function startNotify({ service, projectDir, waitMs = 15_000, onSettled, onError = logError('notify') }) {
  const log = resolve(projectDir, 'data', 'notifications.jsonl');
  return watch(service, { opTags: [EFFECTS.CHAT_NOTIFY], onSettled, waitMs, onError }, async effect => {
    const { chat, key } = effect.payload;
    const [{ data }, members] = await Promise.all([
      service.queryFn('messageText', { partition: `root:chats:${chat}`, key }),
      service.getMembers(partitions.chats(chat)),
    ]);
    if (!data?.row) {
      return 'gone';
    }
    const { sender, body, mentions } = data.row;
    const lines = members
      .filter(member => member.accountId !== sender)
      .map(member => JSON.stringify({ to: member.accountId, from: sender, chat, key, body: body ?? '', mentioned: (mentions ?? []).includes(member.accountId), idempotencyKey: effect.idempotencyKey }));
    if (lines.length > 0) {
      await mkdir(dirname(log), { recursive: true });
      await appendFile(log, `${lines.join('\n')}\n`);
    }
    return 'notified';
  });
}

if (import.meta.main) {
  runFromEnvironment('notify', service => startNotify({ service, projectDir: resolve(import.meta.dirname, '..') }));
}
