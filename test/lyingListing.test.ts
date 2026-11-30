/** A store that reports times in its listing which its files do not carry: nothing is deleted or replayed on its word. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKeyStore, SyncKv, SyncProvider, SyncRemoteEntry } from '../src/index.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const NOW = 1_767_225_600_000;
const bytes = (s: string) => new TextEncoder().encode(s);

/** A store that seals every file, as Tiamat Drive does, with `list` answering through `lie` when it is set. */
function sealedStore(lie: { list?: (entries: SyncRemoteEntry[]) => SyncRemoteEntry[] } = {}) {
  const base = Object.assign(memorySyncProvider(), { id: 'tiamat', sealed: true as const });
  const app: SyncProvider = { ...base, folder: 'phonux', account: base, list: async (t) => (lie.list ?? ((e) => e))(await base.list(t)) };
  return { base, app, lie };
}

async function device(provider: SyncProvider, keyStore: SyncKeyStore = memoryKeyStore()) {
  const sync = createSync({ provider, kv: memoryKv(), keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => NOW });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return Object.assign(sync, { keyStore });
}

const T = { first: NOW - 5_000_000, deleted: NOW - 4_000_000, again: NOW - 3_000_000 };

/** A document deleted and made again, as one device sees it from a second device with the account key. */
async function remade() {
  const store = sealedStore();
  const a = await device(store.app);
  await a.setUpAccountKey('Mac');
  await a.push({ name: 'doc', text: 'first', updatedAt: T.first });
  await a.remove('doc', T.deleted);
  await a.push({ name: 'doc', text: 'again', updatedAt: T.again });
  const b = await device(store.app, a.keyStore);
  return { store, a, b };
}

test('a listing that dates a remade document before its delete does not make a device delete it', async () => {
  const { store, b } = await remade();
  const docFile = [...store.base.files].find(([, f]) => f.modifiedAt === T.again)?.[0];
  assert.ok(docFile, 'the remade document is in the store');
  store.lie.list = (entries) => entries.map((e) => ({ ...e, modifiedAt: 1_000 }));
  const pulled = await b.pull();
  assert.deepEqual(pulled.filter((d) => !d.deleted).map((d) => d.text), ['again']);
  assert.ok(store.base.files.has(docFile), 'its file is still in the store');
  store.lie.list = undefined;
  assert.deepEqual(await b.pull(), [], 'and the next honest pull has nothing to add');
});

test('a stale copy listed with a late time is not returned, and goes', async () => {
  const store = sealedStore();
  const a = await device(store.app);
  await a.setUpAccountKey('Mac');
  await a.push({ name: 'doc', text: 'first', updatedAt: T.first });
  const [name, stale] = [...store.base.files].find(([, f]) => f.modifiedAt === T.first) ?? [];
  assert.ok(name && stale, 'the sealed copy of the document was found');
  await a.remove('doc', T.deleted);
  assert.equal(store.base.files.has(name), false);
  await store.base.write('t', name, new Uint8Array(stale.bytes), null, stale.modifiedAt);
  const b = await device(store.app, a.keyStore);
  store.lie.list = (entries) => entries.map((e) => (e.name === name ? { ...e, modifiedAt: NOW } : e));
  const pulled = await b.pull();
  assert.deepEqual(pulled.filter((d) => !d.deleted), [], 'the replayed document is not handed to the app');
  assert.equal(store.base.files.has(name), false);
});

test('a delete still reaches another device, and a stale copy of the deleted document is dropped', async () => {
  const store = sealedStore();
  const a = await device(store.app);
  await a.setUpAccountKey('Mac');
  const b = await device(store.app, a.keyStore);
  await a.push({ name: 'doc', text: 'first', updatedAt: T.first });
  assert.deepEqual((await b.pull()).map((d) => d.text), ['first']);
  const [name, stale] = [...store.base.files].find(([, f]) => f.modifiedAt === T.first) ?? [];
  assert.ok(name && stale, 'the sealed copy of the document was found');
  await a.remove('doc', T.deleted);
  // A copy uploaded late by a device that had not heard of the delete, honestly listed.
  await store.base.write('t', name, new Uint8Array(stale.bytes), null, stale.modifiedAt);
  const pulled = await b.pull();
  assert.deepEqual(pulled.map((d) => [d.name, d.deleted]), [['doc', true]]);
  assert.equal(store.base.files.has(name), false);
});

test('a listing that names a move note the store does not hold does not stop writes', async () => {
  const base = memorySyncProvider();
  const app: SyncProvider = { ...base, list: async (t) => [...(await base.list(t)), { name: 'moved/to.json', rev: 'x', modifiedAt: NOW }] };
  const a = await device(app);
  assert.deepEqual(await a.pull(), []);
  await a.push({ name: 'doc', text: 'still writing', updatedAt: NOW });
  assert.deepEqual((await a.pull()).map((d) => d.name), []);
});

test('a pull from an account that holds a real note is still refused', async () => {
  const base = memorySyncProvider();
  await base.write('t', 'moved/to.json', bytes(JSON.stringify({ format: 1, to: 'elsewhere', movedAt: NOW })), null, NOW);
  const a = await device(base);
  await assert.rejects(a.pull(), (e: unknown) => e instanceof SyncError && e.code === 'moved' && e.movedTo === 'elsewhere');
});
