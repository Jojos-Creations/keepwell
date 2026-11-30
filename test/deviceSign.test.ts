/** Device signing keys: each device signs as itself, and the others check it against the key they pinned. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';
import { rosterEntryOf } from '../src/account.js';
import { b64url } from '../src/bytes.js';
import { newSigningKey, signAsDevice } from '../src/deviceSign.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
type Memory = ReturnType<typeof memorySyncProvider>;
const json = (p: Memory, name: string) => JSON.parse(Buffer.from(p.files.get(name)?.bytes ?? new Uint8Array()).toString());
const put = (p: Memory, name: string, text: string) => p.write('t', name, new TextEncoder().encode(text), p.files.get(name)?.rev ?? null, 1);
const data = new TextEncoder().encode('remove device 7');

async function device(provider: SyncProvider, clock: { t: number }, keyStore = memoryKeyStore()) {
  const sync = createSync({ provider, kv: memoryKv(), keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return { sync, keyStore };
}

async function three() {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(provider, clock);
  await a.sync.setUpAccountKey('Mac');
  const join = async (name: string) => {
    clock.t += 1000;
    const d = await device(provider, clock);
    const { code } = await d.sync.requestPairing(name);
    await a.sync.approvePairing(code);
    await d.sync.checkPairing();
    return d;
  };
  const b = await join('iPad');
  const c = await join('Phone');
  const idOf = async (d: typeof a) => (await d.sync.devices()).find((e) => e.thisDevice)!.deviceId;
  return { provider, clock, a, b, c, ids: { a: await idOf(a), b: await idOf(b), c: await idOf(c) } };
}

test('a device signs as itself and every other device verifies it, and nothing else', async () => {
  const { a, b, c, ids } = await three();
  const signature = await b.sync.signAsDevice(data);
  assert.equal(signature.length, 64);
  assert.equal(await a.sync.verifyDevice(ids.b, data, signature), true);
  assert.equal(await c.sync.verifyDevice(ids.b, data, signature), true);
  assert.equal(await a.sync.verifyDevice(ids.c, data, signature), false, 'another device did not sign it');
  assert.equal(await a.sync.verifyDevice(ids.b, new TextEncoder().encode('remove device 8'), signature), false, 'other data');
  const flipped = signature.slice();
  flipped[10] = (flipped[10] ?? 0) ^ 1;
  assert.equal(await a.sync.verifyDevice(ids.b, data, flipped), false, 'a changed signature');
  assert.equal(await a.sync.verifyDevice(ids.b, data, signature.slice(0, 63)), false, 'a short signature');
  assert.equal(await a.sync.verifyDevice('nobody0000000000', data, signature), false, 'an unknown device');
});

test('each roster entry carries a distinct signing key, and the private half stays in the key store', async () => {
  const { provider, a, b, ids } = await three();
  const roster = await a.sync.devices();
  const keys = roster.map((d) => d.signingKey);
  assert.equal(keys.every((k) => typeof k === 'string' && k.length === 87), true, 'a 65-byte point in base64url');
  assert.equal(new Set(keys).size, 3);
  assert.equal(json(provider, `devices/${ids.b}.json`).sig, roster.find((d) => d.deviceId === ids.b)?.signingKey);
  const secret = await b.keyStore.get(`sign:${ids.b}`);
  assert.equal(secret?.length, 32);
  assert.equal([...provider.files.values()].some((f) => Buffer.from(f.bytes).includes(Buffer.from(secret!))), false);
});

test('a signing key written over an entry by someone who holds the account key is never taken', async () => {
  const { provider, a, b, ids } = await three();
  const before = (await a.sync.devices()).find((d) => d.deviceId === ids.b)?.signingKey;
  const accountKey = (await a.keyStore.get(json(provider, 'keys/account.json').keyId))!;
  const theirs = await newSigningKey();
  const path = `devices/${ids.b}.json`;
  const entry = json(provider, path);
  await put(provider, path, await rosterEntryOf(accountKey, { id: ids.b, name: entry.name, pairedAt: entry.pairedAt, pub: entry.pub, sig: theirs.sig }));
  assert.equal(json(provider, path).sig, theirs.sig, 'the folder now names their key');

  assert.equal((await a.sync.devices()).find((d) => d.deviceId === ids.b)?.signingKey, before, 'the pin stands');
  assert.equal(await a.sync.verifyDevice(ids.b, data, await signAsDevice(theirs.privateKey, data)), false, 'their signature is refused');
  assert.equal(await a.sync.verifyDevice(ids.b, data, await b.sync.signAsDevice(data)), true, 'the real device still verifies');
});

test('a signing key is read only beside the device key it was signed with', async () => {
  const { provider, a, ids } = await three();
  const path = `devices/${ids.b}.json`;
  const b = json(provider, path);
  const accountKey = (await a.keyStore.get(json(provider, 'keys/account.json').keyId))!;
  // The same device id under another device key, signed by someone who holds the account key, with the old signing key and its MAC kept.
  const other = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', ((await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair).publicKey)));
  const moved = JSON.parse(await rosterEntryOf(accountKey, { id: ids.b, name: b.name, pairedAt: b.pairedAt, pub: other }));
  await put(provider, path, JSON.stringify({ ...moved, sig: b.sig, sigMac: b.sigMac }));
  const fresh = await device(provider, { t: 1_767_225_700_000 }, a.keyStore);
  const seen = (await fresh.sync.devices()).find((d) => d.deviceId === ids.b);
  assert.equal(seen?.keyed, true, 'the new device key is taken at first sight');
  assert.equal(seen?.signingKey, undefined, 'the signing key signed beside the old device key is not');
});

test('a key store that loses the signing key is an error, and the key is never replaced', async () => {
  const { provider, a, b, ids } = await three();
  const published = json(provider, `devices/${ids.b}.json`).sig;
  const secret = (await b.keyStore.get(`sign:${ids.b}`))!;
  await b.keyStore.delete(`sign:${ids.b}`);
  await assert.rejects(b.sync.signAsDevice(data), (e: unknown) => e instanceof SyncError && e.code === 'unreadable');
  await b.sync.devices();
  assert.equal(json(provider, `devices/${ids.b}.json`).sig, published, 'the entry still names the key the others pinned');
  assert.equal(await b.keyStore.get(`sign:${ids.b}`), undefined, 'no new key was made');
  await b.keyStore.set(`sign:${ids.b}`, secret);
  assert.equal(await a.sync.verifyDevice(ids.b, data, await b.sync.signAsDevice(data)), true, 'the key works again once the store has it');
});

test('an entry from a version without signing keys has none, and signing keys survive a rotation', async () => {
  const { provider, a, b, c, ids } = await three();
  const path = `devices/${ids.c}.json`;
  const { sig: _sig, sigMac: _sigMac, ...old } = json(provider, path);
  await put(provider, path, JSON.stringify(old));
  const fresh = await device(provider, { t: 1_767_225_700_000 }, a.keyStore);
  assert.equal((await fresh.sync.devices()).find((d) => d.deviceId === ids.c)?.signingKey, undefined);

  const bKey = (await a.sync.devices()).find((d) => d.deviceId === ids.b)?.signingKey;
  await a.sync.revokeDevices([ids.c]);
  assert.equal(json(provider, `devices/${ids.b}.json`).sig, bKey, 'the rotating device signed the pinned key again under the new account key');
  await b.sync.devices();
  assert.equal((await a.sync.devices()).find((d) => d.deviceId === ids.b)?.signingKey, bKey);
  assert.equal(await a.sync.verifyDevice(ids.b, data, await b.sync.signAsDevice(data)), true);
  assert.equal(await b.sync.verifyDevice(ids.a, data, await a.sync.signAsDevice(data)), true);
  void c;
});

test('a device that lost its whole key store and pairs again signs with a new key the others take', async () => {
  const { provider, clock, a, b, c, ids } = await three();
  const before = json(provider, `devices/${ids.b}.json`).sig;
  for (const id of [...b.keyStore.keys.keys()]) await b.keyStore.delete(id);
  assert.equal(await b.sync.keyStatus(), 'unpaired');
  clock.t += 1000;
  const { code } = await b.sync.requestPairing('iPad');
  await a.sync.approvePairing(code);
  await b.sync.checkPairing();
  const signature = await b.sync.signAsDevice(data);
  assert.notEqual(json(provider, `devices/${ids.b}.json`).sig, before);
  assert.equal(await a.sync.verifyDevice(ids.b, data, signature), true, 'the approver takes the key beside the device key it vouched for');
  // Past the ten minutes in which a roster read is trusted from memory.
  clock.t += 11 * 60_000;
  assert.equal(await c.sync.verifyDevice(ids.b, data, signature), false, 'a device that did not approve the pairing keeps its pin, as for the device key');
});
