// What every backend test file shares: one `snapback6 dev` of the pinned Snapback 6 per file, emptied before each
// test, and the few helpers the tests write their setups with. Run `bun run codegen` after changing `schema.ts`.

import { afterAll, beforeAll, beforeEach } from 'bun:test';
import { startDev, type DevServerHandle } from '@expo/snapback6/test';
import type { ServiceClient } from '@expo/snapback6';
import { COMPILED_MANIFEST, createServiceApi, createTypedApi, orThrow, partitions } from '../generated';

export type Api = ReturnType<typeof createTypedApi>;
export type ServiceApi = ReturnType<typeof createServiceApi>;
export type Harness = { dev: DevServerHandle; service: ServiceApi };

const backend = new URL('..', import.meta.url).pathname;
const STARTUP_MS = 20_000;

/** Starts the file's server before its tests and empties it before each one */
export function useDev(): Harness {
  const harness = {} as Harness;
  // Wait as long for the server to start as `startDev` does (its `timeoutMs`), not bun's 5 s for a hook, which a
  // loaded machine overruns
  beforeAll(async () => {
    harness.dev = await startDev({ schema: 'schema.ts', cwd: backend, bin: `${backend}.snapback6/checkout/target/release/snapback6`, manifest: COMPILED_MANIFEST, timeoutMs: STARTUP_MS });
    harness.service = harness.dev.serviceApi(createServiceApi);
  }, STARTUP_MS);
  beforeEach(async () => {
    await harness.dev.reset();
  });
  afterAll(async () => {
    await harness.dev?.stop();
  });
  return harness;
}

/** A device signed in as each of `names` */
export function people(harness: Harness, ...names: string[]): Promise<Api[]> {
  return Promise.all(names.map(name => harness.dev.api(name, createTypedApi)));
}

/**
 * A conversation the service starts with `owner` and the first of `others`; the owner grants the rest, as only a
 * room's owner or admins may (the service grants only in rooms it owns itself)
 */
export async function chat(harness: Harness, id: string, kind: 'direct' | 'group', owner: string, ...others: string[]): Promise<string> {
  orThrow(await harness.service.ops.startChat(id, { kind, owner, other: others[0] ?? null }));
  if (others.length > 1) {
    const [byOwner] = await people(harness, owner);
    for (const account of others.slice(1)) {
      orThrow(await byOwner!.roots.chats.grant(id, account, 'member'));
    }
  }
  return id;
}

/** A text to send, with the agent not asked and no link */
export function text(key: string, body: string): { key: string; body: string; askAgent: boolean; hasLink: boolean } {
  return { key, body, askAgent: false, hasLink: false };
}

/** The person's device once it has synced the conversation, to read it with `api.read` */
export async function synced(api: Api, chat: string): Promise<Api> {
  api.client.attachPartition(partitions.chats(chat));
  await api.client.sync();
  return api;
}

/** Values in the order they are pushed; `next` waits for the next one, up to 3 s, within bun's 5 s for a test */
export function events<T>(): { push(value: T): void; next(what: string): Promise<T> } {
  const queued: T[] = [];
  const waiting: Array<(value: T) => void> = [];
  return {
    push(value) {
      const take = waiting.shift();
      if (take) {
        take(value);
      } else {
        queued.push(value);
      }
    },
    next(what) {
      if (queued.length > 0) {
        return Promise.resolve(queued.shift()!);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Waited 3 s for ${what}`)), 3_000);
        waiting.push(value => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    },
  };
}

export type Fault = { when?: (args: unknown[]) => boolean; refuse?: string; before?: Array<() => Promise<void>>; after?: Array<() => Promise<void>> };

/**
 * The dev server's service client, but with the ops `ops` names (those whose arguments `when` matches) refused with a
 * code, or with something done just before or after them (each of `before` and `after` once, in turn); with the reads
 * `reads` names answered by it instead of the server; and with each effect's lease lost when `lease` aborts
 */
export function faulty(harness: Harness, { ops = {}, reads = {}, lease }: { ops?: Record<string, Fault>; reads?: Record<string, (params: Record<string, unknown>) => unknown>; lease?: AbortSignal }): ServiceClient {
  const service = harness.dev.service;
  const names = new Map(Object.values(COMPILED_MANIFEST.operations).map(op => [op.op_id, op.name]));
  return new Proxy(service, {
    get(target, property) {
      if (property === 'callOp') {
        return async (req: { opId: number; args: Array<{ value?: unknown }> }): Promise<unknown> => {
          const named = ops[names.get(req.opId)!];
          const fault = named && (named.when?.(req.args.map(arg => arg.value)) ?? true) ? named : undefined;
          if (fault?.refuse) {
            return { accepted: false, status: 'refused', code: fault.refuse };
          }
          await fault?.before?.shift()?.();
          const outcome = await target.callOp(req as never);
          await fault?.after?.shift()?.();
          return outcome;
        };
      }
      if (property === 'queryFn') {
        return (name: string, params: Record<string, unknown>, ...rest: unknown[]): unknown =>
          reads[name] ? Promise.resolve(reads[name]!(params)) : target.queryFn(name, params as never, ...(rest as []));
      }
      if (property === 'watchEffects' && lease) {
        return (handler: (effect: unknown, ctx: { signal: AbortSignal }) => unknown, opts: unknown) =>
          target.watchEffects((effect, ctx) => handler(effect, { ...ctx, signal: AbortSignal.any([ctx.signal, lease]) }), opts as never);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
