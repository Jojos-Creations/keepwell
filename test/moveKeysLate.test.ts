/** A move that fails after the copy, and a sign-in to the new storage before the device heard of the move, both keep the keys. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSyncSession, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKeyStore, SyncKv, SyncProvider, SyncPushDoc, SyncTimers } from '../src/index.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const idleTimers: SyncTimers = { setTimeout: () => 0, clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined };

function app(providers: Record<string, () => SyncProvider>, keyStore: SyncKeyStore) {
  const session = createSyncSession({
    kv: memoryKv(),
    providers,
    sync: { redirectUri: 'https://app.example/cb', fetch: tokenFetch, keyStore },
    host: { localDocs: async () => [{ name: 'notes', text: 'x', updatedAt: 1_000_000 } satisfies SyncPushDoc], apply: async () => undefined },
    timers: idleTimers,
    now: () => 100_000_000,
    startupWaitMs: 0,
  });
  const finish = async (url: string) => session.finishSignIn(`https://app.example/cb?code=c&state=${new URL(url).searchParams.get('state')}`);
  return { session, finish };
}

test('a move whose note in the old storage fails keeps the keys, and a retry ends paired', async () => {
  const first = memorySyncProvider();
  const second = Object.assign(memorySyncProvider(), { id: 'other' });
  let fail = true;
  const flakyFirst: SyncProvider = { ...first, write: (t, n, b, r, at) => (fail && n.endsWith('moved/to.json') ? Promise.reject(new TypeError('fetch failed')) : first.write(t, n, b, r, at)) };
  const keys = memoryKeyStore();
  const a = app({ first: () => flakyFirst, second: () => second }, keys);
  await a.finish(await a.session.signInUrl('first'));
  await a.session.sync()!.setUpAccountKey('Mac');
  const held = [...keys.keys.keys()].sort();
  assert.ok(held.length > 0);

  await assert.rejects(a.finish(await a.session.moveUrl('second')));
  assert.equal(a.session.get().provider, 'first');
  assert.equal(await a.session.sync()!.keyStatus(), 'paired');
  assert.deepEqual([...keys.keys.keys()].sort(), held);
  await a.session.sync()!.accountKey();

  fail = false;
  await a.finish(await a.session.moveUrl('second'));
  assert.equal(a.session.get().provider, 'second');
  assert.equal(await a.session.sync()!.keyStatus(), 'paired');
  assert.deepEqual([...keys.keys.keys()].sort(), held);
});

test('a device that signs in to the new storage before it heard of the move keeps its keys', async () => {
  const first = memorySyncProvider();
  const second = Object.assign(memorySyncProvider(), { id: 'other' });
  const providers = { first: () => first, second: () => second };
  const a = app(providers, memoryKeyStore());
  await a.finish(await a.session.signInUrl('first'));
  await a.session.sync()!.setUpAccountKey('Mac');
  const bKeys = memoryKeyStore();
  const b = app(providers, bKeys);
  await b.finish(await b.session.signInUrl('first'));
  const { code } = await b.session.sync()!.requestPairing('iPad');
  await a.session.sync()!.approvePairing(code);
  await b.session.sync()!.checkPairing();
  const held = [...bKeys.keys.keys()].sort();
  assert.ok(held.length > 0);

  await a.finish(await a.session.moveUrl('second'));
  assert.equal(b.session.get().movedTo, null, 'b has not heard of the move');
  await b.finish(await b.session.signInUrl('second'));
  assert.equal(b.session.get().provider, 'second');
  assert.equal(await b.session.sync()!.keyStatus(), 'paired');
  assert.deepEqual([...bKeys.keys.keys()].sort(), held);
});

test('signing in to a different account still deletes the old keys', async () => {
  const first = memorySyncProvider();
  const second = Object.assign(memorySyncProvider(), { id: 'other' });
  const keys = memoryKeyStore();
  const a = app({ first: () => first, second: () => second }, keys);
  await a.finish(await a.session.signInUrl('first'));
  await a.session.sync()!.setUpAccountKey('Mac');
  assert.ok(keys.keys.size > 0);
  await a.finish(await a.session.signInUrl('second'));
  assert.equal(a.session.get().provider, 'second');
  assert.equal(keys.keys.size, 0);
});
