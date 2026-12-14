// Records, for `coverage.mjs`, each op's outcome code and each server read's name into the file SNAPBACK6_OUTCOMES
// names, one JSON line per call; without it, it changes nothing

import { appendFileSync } from 'node:fs';
import process from 'node:process';
import { ServiceClient, SnapbackClient } from '@expo/snapback6';

const file = process.env.SNAPBACK6_OUTCOMES;

if (file) {
  for (const client of [SnapbackClient.prototype, ServiceClient.prototype] as Array<Record<string, any>>) {
    const callOp = client.callOp;
    client.callOp = async function (this: unknown, req: { opId: number }): Promise<unknown> {
      try {
        const outcome = await callOp.call(this, req);
        write({ op: req.opId, code: outcome.accepted ? 'ACCEPTED' : (outcome.code ?? outcome.status) });
        return outcome;
      } catch (e) {
        write({ op: req.opId, code: (e as { code?: string }).code ?? 'THREW' });
        throw e;
      }
    };
    const queryFn = client.queryFn;
    client.queryFn = function (this: unknown, name: string, ...rest: unknown[]): unknown {
      write({ read: name });
      return queryFn.call(this, name, ...rest);
    };
  }
}

function write(line: Record<string, unknown>): void {
  appendFileSync(file!, `${JSON.stringify(line)}\n`);
}
