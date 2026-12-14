// The offline store in the app's SQLite database (`port.ts`): it keeps what Snapback 6's own in-memory store keeps,
// and a client that synced through it opens again from it with no server

import { Database as Sqlite } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SnapbackClient } from '@expo/snapback6';
import { MemoryOfflinePort, type OfflinePort, type OfflineTx } from '@expo/snapback6/offline';
import { startDev, type DevServerHandle } from '@expo/snapback6/test';
import type { Database } from './app.contract.d.ts';
import { COMPILED_MANIFEST, createServiceApi, createTypedApi } from './backend/generated.ts';
import { seed } from './backend/seed.mjs';
import { ExactPort, portSchema } from './port.ts';

describe('the offline store', () => {
  test('reads, writes, listings, clears and abandoned transactions match Snapback 6\'s in-memory store', async () => {
    const random = generator(7);
    const memory = new MemoryOfflinePort();
    const sqlite = new ExactPort(database().use, 'sam');
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const metaKeys = ['a', 'a/1', 'a/2', 'ab', 'b', 'é', 'é/😀', ''];
    const units = ['u1', 'u2', 'u3'];
    const collections = ['messages', 'chats'];
    const rowKeys = ['k1', 'k2', 'k3', 'k/é', 'k😀'];
    for (let round = 0; round < 300; round++) {
      const steps = Array.from({ length: 1 + Math.floor(random() * 8) }, (): Step => {
        const value = new Uint8Array(Array.from({ length: Math.floor(random() * 4) }, (): number => Math.floor(random() * 256)));
        return [
          { op: 'setMeta', key: pick(metaKeys), value: String(round) },
          { op: 'deleteMeta', key: pick(metaKeys) },
          { op: 'getMeta', key: pick(metaKeys) },
          { op: 'listMetaPrefix', key: pick(['', 'a', 'a/', 'é', 'z']) },
          { op: 'putRow', unit: pick(units), collection: pick(collections), key: pick(rowKeys), value },
          { op: 'putRow', unit: pick(units), collection: pick(collections), key: pick(rowKeys), value },
          { op: 'deleteRow', unit: pick(units), collection: pick(collections), key: pick(rowKeys) },
          { op: 'getRow', unit: pick(units), collection: pick(collections), key: pick(rowKeys) },
          { op: 'clearUnit', unit: pick(units) },
          { op: 'listUnitRows', unit: pick(units) },
        ][Math.floor(random() * 10)]!;
      });
      const abandon = random() < 0.2;
      const [fromMemory, fromSqlite] = [await apply(memory, steps, abandon), await apply(sqlite, steps, abandon)];
      expect([round, fromSqlite]).toEqual([round, fromMemory]);
      expect([round, await everything(sqlite, units)]).toEqual([round, await everything(memory, units)]);
    }
  });
});

describe('a client on the offline store', () => {
  let dev: DevServerHandle;
  const backend = new URL('./backend/', import.meta.url).pathname;

  beforeAll(async () => {
    dev = await startDev({ schema: 'schema.ts', cwd: backend, bin: `${backend}.snapback6/checkout/target/release/snapback6`, manifest: COMPILED_MANIFEST, timeoutMs: 20_000 });
    await seed({ service: dev.serviceApi(createServiceApi), person: id => dev.api(id, createTypedApi) });
  }, 20_000);

  afterAll(async () => {
    await dev?.stop();
  });

  test('syncs its rooms into it, and opens again from it with no server', async () => {
    const store = database();
    const online = new SnapbackClient({ baseUrl: dev.url, manifest: COMPILED_MANIFEST, offlinePort: new ExactPort(store.use, 'sam') });
    await online.open();
    const auth = await online.mintDevPersona('sam');
    await online.sync();
    const synced = createTypedApi(online);
    expect([synced.roots.chats.list().length, synced.read.messages('sam-jordan').length]).toEqual([5, 244]);

    const offline = new SnapbackClient({ baseUrl: 'http://127.0.0.1:1', manifest: COMPILED_MANIFEST, offlinePort: new ExactPort(store.use, 'sam') });
    await offline.open();
    offline.setSession(auth.bearerToken!, auth.accountId!);
    const reopened = createTypedApi(offline);
    expect(reopened.roots.chats.list().map(room => room.rootId).sort()).toEqual(synced.roots.chats.list().map(room => room.rootId).sort());
    expect(reopened.read.messages('sam-jordan').map(m => [m._key, m.body])).toEqual(synced.read.messages('sam-jordan').map(m => [m._key, m.body]));
  }, 20_000);
});

type Step =
  | { op: 'setMeta'; key: string; value: string }
  | { op: 'deleteMeta' | 'getMeta' | 'listMetaPrefix'; key: string }
  | { op: 'putRow'; unit: string; collection: string; key: string; value: Uint8Array }
  | { op: 'deleteRow' | 'getRow'; unit: string; collection: string; key: string }
  | { op: 'clearUnit' | 'listUnitRows'; unit: string };

// What each read in `steps` saw, in one transaction that throws at its end when `abandon` is set
async function apply(port: OfflinePort, steps: Step[], abandon: boolean): Promise<unknown[]> {
  const seen: unknown[] = [];
  const run = (tx: OfflineTx): Promise<void> => steps.reduce(async (before, step): Promise<void> => {
    await before;
    switch (step.op) {
      case 'setMeta': return tx.setMeta(step.key, step.value);
      case 'deleteMeta': return tx.deleteMeta(step.key);
      case 'getMeta': seen.push(await tx.getMeta(step.key)); return;
      case 'listMetaPrefix': seen.push(await tx.listMetaPrefix(step.key)); return;
      case 'putRow': return tx.putRow(step.unit, step.collection, step.key, step.value);
      case 'deleteRow': return tx.deleteRow(step.unit, step.collection, step.key);
      case 'getRow': seen.push(await tx.getRow(step.unit, step.collection, step.key)); return;
      case 'clearUnit': return tx.clearUnit(step.unit);
      case 'listUnitRows': seen.push(await tx.listUnitRows(step.unit)); return;
    }
  }, Promise.resolve());
  await port.transaction(async (tx): Promise<void> => {
    await run(tx);
    if (abandon) {
      throw new Error('abandoned');
    }
  }).catch((e: unknown): void => {
    if (!(e instanceof Error && e.message === 'abandoned')) {
      throw e;
    }
  });
  return seen;
}

// Every key and row the port holds
function everything(port: OfflinePort, units: string[]): Promise<unknown> {
  return port.transaction(async (tx): Promise<unknown> => [await tx.listMetaPrefix(''), ...await Promise.all(units.map((unit): Promise<unknown> => tx.listUnitRows(unit)))]);
}

// Exact's SQLite API over an in-memory database, with the port's tables
function database(): { use: <T>(work: (db: Database) => Promise<T>) => Promise<T> } {
  const db = new Sqlite(':memory:');
  const run = (sql: string, params: unknown[] = []): { changes: number; lastInsertRowid: bigint } => {
    const { changes, lastInsertRowid } = db.query(sql).run(...(params as never[]));
    return { changes, lastInsertRowid: BigInt(lastInsertRowid) };
  };
  const handle = {
    execute: async (sql: string, params?: unknown[]) => run(sql, params),
    query: async (sql: string, params: unknown[] = []) => {
      const statement = db.query(sql);
      return { columns: statement.columnNames, rows: statement.values(...(params as never[])) };
    },
    transaction: async (commands: Array<{ sql: string; params?: unknown[] }>) => db.transaction(() => commands.map(({ sql, params }) => run(sql, params)))(),
    prepare: async () => {
      throw new Error('The port prepares no statements');
    },
    close: async () => {},
  } as unknown as Database;
  for (const { sql } of portSchema) {
    db.run(sql);
  }
  return { use: work => work(handle) };
}

// A repeatable stream of numbers in [0, 1) from `seed` (mulberry32)
function generator(seed: number): () => number {
  let state = seed;
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
