/** The pin files across a rotation: sealed again under the new key, and a retired key's later write refused. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { Sync, SyncKv, SyncProvider } from '../src/index.js';
import { keyIdOf } from '../src/account.js';
import { collectionPins, pinCollection } from '../src/collectionPins.js';
import { internalsOf } from '../src/engine.js';
import { holdToPin, pinnedKey, PINS_PATH } from '../src/sharePins.js';
import { shareKeyOf } from '../src/shares.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const key = () => crypto.getRandomValues(new Uint8Array(32));
const COLLECTIONS = 'share-keys/collections.json';
const ID = 'a'.repeat(32);
const OWNER = 'A'.repeat(87);

async function account(sealed: boolean) {
  const provider: SyncProvider = sealed ? Object.assign(memorySyncProvider(), { id: 'tiamat', sealed: true as const }) : memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const make = async (): Promise<Sync> => {
    const sync = createSync({ provider, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
    const state = new URL(await sync.signInUrl()).searchParams.get('state');
    await sync.finishSignIn(`https://app.example/cb?code=c&state=${state}`);
    return sync;
  };
  const a = await make();
  await a.setUpAccountKey('Mac');
  const pair = async (name: string) => {
    clock.t += 1000;
    const d = await make();
    const { code } = await d.requestPairing(name);
    await a.approvePairing(code);
    await d.checkPairing();
    return d;
  };
  const b = await pair('iPad');
  const c = await pair('Phone');
  for (const d of [a, b, c]) await d.devices();
  return { provider, a, b, c };
}

/** The key id a pin file in the account folder is sealed under, read as `sync` sees the folder. */
async function sealedUnder(sync: Sync, path: string): Promise<string | undefined> {
  const { root, withToken } = internalsOf(sync);
  const file = await withToken((token) => root.read(token, path));
  return file ? (JSON.parse(new TextDecoder().decode(file.bytes)) as { account: string }).account : undefined;
}

for (const sealed of [false, true]) {
  test(`${sealed ? 'on a sealed store' : 'on a drive'}, a rotation seals both pin files again under the new key, and a removed device's later write is refused`, async () => {
    const { a, b, c } = await account(sealed);
    const real = (await shareKeyOf(key())).publicKey;
    const evil = (await shareKeyOf(key())).publicKey;
    await holdToPin(a, 'bob@example.com', { account: 'bob', publicKey: real });
    await pinCollection(a, ID, { ownerKey: OWNER, floor: 1 });
    // Every device has read both files, as devices do when they share.
    for (const d of [a, b, c]) {
      await pinnedKey(d, 'bob@example.com');
      await collectionPins(d);
    }
    const oldKey = await b.accountKey();
    await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
    const fresh = await keyIdOf(await a.accountKey());
    assert.equal(await sealedUnder(a, PINS_PATH), fresh, 'share pins');
    assert.equal(await sealedUnder(a, COLLECTIONS), fresh, 'collection pins');
    assert.equal((await pinnedKey(c, 'bob@example.com'))?.key.publicKey, real, 'a device reads them on its next call');
    assert.equal((await collectionPins(c)).get(ID)?.ownerKey, OWNER);

    // The removed device still holds the old key: a file it seals under it, with any counter, is not taken.
    const { root, withToken, now } = internalsOf(a);
    const found = await withToken((token) => root.read(token, PINS_PATH));
    assert.ok(found);
    await withToken(async (token) => root.write(token, PINS_PATH, new Uint8Array(await forgedPinFile(oldKey, evil)), found.rev, now()));
    for (const d of [a, c]) {
      const taken = await pinnedKey(d, 'bob@example.com').then(
        (p) => `taken ${p?.key.account}`,
        (e: unknown) => (e instanceof SyncError ? e.code : String(e)),
      );
      assert.equal(taken, 'unreadable');
    }
  });
}

/** What a device holding `oldKey` writes: a pin file for bob under that key, with a counter above any in use. */
async function forgedPinFile(oldKey: Uint8Array, evil: string): Promise<Uint8Array> {
  const { memoryPinFile } = await import('./helpers/pinFile.js');
  const file = memoryPinFile();
  // Its own memory is its own to set: the read finds no file, the write claims a counter far above any in use.
  let calls = 0;
  file.seen = async () => (calls++ % 2 === 0 ? 0 : 1_000_000);
  const fake = {
    accountKey: async () => oldKey,
    retiredKeys: async () => ({ keys: [], lockedFiles: new Set<string>() }),
  } as unknown as Sync;
  const { usePinFile } = await import('../src/sharePins.js');
  usePinFile(fake, file);
  await holdToPin(fake, 'bob@example.com', { account: 'evil', publicKey: evil });
  return (file.file as { bytes: Uint8Array }).bytes;
}

test('a pin file a rotation did not reach still opens for a device that last read that file', async () => {
  const { a, b } = await account(false);
  await holdToPin(a, 'bob@example.com', { account: 'bob', publicKey: (await shareKeyOf(key())).publicKey });
  await pinnedKey(b, 'bob@example.com');
  const { root, withToken, now } = internalsOf(a);
  const before = await withToken((token) => root.read(token, PINS_PATH));
  await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  // Put back the file as it was under the old key, as if the rotation had stopped before it got there.
  const current = await withToken((token) => root.read(token, PINS_PATH));
  assert.ok(before && current);
  await withToken((token) => root.write(token, PINS_PATH, new Uint8Array(before.bytes), current.rev, now()));
  assert.equal((await pinnedKey(a, 'bob@example.com'))?.key.account, 'bob');
});
