/** Removing for good and tidying never leave bytes behind with no record to find them by, and a save is never lost to a remove. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { box, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { Sync, SyncKeyStore, SyncKv, SyncProvider } from '../src/index.js';

const DAY = 86_400_000;
const T0 = 1_800_000_000_000;
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;

function hooked(inner: SyncProvider, hook: (op: string, name: string | undefined, phase: 'before' | 'after') => Promise<void> | void): SyncProvider {
  const p = Object.create(inner) as SyncProvider;
  for (const op of ['read', 'write', 'remove', 'list'] as const) {
    (p as unknown as Record<string, unknown>)[op] = async (token: string, ...args: unknown[]) => {
      const name = typeof args[0] === 'string' ? args[0] : undefined;
      await hook(op, name, 'before');
      const out = await (inner[op] as (...a: unknown[]) => Promise<unknown>).call(inner, token, ...args);
      await hook(op, name, 'after');
      return out;
    };
  }
  return p;
}
async function signedIn(provider: SyncProvider, clock: { t: number }, keyStore: SyncKeyStore = memoryKeyStore()): Promise<Sync> {
  const sync = createSync({ provider, kv: memoryKv(), keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}
async function two(provider: SyncProvider, providerB: SyncProvider = provider) {
  const clock = { t: T0 };
  const a = await signedIn(provider, clock);
  await a.setUpAccountKey('Mac');
  const b = await signedIn(providerB, clock);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  assert.equal(await b.checkPairing(), 'paired');
  return { clock, a, b };
}
const big = () => new Uint8Array(200_000).map((_, i) => i % 251);
const stored = (mem: ReturnType<typeof memorySyncProvider>, prefix: string) => [...mem.files.keys()].filter((n) => n.startsWith(prefix));
const idsWithBytes = (mem: ReturnType<typeof memorySyncProvider>) => new Set(stored(mem, 'files/').map((k) => k.split('/')[1]));

/** A save stopped part way by the writer going away, as the app closing does: chunks stored, no index, nothing recording the version. */
async function abandonedSave(sync: Sync, name: string) {
  const entry = (await sync.filesList().list()).entries.find((e) => e.name === name);
  assert.ok(entry?.fileKey);
  await abandonedSaveOf(sync, entry.id, entry.fileKey);
  return entry;
}
async function abandonedSaveOf(sync: Sync, id: string, key: Uint8Array) {
  const stop = new AbortController();
  await assert.rejects(sync.saveFileVersion(id, key, big().reverse(), { signal: stop.signal, onProgress: () => stop.abort() }));
}

test('a box save stopped by its own signal leaves nothing behind, so remove for good works at once', async () => {
  const mem = memorySyncProvider();
  const { a } = await two(mem);
  const files = box(a);
  await files.save('trip.jpg', big());
  const before = stored(mem, 'files/').length;
  const stop = new AbortController();
  await assert.rejects(files.save('trip.jpg', big().reverse(), { signal: stop.signal, onProgress: () => stop.abort() }));
  assert.equal(stored(mem, 'files/').length, before, 'the stopped save removed what it had stored');
  assert.equal((await files.open('trip.jpg')).length, 200_000);
  await files.remove('trip.jpg', { forever: true });
  assert.deepEqual(await files.list(), []);
  assert.deepEqual(stored(mem, 'files/'), []);
  assert.deepEqual(stored(mem, 'files-list/'), []);
});

test('a version nothing lists keeps a file until it is a day old; remove for good keeps the name and says so until then', async () => {
  const mem = memorySyncProvider();
  const { a, clock } = await two(mem);
  const files = box(a);
  await files.save('trip.jpg', big());
  await abandonedSave(a, 'trip.jpg');
  await assert.rejects(files.remove('trip.jpg', { forever: true }), /does not list yet/);
  assert.deepEqual((await files.list()).map((f) => f.name), ['trip.jpg'], 'the name stays, so the removal can be asked again');
  assert.ok(stored(mem, 'files/').length > 0);
  clock.t += 2 * DAY;
  await files.remove('trip.jpg', { forever: true });
  assert.deepEqual(stored(mem, 'files/'), []);
  assert.deepEqual(stored(mem, 'files-list/'), []);
});

test('remove for good that stopped after the bytes went leaves the record in the bin, and tidy finishes it', async () => {
  const mem = memorySyncProvider();
  let down = false;
  const flaky = hooked(mem, (op, name, phase) => {
    if (down && phase === 'before' && op === 'remove' && name?.startsWith('files-list/')) throw new TypeError('fetch failed');
  });
  const { a, clock } = await two(flaky);
  const files = box(a);
  await files.save('a.txt', 'one');
  down = true;
  await assert.rejects(files.remove('a.txt', { forever: true }), /fetch failed/);
  down = false;
  assert.deepEqual(stored(mem, 'files/'), []);
  assert.equal(stored(mem, 'files-list/').length, 1, 'the record is kept');
  // Asking again by name finds nothing; the record is in the bin and goes with the next tidy.
  clock.t += 31 * DAY;
  assert.equal(await files.tidy(), 1);
  assert.deepEqual(stored(mem, 'files-list/'), []);
});

test('remove for good that stopped before the bytes went keeps the name, and can be asked again', async () => {
  const mem = memorySyncProvider();
  let down = false;
  const flaky = hooked(mem, (op, name, phase) => {
    if (down && phase === 'before' && op === 'remove' && name?.startsWith('files/')) throw new TypeError('fetch failed');
  });
  const { a } = await two(flaky);
  const files = box(a);
  await files.save('a.txt', 'one');
  down = true;
  await assert.rejects(files.remove('a.txt', { forever: true }), /fetch failed/);
  down = false;
  assert.deepEqual((await files.list()).map((f) => f.name), ['a.txt']);
  await files.remove('a.txt', { forever: true });
  assert.deepEqual(stored(mem, 'files/'), []);
  assert.deepEqual(stored(mem, 'files-list/'), []);
});

test('tidy carries on past a file it cannot remove yet, keeps that file findable, and takes it on a later call', async () => {
  const mem = memorySyncProvider();
  const { a, clock } = await two(mem);
  const files = box(a);
  for (const n of ['a.bin', 'b.bin', 'c.bin']) await files.save(n, big());
  const first = (await a.filesList().list()).entries.find((e) => e.name === 'a.bin');
  assert.ok(first?.fileKey);
  for (const n of ['a.bin', 'b.bin', 'c.bin']) await files.remove(n);
  clock.t += 31 * DAY;
  await abandonedSaveOf(a, first.id, first.fileKey);
  await assert.rejects(files.tidy(), /does not list yet/);
  assert.deepEqual([...idsWithBytes(mem)], [first.id], 'the other two are gone, bytes and records');
  assert.deepEqual(stored(mem, 'files-list/'), [`files-list/${first.id}`], 'the stuck one keeps its record, which holds its key');
  clock.t += 2 * DAY;
  assert.equal(await files.tidy(), 1);
  assert.equal(idsWithBytes(mem).size, 0);
  assert.equal(stored(mem, 'files-list/').length, 0);
});

test('tidy that goes offline after it started leaves every record, and a later tidy removes all the bytes', async () => {
  const mem = memorySyncProvider();
  let offline = false;
  const flaky = hooked(mem, (_op, name, phase) => {
    if (offline && phase === 'before' && name?.startsWith('files/')) throw new TypeError('fetch failed');
  });
  const { a, clock } = await two(flaky);
  const files = box(a);
  for (const n of ['a.bin', 'b.bin']) await files.save(n, big());
  for (const n of ['a.bin', 'b.bin']) await files.remove(n);
  clock.t += 31 * DAY;
  offline = true;
  await assert.rejects(files.tidy(), /fetch failed/);
  offline = false;
  assert.equal(idsWithBytes(mem).size, 2, 'nothing was removed');
  assert.equal(stored(mem, 'files-list/').length, 2, 'and both records are still there to find the bytes by');
  assert.equal(await files.tidy(), 2);
  assert.equal(idsWithBytes(mem).size, 0);
  assert.equal(stored(mem, 'files-list/').length, 0);
});

test('a save that finishes while another device removes the name brings the file back', async () => {
  const mem = memorySyncProvider();
  let fire: (() => Promise<void>) | null = null;
  const forB = hooked(mem, async (op, name, phase) => {
    if (fire && op === 'write' && phase === 'before' && name?.startsWith('files/')) {
      const run = fire;
      fire = null;
      await run();
    }
  });
  const { a, b, clock } = await two(mem, forB);
  const A = box(a);
  const B = box(b);
  await A.save('report.txt', 'draft one');
  fire = () => A.remove('report.txt');
  clock.t += 5000;
  const saved = await B.save('report.txt', 'final version, hours of work');
  assert.equal(saved.name, 'report.txt');
  assert.deepEqual((await B.list()).map((f) => f.name), ['report.txt'], 'a save that resolved is listed');
  assert.equal(await B.open('report.txt', { as: 'text' }), 'final version, hours of work');
  assert.deepEqual((await A.list()).map((f) => f.name), ['report.txt']);
  clock.t += 31 * DAY;
  assert.equal(await A.tidy(), 0);
  assert.equal(await A.open('report.txt', { as: 'text' }), 'final version, hours of work');
});
