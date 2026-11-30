/** After a 0.14.0 removal, the reseal of the pin files seals only the bytes this device read, and is tried again until it lands. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as old from 'keepwell-0.14.0';
import * as main from '../src/index.js';
import { SyncError, type Sync, type SyncKv, type SyncProvider } from '../src/index.js';
import { internalsOf } from '../src/engine.js';
import { keyIdOf } from '../src/account.js';
import { b64url, fields, fromB64url, fromUtf8, hkdf, utf8 } from '../src/bytes.js';
import { holdToPin, pinnedKey, PINS_PATH, SHARE_PINS } from '../src/sharePins.js';
import { shareKeyOf } from '../src/shares.js';

type Keepwell = typeof main;
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const key = () => crypto.getRandomValues(new Uint8Array(32));
const START = 1_767_225_600_000;
const aes = async (k: Uint8Array) => crypto.subtle.importKey('raw', await hkdf(k, SHARE_PINS.info), 'AES-GCM', false, ['encrypt', 'decrypt']);

const world = async (provider: SyncProvider) => {
  const clock = { t: START };
  const make = async (kw: Keepwell): Promise<Sync> => {
    const sync = kw.createSync({ provider, kv: memoryKv(), keyStore: kw.memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
    await sync.finishSignIn(`https://app.example/cb?code=c&state=${new URL(await sync.signInUrl()).searchParams.get('state')}`);
    return sync;
  };
  const a = await make(main);
  await a.setUpAccountKey('Mac');
  const pair = async (kw: Keepwell, name: string) => {
    clock.t += 1000;
    const d = await make(kw);
    const { code } = await d.requestPairing(name);
    await a.approvePairing(code);
    await d.checkPairing();
    return d;
  };
  const oldDev = await pair(old as unknown as Keepwell, 'Old phone');
  const c = await pair(main, 'Tablet');
  const gone = await pair(main, 'Lost');
  for (const d of [a, oldDev, c, gone]) await d.devices();
  return { a, oldDev, c, gone, pair };
};
const read = (d: Sync, email: string) => pinnedKey(d, email).then((p) => (p ? `pinned ${p.key.account}` : 'no pin'), (e: unknown) => (e instanceof SyncError ? e.code : String(e)));
const sealedUnder = async (d: Sync) => {
  const { root, withToken } = internalsOf(d);
  const file = await withToken((t) => root.read(t, PINS_PATH));
  return (JSON.parse(fromUtf8(file!.bytes)) as { account: string }).account;
};

test('the removed device rewrites the pin file at the counter the healing device last read: it is not sealed again and is not read', async () => {
  const { a, oldDev, c, gone, pair } = await world(main.memorySyncProvider());
  const real = (await shareKeyOf(key())).publicKey;
  const evil = (await shareKeyOf(key())).publicKey;
  await holdToPin(a, 'bob@example.com', { account: 'bob', publicKey: real });
  const oldKey = await gone.accountKey();
  await oldDev.revokeDevices([(await gone.deviceId()).toLowerCase()]);
  // The removed device keeps the storage sign-in and the retired key: it plants another key for bob at the same counter.
  const g = internalsOf(gone);
  const file = await g.withToken((t) => g.root.read(t, PINS_PATH));
  const e = JSON.parse(fromUtf8(file!.bytes)) as { account: string; nonce: string; sealed: string };
  const plain = JSON.parse(fromUtf8(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(e.nonce), additionalData: fields(SHARE_PINS.label, 1, e.account) }, await aes(oldKey), fromB64url(e.sealed))))) as Record<string, unknown>;
  const forged = JSON.parse(JSON.stringify(plain).replaceAll(real, evil)) as { counter: number };
  assert.equal(e.account, await keyIdOf(oldKey));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields(SHARE_PINS.label, 1, e.account) }, await aes(oldKey), utf8(JSON.stringify(forged))));
  await g.withToken((t) => g.root.write(t, PINS_PATH, utf8(JSON.stringify({ format: 1, account: e.account, nonce: b64url(nonce), sealed: b64url(sealed) })), file!.rev, START));

  await a.devices();
  await c.devices();
  assert.equal(await sealedUnder(a), e.account, 'still under the retired key: nothing sealed the planted file');
  assert.equal(await read(a, 'bob@example.com'), 'unreadable');
  assert.equal(await read(c, 'bob@example.com'), 'unreadable');
  assert.equal(await read(await pair(main, 'Fresh'), 'bob@example.com'), 'unreadable');
});

test('a reseal whose write fails is tried again at a later key check', async () => {
  const base = main.memorySyncProvider();
  let fail = false;
  let failed = 0;
  const provider: SyncProvider = {
    ...base,
    write: (t, n, b, r, at) => {
      if (!fail || !n.endsWith(PINS_PATH)) return base.write(t, n, b, r, at);
      failed++;
      return Promise.reject(new TypeError('fetch failed'));
    },
  };
  const { a, oldDev, c, gone, pair } = await world(provider);
  const real = (await shareKeyOf(key())).publicKey;
  await holdToPin(a, 'bob@example.com', { account: 'bob', publicKey: real });
  const retired = await keyIdOf(await gone.accountKey());
  await oldDev.revokeDevices([(await gone.deviceId()).toLowerCase()]);
  fail = true;
  await a.devices();
  fail = false;
  assert.equal(failed, 1, 'the first reseal write failed');
  assert.equal(await sealedUnder(a), retired, 'still under the retired key');
  await a.devices();
  assert.equal(await sealedUnder(a), await keyIdOf(await a.accountKey()), 'the next key check sealed it again');
  assert.equal(await read(c, 'bob@example.com'), 'pinned bob');
  assert.equal(await read(await pair(main, 'Fresh'), 'bob@example.com'), 'pinned bob');
});

test('a reseal cut off before it ran is tried again by a device that starts afresh', async () => {
  const provider = main.memorySyncProvider();
  const clock = { t: START };
  const kvA = memoryKv();
  const keysA = main.memoryKeyStore();
  const open = async (kv: SyncKv, keyStore: ReturnType<typeof main.memoryKeyStore>, kw: Keepwell = main, signedIn = false): Promise<Sync> => {
    const sync = kw.createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
    if (!signedIn) await sync.finishSignIn(`https://app.example/cb?code=c&state=${new URL(await sync.signInUrl()).searchParams.get('state')}`);
    return sync;
  };
  const a = await open(kvA, keysA);
  await a.setUpAccountKey('Mac');
  const pair = async (kw: Keepwell, name: string) => {
    clock.t += 1000;
    const d = await open(memoryKv(), kw.memoryKeyStore(), kw);
    const { code } = await d.requestPairing(name);
    await a.approvePairing(code);
    await d.checkPairing();
    return d;
  };
  const oldDev = await pair(old as unknown as Keepwell, 'Old phone');
  const gone = await pair(main, 'Lost');
  for (const d of [a, oldDev, gone]) await d.devices();
  const real = (await shareKeyOf(key())).publicKey;
  await holdToPin(a, 'bob@example.com', { account: 'bob', publicKey: real });
  const retired = await keyIdOf(await gone.accountKey());
  await oldDev.revokeDevices([(await gone.deviceId()).toLowerCase()]);
  // Takes the new key and stops before anything is sealed again: the pin file write is refused, and the app then closes.
  const base = provider.write;
  provider.write = (t, n, b, r, at) => (n.endsWith(PINS_PATH) ? Promise.reject(new TypeError('fetch failed')) : base(t, n, b, r, at));
  await a.devices();
  provider.write = base;
  assert.equal(await sealedUnder(a), retired);
  const restarted = await open(kvA, keysA, main, true);
  await restarted.devices();
  assert.equal(await sealedUnder(restarted), await keyIdOf(await restarted.accountKey()));
});

test('a counter an earlier build wrote reads as a counter with no digest, and a digest round-trips', async () => {
  const { seenOf, seenText } = await import('../src/sharePins.js');
  assert.deepEqual(seenOf('7'), { counter: 7 });
  assert.deepEqual(seenOf(undefined), { counter: 0 });
  assert.deepEqual(seenOf(seenText(7, 'abc')), { counter: 7, digest: 'abc' });
  assert.deepEqual(seenOf('{broken'), { counter: 0 });
  assert.equal(seenText(7), '7');
});
