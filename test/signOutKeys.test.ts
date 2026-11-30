/** What a device keeps after sign-out: no key, so the next sign-in has to pair again. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKeyStore, SyncKv, SyncProvider } from '../src/index.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;

async function device(provider: ReturnType<typeof memorySyncProvider>, keyStore: SyncKeyStore) {
  const sync = createSync({ provider, kv: memoryKv(), keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

test('after signOut the key store holds nothing of the account, and the next sign-in is unpaired and cannot read', async () => {
  const provider = Object.assign(memorySyncProvider(), { id: 'tiamat', sealed: true as const });
  const keyStore = memoryKeyStore();
  const first = await device(provider, keyStore);
  await first.setUpAccountKey("Joe's iPhone");
  await first.push({ name: 'diary.json', text: '{"secret":"dear diary"}' });
  assert.ok(keyStore.keys.size >= 1);
  await first.signOut();
  assert.equal(keyStore.keys.size, 0, 'the account key and the device keys are gone');

  const next = await device(provider, keyStore);
  assert.equal(await next.keyStatus(), 'unpaired');
  await assert.rejects(
    next.pull(),
    (e: unknown) => e instanceof SyncError && e.code === 'not-paired',
  );
});

test('signOut on a device that never set up a key is harmless', async () => {
  const keyStore = memoryKeyStore();
  const sync = await device(memorySyncProvider(), keyStore);
  await sync.signOut();
  assert.equal(keyStore.keys.size, 0);
});

test('a key kept by a sync of another account in the same key store is left alone', async () => {
  const keyStore = memoryKeyStore();
  const other = await device(memorySyncProvider(), keyStore);
  await other.setUpAccountKey('Mac');
  const mine = [...keyStore.keys.keys()];
  const sync = await device(memorySyncProvider(), keyStore);
  await sync.signOut();
  assert.deepEqual([...keyStore.keys.keys()].sort(), mine.sort());
});

test('signOut while a setup is unfinished takes the two setup keys out of the key store, so the next sign-in is unpaired and cannot start over without a code', async () => {
  const provider = Object.assign(memorySyncProvider(), { id: 'tiamat', sealed: true as const });
  let fail = true;
  const flaky: SyncProvider = { ...provider, write: (t, n, b, r, at) => (fail && n.includes('recovery') ? Promise.reject(new TypeError('fetch failed')) : provider.write(t, n, b, r, at)) };
  const keyStore = memoryKeyStore();
  const make = () => device(flaky as ReturnType<typeof memorySyncProvider>, keyStore);
  const first = await make();
  await assert.rejects(first.setUpAccountKey('Mac'));
  assert.ok(keyStore.keys.size >= 2, 'the setup keeps its keys for a retry');
  await first.signOut();
  assert.equal(keyStore.keys.size, 0, 'the account key and the vault key of the setup are gone');
  fail = false;
  const next = await make();
  assert.equal(await next.keyStatus(), 'unpaired');
  await assert.rejects(next.setUpAccountKey('Other'), (e: unknown) => e instanceof SyncError && e.code === 'already-set-up');
});

test('signOut with keepKeys leaves the key store as it was, and signing in again to the account is paired and reads without a code', async () => {
  const provider = Object.assign(memorySyncProvider(), { id: 'tiamat', sealed: true as const });
  const keyStore = memoryKeyStore();
  const first = await device(provider, keyStore);
  await first.setUpAccountKey("Joe's iPhone");
  await first.push({ name: 'diary.json', text: '{"secret":"dear diary"}' });
  const kept = [...keyStore.keys.keys()].sort();
  assert.ok(kept.length >= 1);
  await first.signOut({ keepKeys: true });
  assert.deepEqual([...keyStore.keys.keys()].sort(), kept, 'every key store entry is still there');

  const next = await device(provider, keyStore);
  assert.equal(await next.keyStatus(), 'paired');
  const pulled = await next.pull();
  assert.ok(JSON.stringify(pulled).includes('dear diary'), 'the account reads again without a recovery code');
});

test('signOut with keepKeys: false, like no argument, forgets the keys', async () => {
  const provider = Object.assign(memorySyncProvider(), { id: 'tiamat', sealed: true as const });
  const keyStore = memoryKeyStore();
  const first = await device(provider, keyStore);
  await first.setUpAccountKey('Mac');
  assert.ok(keyStore.keys.size >= 1);
  await first.signOut({ keepKeys: false });
  assert.equal(keyStore.keys.size, 0);
});
