/** A move leaves the old storage without deleting the keys the new storage uses, on the device that moves and on one that follows. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSync, createSyncSession, memoryKeyStore, memorySyncProvider, moveAccount } from '../src/index.js';
import type { SyncKeyStore, SyncKv, SyncProvider, SyncPushDoc, SyncTimers } from '../src/index.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const idleTimers: SyncTimers = { setTimeout: () => 0, clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined };

function app(providers: Record<string, () => SyncProvider>, keyStore: SyncKeyStore) {
  const docs = new Map<string, string>();
  const session = createSyncSession({
    kv: memoryKv(),
    providers,
    sync: { redirectUri: 'https://app.example/cb', fetch: tokenFetch, keyStore },
    host: {
      localDocs: async () => [...docs].map(([name, text]): SyncPushDoc => ({ name, text, updatedAt: 1_000_000 })),
      apply: async (d) => void (d.deleted ? docs.delete(d.name) : docs.set(d.name, d.text)),
    },
    timers: idleTimers,
    now: () => 100_000_000,
    startupWaitMs: 0,
  });
  const finish = async (url: string) => session.finishSignIn(`https://app.example/cb?code=c&state=${new URL(url).searchParams.get('state')}`);
  return { session, docs, finish };
}

for (const kind of ['two storage ids', 'one storage id'])
  test(`a session with an account key keeps it through a move, and so does a device that follows (${kind})`, async () => {
    const one = kind === 'one storage id';
    const first = Object.assign(memorySyncProvider(), { id: one ? 'home' : 'memory' });
    const second = Object.assign(memorySyncProvider(), { id: one ? 'home' : 'other' });
    const providers = { first: () => first, second: () => second };
    const aKeys = memoryKeyStore();
    const a = app(providers, aKeys);
    a.docs.set('notes', 'from a');
    await a.finish(await a.session.signInUrl('first'));
    await a.session.sync()!.setUpAccountKey('Mac');
    const bKeys = memoryKeyStore();
    const b = app(providers, bKeys);
    await b.finish(await b.session.signInUrl('first'));
    const { code } = await b.session.sync()!.requestPairing('iPad');
    await a.session.sync()!.approvePairing(code);
    await b.session.sync()!.checkPairing();
    assert.equal(await b.session.sync()!.keyStatus(), 'paired');
    const before = { a: [...aKeys.keys.keys()].sort(), b: [...bKeys.keys.keys()].sort() };
    assert.ok(before.a.length > 0 && before.b.length > 0);

    await a.finish(await a.session.moveUrl('second'));
    assert.equal(a.session.get().provider, 'second');
    assert.equal(await a.session.sync()!.keyStatus(), 'paired', 'the device that moved still holds the key');
    assert.deepEqual([...aKeys.keys.keys()].sort(), before.a);
    await a.session.sync()!.accountKey();

    await b.session.pullNow().catch(() => undefined);
    await b.finish(await b.session.signInUrl('second'));
    assert.equal(b.session.get().provider, 'second');
    assert.equal(await b.session.sync()!.keyStatus(), 'paired', 'a device that follows still holds the key');
    assert.deepEqual([...bKeys.keys.keys()].sort(), before.b);
    await b.session.sync()!.accountKey();
  });

test('a plain sign out of a session still deletes the keys', async () => {
  const first = Object.assign(memorySyncProvider(), { id: 'memory' });
  const keys = memoryKeyStore();
  const a = app({ first: () => first }, keys);
  await a.finish(await a.session.signInUrl('first'));
  await a.session.sync()!.setUpAccountKey('Mac');
  assert.ok(keys.keys.size > 0);
  await a.session.signOut();
  assert.equal(keys.keys.size, 0);
});

test('moveAccount with leave signs the old storage out and keeps the keys the new one shares', async () => {
  const keys = memoryKeyStore();
  const make = (id: string) => createSync({ provider: Object.assign(memorySyncProvider(), { id }), kv: memoryKv(), keyStore: keys, redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const signIn = async (s: ReturnType<typeof make>) => s.finishSignIn(`https://app.example/cb?code=c&state=${new URL(await s.signInUrl()).searchParams.get('state')}`);
  const from = make('memory');
  await signIn(from);
  await from.setUpAccountKey('Mac');
  const held = [...keys.keys.keys()].sort();
  const to = make('other');
  await signIn(to);
  await moveAccount(from, to, { leave: true });
  assert.equal(await from.status(), 'signed-out');
  assert.equal(await to.status(), 'ready');
  assert.deepEqual([...keys.keys.keys()].sort(), held);
  assert.equal(await to.keyStatus(), 'paired');
});

test('a session sign out with keepKeys keeps the keys, and signing in again to the account is paired', async () => {
  const first = Object.assign(memorySyncProvider(), { id: 'memory' });
  const keys = memoryKeyStore();
  const a = app({ first: () => first }, keys);
  await a.finish(await a.session.signInUrl('first'));
  await a.session.sync()!.setUpAccountKey('Mac');
  const kept = [...keys.keys.keys()].sort();
  assert.ok(kept.length > 0);
  await a.session.signOut({ keepKeys: true });
  assert.equal(a.session.sync(), null);
  assert.deepEqual([...keys.keys.keys()].sort(), kept);
  await a.finish(await a.session.signInUrl('first'));
  assert.equal(await a.session.sync()!.keyStatus(), 'paired');
  await a.session.sync()!.accountKey();
});
