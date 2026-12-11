// What the backend's workers share: watching effects and reporting how each settled, and running as a process

import process from 'node:process';
import { ServiceClient } from '@expo/snapback6';

/**
 * Hands each effect of `opTags` to `handle`, whose result names how it settled; `onSettled(effect, outcome, error?)`
 * hears it, with `failed` and the error when `handle` throws, and the effect is retried as `watchEffects` retries. An
 * outcome in `acked` is one whose op acked the effect in its own commit, so it is not acked again.
 */
export function watch(service, { opTags, acked = [], onSettled = () => {}, ...options }, handle) {
  return service.watchEffects(async (effect, ctx) => {
    let outcome;
    try {
      outcome = await handle(effect, ctx);
    } catch (e) {
      onSettled(effect, 'failed', e);
      throw e;
    }
    onSettled(effect, outcome);
    return acked.includes(outcome) ? { acked: true } : undefined;
  }, { opTags, ...options });
}

/** Logs a worker's error with the effect it was handling */
export function logError(name) {
  return (e, effect) => {
    console.error(`${name}: ${effect ? `${effect.opTag} ${effect.dedupeKey}: ` : ''}${e instanceof Error ? e.stack ?? e.message : e}`);
  };
}

/**
 * Runs a worker as a process: `start(service)` against the server at `SNAPBACK6_URL` with `SNAPBACK6_SERVICE_TOKEN`,
 * stopped on SIGTERM or SIGINT once the effects in hand have settled
 */
export function runFromEnvironment(name, start) {
  const serviceToken = process.env.SNAPBACK6_SERVICE_TOKEN;
  if (!serviceToken) {
    console.error(`${name}: SNAPBACK6_SERVICE_TOKEN is not set. Start the server with --service-token and pass the same token here.`);
    process.exit(1);
  }
  const worker = start(new ServiceClient({ baseUrl: process.env.SNAPBACK6_URL ?? 'http://127.0.0.1:4400', serviceToken }));
  const stop = () => void worker.stop().then(() => process.exit(0));
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
