/** What signOut({ keepKeys: true }) keeps and clears, and what a later sign-out deletes. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SyncError, createSync, createSyncSession, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { Sync, SyncKeyStore, SyncKv, SyncProvider, SyncPushDoc, SyncTimers } from '../src/index.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
type Memory = ReturnType<typeof memorySyncProvider>;
const clock = { t: 1_767_225_600_000 };
const signIn = async (sync: Sync) => {
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
};
async function device(provider: SyncProvider, keyStore: SyncKeyStore = memoryKeyStore(), kv = memoryKv()) {
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  await signIn(sync);
  return { sync, keyStore, kv };
}
const text = (p: Memory, name: string) => Buffer.from(p.files.get(name)!.bytes).toString();
const lower = async (s: Sync) => (await s.deviceId()).toLowerCase();
const keysOf = (store: SyncKeyStore) => [...(store as ReturnType<typeof memoryKeyStore>).keys.keys()].sort();
async function three(provider: Memory) {
  const a = await device(provider);
  await a.sync.setUpAccountKey('A');
  const join = async (name: string) => {
    clock.t += 1000;
    const d = await device(provider);
    const { code } = await d.sync.requestPairing(name);
    await a.sync.approvePairing(code);
    await d.sync.checkPairing();
    return d;
  };
  const b = await join('B laptop');
  const c = await join('C phone');
  for (const d of [a, b, c]) await d.sync.devices();
  return { a, b, c };
}
const account = (p: Memory) => JSON.parse(text(p, 'keys/account.json')) as { keyId: string; vaultId: string };

for (const keep of [true, false])
  test(`an unfinished setup after signOut({ keepKeys: ${keep} }) is never given to another account`, async () => {
    const make = () => Object.assign(memorySyncProvider(), { id: 'drive' });
    const first = make();
    const keyStore = memoryKeyStore();
    const kv = memoryKv();
    const a = await device(first, keyStore, kv);
    const write = first.write.bind(first);
    first.write = (async (token: string, name: string, ...rest: unknown[]) => {
      if (name.startsWith('keys/recovery')) throw new SyncError('http', 'cut off', 503);
      return (write as (...x: unknown[]) => unknown)(token, name, ...rest);
    }) as typeof first.write;
    await assert.rejects(a.sync.setUpAccountKey('Mac'));
    assert.ok(keysOf(keyStore).some((k) => k.includes('setup-')), 'the cut-off setup waits in the key store');
    await a.sync.signOut({ keepKeys: keep });
    // A keep leaves the setup with the key it belongs to, so the same account can finish it; the default deletes it.
    assert.equal(keysOf(keyStore).some((k) => k.includes('setup-')), keep);
    const second = make();
    const b = await device(second, keyStore, kv);
    assert.equal(await b.sync.keyStatus(), 'unset');
    await b.sync.setUpAccountKey('Mac');
    assert.notEqual(account(first).keyId, account(second).keyId);
    assert.notEqual(account(first).vaultId, account(second).vaultId);
    assert.equal(keysOf(keyStore).includes(account(first).keyId), false);
  });

for (const sealed of [false, true])
  test(`after signOut({ keepKeys: true }) the device returns as the same listed device with its role (${sealed ? 'sealed store' : 'drive'})`, async () => {
    const provider = sealed ? Object.assign(memorySyncProvider(), { sealed: true as const }) : memorySyncProvider();
    const { a, b, c } = await three(provider);
    await a.sync.foundMembership();
    const before = await lower(a.sync);
    const roleOf = async (s: Sync, id: string) => (await s.members()).members.find((m) => m.deviceId === id)?.role;
    assert.equal(await roleOf(a.sync, before), 'founder');
    await a.sync.signOut({ keepKeys: true });
    const again = await device(provider, a.keyStore, a.kv);
    assert.equal(await lower(again.sync), before, 'the same device id');
    assert.equal(await again.sync.keyStatus(), 'paired');
    assert.ok((await again.sync.devices()).some((d) => d.thisDevice), 'listed as this device');
    assert.equal(await roleOf(again.sync, before), 'founder');
    await again.sync.admitMember(await lower(b.sync), 'admin');
    // A key change by another device still reaches it.
    const removed = await b.sync.revokeDevices([await lower(c.sync)]);
    assert.ok(removed.reached.includes(before), 'the removal names this device as reached');
    assert.equal(await again.sync.keyStatus(), 'paired');
    await again.sync.pull();
  });

test('signOut({ keepKeys: true }), signing in again and a default signOut leave nothing in the key store', async () => {
  const provider = memorySyncProvider();
  const { b } = await three(provider);
  await b.sync.signOut({ keepKeys: true });
  const again = await device(provider, b.keyStore, b.kv);
  await again.sync.signOut();
  assert.deepEqual(keysOf(b.keyStore), []);
});

test('a default signOut after a keep-keys signOut, while signed out, forgets the kept keys', async () => {
  const provider = memorySyncProvider();
  const { b } = await three(provider);
  await b.sync.signOut({ keepKeys: true });
  assert.ok(keysOf(b.keyStore).length > 0);
  await b.sync.signOut();
  assert.deepEqual(keysOf(b.keyStore), []);
  const next = await device(provider, b.keyStore, b.kv);
  assert.equal(await next.sync.keyStatus(), 'unpaired');
});

test('a default signOut removes every pairing and signing key this device made, whatever id it had', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  await a.sync.setUpAccountKey('A');
  const first = await lower(a.sync);
  // The app lost the device id entry, so the device takes a new id and makes keys under it too.
  for (const k of [...a.kv.map.keys()]) if (k.endsWith(':device')) a.kv.map.set(k, '');
  const again = await device(provider, a.keyStore, a.kv);
  const second = await lower(again.sync);
  assert.notEqual(second, first);
  await again.sync.devices();
  assert.ok(keysOf(a.keyStore).some((k) => k.endsWith(first)), 'the first id left keys');
  assert.ok(keysOf(a.keyStore).some((k) => k.endsWith(second)), 'the second id made keys');
  await again.sync.signOut();
  assert.deepEqual(keysOf(a.keyStore), []);
});

test('a key store shared with another account keeps that account\'s device keys through a default signOut', async () => {
  const keyStore = memoryKeyStore();
  const other = await device(memorySyncProvider(), keyStore);
  await other.sync.setUpAccountKey('Mac');
  const mine = keysOf(keyStore);
  const sync = await device(memorySyncProvider(), keyStore);
  await sync.sync.setUpAccountKey('Phone');
  await sync.sync.signOut();
  assert.deepEqual(keysOf(keyStore), mine);
});

for (const keep of [true, false])
  test(`the same Sync object after signOut({ keepKeys: ${keep} }) and a new sign-in has the vault locked`, async () => {
    const sync = createSync({ provider: memorySyncProvider(), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
    await signIn(sync);
    await sync.setUpAccountKey('Mac');
    await sync.signOut({ keepKeys: keep });
    await signIn(sync);
    await assert.rejects(sync.newRecoveryCode(), (e: unknown) => e instanceof SyncError);
  });

const idleTimers: SyncTimers = { setTimeout: () => 0, clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined };
function app(providers: Record<string, () => SyncProvider>, keyStore: SyncKeyStore) {
  const docs = new Map<string, string>();
  const session = createSyncSession({
    kv: memoryKv(),
    providers,
    sync: { redirectUri: 'https://app.example/cb', fetch: tokenFetch, keyStore },
    host: {
      localDocs: async () => [...docs].map(([name, body]): SyncPushDoc => ({ name, text: body, updatedAt: 1_000_000 })),
      apply: async (d) => void (d.deleted ? docs.delete(d.name) : docs.set(d.name, d.text)),
    },
    timers: idleTimers,
    now: () => 100_000_000,
    startupWaitMs: 0,
  });
  const finish = async (url: string) => session.finishSignIn(`https://app.example/cb?code=c&state=${new URL(url).searchParams.get('state')}`);
  return { session, finish };
}

test('a session signOut() while signed out forgets the keys a keep-keys signOut left, and a session that signed in again is not asked twice', async () => {
  const first = Object.assign(memorySyncProvider(), { id: 'memory' });
  const keys = memoryKeyStore();
  const a = app({ first: () => first }, keys);
  await a.finish(await a.session.signInUrl('first'));
  await a.session.sync()!.setUpAccountKey('Mac');
  await a.session.signOut({ keepKeys: true });
  assert.ok(keysOf(keys).length > 0);
  await a.session.signOut();
  assert.deepEqual(keysOf(keys), []);
  await a.finish(await a.session.signInUrl('first'));
  assert.equal(await a.session.sync()!.keyStatus(), 'unpaired');
  await a.session.signOut();
});

test('a session that kept keys for one storage and then signed in to another forgets both on a default signOut', async () => {
  const first = Object.assign(memorySyncProvider(), { id: 'one' });
  const second = Object.assign(memorySyncProvider(), { id: 'two' });
  const keys = memoryKeyStore();
  const a = app({ first: () => first, second: () => second }, keys);
  await a.finish(await a.session.signInUrl('first'));
  await a.session.sync()!.setUpAccountKey('Mac');
  await a.session.signOut({ keepKeys: true });
  await a.finish(await a.session.signInUrl('second'));
  await a.session.sync()!.setUpAccountKey('Mac');
  await a.session.signOut();
  assert.deepEqual(keysOf(keys), []);
});

test('a session that signs in again to the storage it kept keys for returns as the same device', async () => {
  const first = Object.assign(memorySyncProvider(), { id: 'memory' });
  const keys = memoryKeyStore();
  const a = app({ first: () => first }, keys);
  await a.finish(await a.session.signInUrl('first'));
  await a.session.sync()!.setUpAccountKey('Mac');
  const id = await a.session.sync()!.deviceId();
  await a.session.signOut({ keepKeys: true });
  await a.finish(await a.session.signInUrl('first'));
  assert.equal(await a.session.sync()!.deviceId(), id);
  assert.ok((await a.session.sync()!.devices()).some((d) => d.thisDevice));
});
