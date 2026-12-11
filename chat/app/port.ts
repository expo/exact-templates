// Snapback 6's offline store in the app's SQLite database, one store for each person signed in on this device: the
// `offlinePort` of their `SnapbackClient`. Exact's SQLite commits a batch of statements, with no transaction callback,
// so a transaction here reads through the writes it has staged and commits them in one batch as it ends, or none when
// it throws; transactions run one at a time. Snapback 6 ships no port for Exact (expo/snapback6#7).

import type { OfflinePort, OfflineTx } from '@expo/snapback6/offline';
import type { Database, SQLCommand, SQLValue } from './app.contract.d.ts';

export const portSchema: SQLCommand[] = [
  { sql: 'CREATE TABLE IF NOT EXISTS sb6_meta (owner TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (owner, k)) WITHOUT ROWID' },
  {
    sql: `CREATE TABLE IF NOT EXISTS sb6_rows (owner TEXT NOT NULL, unit_key TEXT NOT NULL, collection TEXT NOT NULL,
      row_key TEXT NOT NULL, val BLOB NOT NULL, PRIMARY KEY (owner, unit_key, collection, row_key)) WITHOUT ROWID`,
  },
];

// Rows a statement writes at most: a sync's first commit writes every row of every room, and few large statements
// keep the batch small in the data module's heap
const rowsPerStatement = 200;

/**
 * The store `owner` keeps in the database `use` opens for each piece of work and closes after it, whose tables
 * `portSchema` makes
 */
export class ExactPort implements OfflinePort {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly use: <T>(work: (db: Database) => Promise<T>) => Promise<T>, private readonly owner: string) {}

  transaction<T>(fn: (tx: OfflineTx) => Promise<T>): Promise<T> {
    const run = this.queue.then((): Promise<T> => this.run(fn));
    this.queue = run.catch((): void => {});
    return run;
  }

  private run<T>(fn: (tx: OfflineTx) => Promise<T>): Promise<T> {
    return this.use((db): Promise<T> => this.within(db, fn));
  }

  private async within<T>(db: Database, fn: (tx: OfflineTx) => Promise<T>): Promise<T> {
    const { owner } = this;
    // What the transaction has written: `null` for a deletion
    const meta = new Map<string, string | null>();
    const rows = new Map<string, Map<string, Uint8Array | null>>();
    const cleared = new Set<string>();
    const unit = (unitKey: string): Map<string, Uint8Array | null> => {
      let staged = rows.get(unitKey);
      if (staged === undefined) {
        staged = new Map();
        rows.set(unitKey, staged);
      }
      return staged;
    };
    const tx: OfflineTx = {
      async getMeta(key) {
        if (meta.has(key)) {
          return meta.get(key)!;
        }
        const found = await db.query('SELECT v FROM sb6_meta WHERE owner = ? AND k = ?', [owner, key]);
        return found.rows.length === 0 ? null : String(found.rows[0]![0]);
      },
      async setMeta(key, value) {
        meta.set(key, value);
      },
      async deleteMeta(key) {
        meta.set(key, null);
      },
      async listMetaPrefix(prefix) {
        // SQLite orders text by its UTF-8 bytes and JavaScript by UTF-16 units, so the prefix is matched here
        const found = await db.query('SELECT k, v FROM sb6_meta WHERE owner = ? AND k >= ?', [owner, prefix]);
        const listed = new Map(found.rows.map(([k, v]): [string, string] => [String(k), String(v)]).filter(([k]): boolean => k.startsWith(prefix)));
        for (const [key, value] of meta) {
          if (key.startsWith(prefix)) {
            if (value === null) {
              listed.delete(key);
            } else {
              listed.set(key, value);
            }
          }
        }
        return [...listed].sort(([a], [b]): number => compare(a, b));
      },
      async getRow(unitKey, collection, rowKey) {
        const staged = rows.get(unitKey)?.get(entry(collection, rowKey));
        if (staged !== undefined) {
          return staged?.slice() ?? null;
        }
        if (cleared.has(unitKey)) {
          return null;
        }
        const found = await db.query('SELECT val FROM sb6_rows WHERE owner = ? AND unit_key = ? AND collection = ? AND row_key = ?', [owner, unitKey, collection, rowKey]);
        return found.rows.length === 0 ? null : bytes(found.rows[0]![0]);
      },
      async putRow(unitKey, collection, rowKey, value) {
        unit(unitKey).set(entry(collection, rowKey), value.slice());
      },
      async deleteRow(unitKey, collection, rowKey) {
        unit(unitKey).set(entry(collection, rowKey), null);
      },
      async clearUnit(unitKey) {
        cleared.add(unitKey);
        rows.delete(unitKey);
      },
      async listUnitRows(unitKey) {
        const listed = new Map<string, Uint8Array>();
        if (!cleared.has(unitKey)) {
          const found = await db.query('SELECT collection, row_key, val FROM sb6_rows WHERE owner = ? AND unit_key = ?', [owner, unitKey]);
          for (const [collection, rowKey, value] of found.rows) {
            listed.set(entry(String(collection), String(rowKey)), bytes(value));
          }
        }
        for (const [key, value] of rows.get(unitKey) ?? []) {
          if (value === null) {
            listed.delete(key);
          } else {
            listed.set(key, value.slice());
          }
        }
        return [...listed]
          .map(([key, value]): [string, string, Uint8Array] => {
            const at = key.indexOf('\0');
            return [key.slice(0, at), key.slice(at + 1), value];
          })
          .sort((a, b): number => compare(a[0], b[0]) || compare(a[1], b[1]));
      },
    };
    const result = await fn(tx);
    const commands: SQLCommand[] = [...cleared].map((unitKey): SQLCommand => ({ sql: 'DELETE FROM sb6_rows WHERE owner = ? AND unit_key = ?', params: [owner, unitKey] }));
    const metaPut = [...meta].filter(([, value]): boolean => value !== null);
    const metaGone = [...meta].filter(([, value]): boolean => value === null);
    commands.push(...inserts('sb6_meta (owner, k, v)', metaPut.map(([key, value]): SQLValue[] => [owner, key, value])));
    commands.push(...metaGone.map(([key]): SQLCommand => ({ sql: 'DELETE FROM sb6_meta WHERE owner = ? AND k = ?', params: [owner, key] })));
    const rowPut: SQLValue[][] = [];
    for (const [unitKey, staged] of rows) {
      for (const [key, value] of staged) {
        const at = key.indexOf('\0');
        const [collection, rowKey] = [key.slice(0, at), key.slice(at + 1)];
        if (value === null) {
          commands.push({ sql: 'DELETE FROM sb6_rows WHERE owner = ? AND unit_key = ? AND collection = ? AND row_key = ?', params: [owner, unitKey, collection, rowKey] });
        } else {
          rowPut.push([owner, unitKey, collection, rowKey, value]);
        }
      }
    }
    commands.push(...inserts('sb6_rows (owner, unit_key, collection, row_key, val)', rowPut));
    if (commands.length > 0) {
      await db.transaction(commands);
    }
    return result;
  }
}

const entry = (collection: string, rowKey: string): string => `${collection}\0${rowKey}`;

// Orders as JavaScript's `<` does, by UTF-16 units, as Snapback 6's own ports list
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function bytes(value: SQLValue | undefined): Uint8Array {
  return value instanceof Uint8Array ? value.slice() : new Uint8Array(0);
}

// `INSERT OR REPLACE` statements for `values`, `rowsPerStatement` rows each
function inserts(into: string, values: SQLValue[][]): SQLCommand[] {
  const commands: SQLCommand[] = [];
  for (let from = 0; from < values.length; from += rowsPerStatement) {
    const some = values.slice(from, from + rowsPerStatement);
    const row = `(${some[0]!.map((): string => '?').join(', ')})`;
    commands.push({ sql: `INSERT OR REPLACE INTO ${into} VALUES ${some.map((): string => row).join(', ')}`, params: some.flat() });
  }
  return commands;
}
