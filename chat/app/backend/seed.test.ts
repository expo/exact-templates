// The chat's seed (`seed.mjs`) written to a `snapback6 dev` of the pinned Snapback 6 through its ops, as each person
// then sees it

import { describe, expect, test } from 'bun:test';
import { createTypedApi, partitions } from './generated';
import { AGENT } from './schema';
import { DIRECT, seed } from './seed.mjs';
import { people, synced, useDev } from './test/dev';

const harness = useDev();

describe('the seed', () => {
  test('gives each person their conversations, messages, receipts and reactions, and Sam Nova\'s welcome', async () => {
    await seed({ service: harness.service, person: id => harness.dev.api(id, createTypedApi) });
    const [sam, alex, priya, jordan] = await people(harness, 'sam', 'alex', 'priya', 'jordan');
    sam!.client.attachPartition(partitions.directory());
    await Promise.all([sam!.client.sync(), alex!.client.sync()]);

    expect(sam!.roots.chats.list().map(room => room.rootId).sort()).toEqual(['nova-sam', 'sam-alex', 'sam-jordan', 'sam-priya', 'weekend']);
    expect(alex!.roots.chats.list().map(room => [room.rootId, room.role]).sort()).toEqual([['alex-jordan', 'Owner'], ['alex-priya', 'Owner'], ['sam-alex', 'Member'], ['weekend', 'Member']]);
    expect(sam!.read.profiles().map(p => [p._key, p.handle, p.is_agent, p.email ?? null]).sort()).toEqual([['alex', 'alex', false, 'alex.morgan@mail.example'], ['jordan', 'jordan', false, 'jordan.lee@mail.example'], ['priya', 'priya', false, 'priya.shah@mail.example'], ['sam', 'sam', false, 'sam.rivera@mail.example'], [AGENT, 'nova', true, 'nova@agent.example']].sort());

    // Reads return rows in key order; a transcript is in the order sent
    const sent = (api: typeof sam, chat: string) => api!.read.messages(chat).sort((a, b) => a.ordinal - b.ordinal);
    const transcript = (api: typeof sam, chat: string): Array<[string, number, string, string]> => sent(api, chat).map(m => [m._key, m.ordinal, m.sender, m.body ?? '']);
    for (const chat of ['sam-alex', 'sam-jordan', 'weekend', 'nova-sam']) {
      await synced(sam!, chat);
    }
    const jordanChat = transcript(sam, 'sam-jordan');
    expect([jordanChat.length, jordanChat.at(-1)]).toEqual([DIRECT.jordan.history! + 4, ['seed-4', 244, 'jordan', 'Perfect, see you then!']]);
    const times = sent(sam, 'sam-jordan').map(m => m.at);
    expect([times.every((t, i) => i === 0 || t > times[i - 1]!), Date.now() - times.at(-1)! >= (DIRECT.jordan.ago - 75) * 1000]).toEqual([true, true]);
    expect(transcript(sam, 'sam-alex').at(-1)).toEqual(['seed-12', 12, 'sam', 'See you there 🙂']);

    const group = sent(sam, 'weekend');
    expect(group.map(m => [m.sender, m.mentions ?? []])).toEqual([['priya', []], ['alex', []], ['sam', ['priya']], ['priya', []]]);
    expect(sam!.read.reactions('weekend').map(r => [r.message, r.account, r.kind])).toEqual([['seed-4', 'alex', 'love']]);
    expect(sam!.read.memberStates('weekend').map(s => [s._key, s.delivered_ordinal, s.seen_ordinal]).sort()).toEqual([['alex', 4, 4], ['priya', 4, 3], ['sam', 4, 4]]);
    expect(sam!.read.memberStates('sam-jordan').map(s => [s._key, s.seen_ordinal]).sort()).toEqual([['jordan', 244], ['sam', 244]]);

    const [welcome] = sam!.read.messages('nova-sam');
    expect([welcome!.sender, JSON.parse(welcome!.formatting!).blocks.map((b: { kind: string }) => b.kind)]).toEqual([AGENT, ['heading', 'paragraph', 'list', 'callout']]);
    expect(sam!.read.agentConfig('nova-sam').map(c => c.mode)).toEqual(['always']);

    for (const [api, chats] of [[priya, ['weekend']], [jordan, ['sam-jordan']]] as const) {
      api!.client.attachPartition(partitions.personal(api!.client.accountId!));
      for (const chat of chats) {
        await synced(api!, chat);
      }
    }
    expect(priya!.read.chatSettings().map(s => [s._key, s.read_through])).toEqual([['sam-priya', 4], ['weekend', 3]]);
    expect(await seed({ service: harness.service, person: id => harness.dev.api(id, createTypedApi) }).catch((e: Error) => e.message)).toContain('Seed only an empty server.');
  });
});
