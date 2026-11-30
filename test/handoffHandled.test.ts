/** keepwell handoff: a device remembers the items it handled, so whoever holds the folder cannot put one back. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, handoff, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKv } from '../src/index.js';

type Memory = ReturnType<typeof memorySyncProvider>;
const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const DAY = 86_400_000;
const RECORD = 'sync:memory:handoffhandled';
const bytes = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array) => new TextDecoder().decode(b);
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;

async function setUp() {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const open = (kv: SyncKv, keyStore: ReturnType<typeof memoryKeyStore>) =>
    createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const signIn = async (kv: SyncKv, keyStore: ReturnType<typeof memoryKeyStore>) => {
    const sync = open(kv, keyStore);
    const url = new URL(await sync.signInUrl());
    await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
    return sync;
  };
  const a = await signIn(memoryKv(), memoryKeyStore());
  const bKv = memoryKv();
  const bKeys = memoryKeyStore();
  const b = await signIn(bKv, bKeys);
  await a.setUpAccountKey('Mac');
  const { code } = await b.requestPairing('Phone');
  await a.approvePairing(code);
  assert.equal(await b.checkPairing(), 'paired');
  return { provider, clock, a, b, bKv, bKeys, open };
}

/** Every file of the inbox stream as it is now, which whoever holds the folder can keep and write back later. */
const inboxFiles = (provider: Memory) => [...provider.files].filter(([n]) => n.startsWith('streams/handoff') && n.includes('to')).map(([n, f]) => [n, new Uint8Array(f.bytes), f.modifiedAt] as const);
const putBack = async (provider: Memory, kept: ReturnType<typeof inboxFiles>) => {
  for (const [name, data, at] of kept) await provider.write('t', name, new Uint8Array(data), provider.files.get(name)?.rev ?? null, at);
};

test('an item put back after it was done stays out of the inbox, also after a restart, and the rest still shows', async () => {
  const { provider, clock, a, b, bKv, bKeys, open } = await setUp();
  const ha = handoff(a, { name: 'tabs', now: () => clock.t });
  const hb = handoff(b, { name: 'tabs', now: () => clock.t });
  await ha.send(await b.deviceId(), bytes('handled'));
  await ha.send(await b.deviceId(), bytes('waiting'));
  const kept = inboxFiles(provider);
  assert.equal(kept.length, 2);
  const [first] = (await hb.inbox()).filter((i) => str(i.item) === 'handled');
  assert.ok(first);
  await hb.done([first]);
  assert.equal(inboxFiles(provider).length, 1, 'done removes it from the folder');
  await putBack(provider, kept);
  assert.equal(inboxFiles(provider).length, 2, 'the folder holds it again');
  assert.deepEqual((await hb.inbox()).map((i) => str(i.item)), ['waiting']);
  const restarted = handoff(open(bKv, bKeys), { name: 'tabs', now: () => clock.t });
  assert.deepEqual((await restarted.inbox()).map((i) => str(i.item)), ['waiting'], 'a new start of the app remembers it');
  assert.deepEqual((await handoff(b, { name: 'other', now: () => clock.t }).inbox()).length, 0, 'another name has its own inbox');
});

test('the record lets an item go once it expires, keeps one dated by a clock far ahead, and stays bounded', async () => {
  const { provider, clock, a, b, bKv } = await setUp();
  const bId = await b.deviceId();
  const hb = handoff(b, { name: 'tabs', now: () => clock.t });
  await handoff(a, { name: 'tabs', now: () => clock.t }).send(bId, bytes('now'));
  await handoff(a, { name: 'tabs', now: () => clock.t + 365 * DAY }).send(bId, bytes('ahead'));
  const kept = inboxFiles(provider);
  await hb.done(await hb.inbox());
  const record = () => JSON.parse(bKv.map.get(RECORD) ?? '{}') as { v: number; names: Record<string, Record<string, number>> };
  assert.equal(Object.keys(record().names.tabs ?? {}).length, 2);
  clock.t += 8 * DAY;
  await putBack(provider, kept);
  // The one sent now has run out; the one dated a year ahead still counts as now plus five minutes, and stays done.
  assert.deepEqual(await hb.inbox(), []);
  await handoff(a, { name: 'tabs', now: () => clock.t }).send(bId, bytes('later'));
  await hb.done(await hb.inbox());
  assert.equal(Object.keys(record().names.tabs ?? {}).length, 2, 'the expired entry is let go at the next note');

  const many = Object.fromEntries(Array.from({ length: 2048 }, (_, i) => [`${'d'.repeat(8)}/${i.toString(16).padStart(64, '0')}`, clock.t - i]));
  await bKv.set(RECORD, JSON.stringify({ v: 1, names: { tabs: many } }));
  await handoff(a, { name: 'tabs', now: () => clock.t }).send(bId, bytes('one more'));
  const [item] = await hb.inbox();
  assert.ok(item);
  await hb.done([item]);
  const tabs = record().names.tabs ?? {};
  assert.equal(Object.keys(tabs).length, 2048, 'bounded');
  assert.ok(`${item.chunk.device}/${item.chunk.hash}` in tabs, 'the newest is kept');
  assert.ok(!(`${'d'.repeat(8)}/${(2047).toString(16).padStart(64, '0')}` in tabs), 'the oldest is let go');
});

test('signing out forgets what was handled, a damaged record reads as empty, and a newer one asks for an update', async () => {
  const { clock, a, b, bKv } = await setUp();
  const hb = handoff(b, { name: 'tabs', now: () => clock.t });
  await handoff(a, { name: 'tabs', now: () => clock.t }).send(await b.deviceId(), bytes('x'));
  await hb.done(await hb.inbox());
  assert.ok(bKv.map.get(RECORD));
  await b.signOut();
  assert.equal(bKv.map.get(RECORD), '', 'cleared with the rest of this device state');

  const c = await setUp();
  const hc = handoff(c.b, { name: 'tabs', now: () => c.clock.t });
  await handoff(c.a, { name: 'tabs', now: () => c.clock.t }).send(await c.b.deviceId(), bytes('y'));
  await c.bKv.set(RECORD, 'not json');
  const [item] = await hc.inbox();
  assert.ok(item);
  await c.bKv.set(RECORD, JSON.stringify({ v: 2, names: {} }));
  await assert.rejects(hc.inbox(), isCode('update-needed'));
  await assert.rejects(hc.done([item]), isCode('update-needed'));
  assert.equal(c.bKv.map.get(RECORD), JSON.stringify({ v: 2, names: {} }), 'a newer record is never overwritten');
});
