import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectionPins, pinCollection, COLLECTION_PINS_PATH } from '../src/collectionPins.js';
import type { Sync } from '../src/engine.js';
import { holdToPin, markPinChecked, pinnedKey, usePinFile } from '../src/sharePins.js';
import { shareKeyOf } from '../src/shares.js';
import { SyncError } from '../src/types.js';
import { memoryPinFile } from './helpers/pinFile.js';

const key = () => crypto.getRandomValues(new Uint8Array(32));
const fake = (account: { key: Uint8Array; retired: Uint8Array[] }) =>
  ({
    accountKey: async () => account.key,
    retiredKeys: async () => ({ keys: account.retired.map((k) => ({ keyId: '', accountKey: k, vaultKey: undefined })), lockedFiles: new Set<string>() }),
  }) as unknown as Sync;
const code = (e: unknown) => (e instanceof SyncError ? e.code : String(e));

test('a share pin file written under a retired account key after the rotation is refused', async () => {
  const K0 = key();
  const account = { key: K0, retired: [] as Uint8Array[] };
  const owner = fake(account);
  const store = memoryPinFile();
  usePinFile(owner, store);
  const real = (await shareKeyOf(key())).publicKey;
  const evil = (await shareKeyOf(key())).publicKey;
  await holdToPin(owner, 'bob@example.com', { account: 'bob', publicKey: real });

  // The account rotates: K0 is retired (a device was removed) and the next write moves the file to K1.
  account.retired = [K0];
  account.key = key();
  await holdToPin(owner, 'carol@example.com', { account: 'carol', publicKey: (await shareKeyOf(key())).publicKey });
  const mine = (await shareKeyOf(account.key)).publicKey;

  // The removed device still holds K0. It seals a pin file of its own under K0, with a counter above any seen.
  const removed = fake({ key: K0, retired: [] });
  const forged = memoryPinFile();
  // Its own device memory is its own to set: every write claims a counter far above the real file's.
  let calls = 0;
  forged.seen = async () => (calls++ % 2 === 0 ? 0 : 1_000_000);
  usePinFile(removed, forged);
  await holdToPin(removed, 'bob@example.com', { account: 'evil', publicKey: evil });
  await markPinChecked(removed, 'bob@example.com', { account: 'evil', publicKey: evil }, mine);
  store.file = { bytes: (forged.file as { bytes: Uint8Array }).bytes, rev: 'planted' };

  // SPEC "Rotation, what it promises": nothing the revoked device writes under a retired key afterwards is accepted.
  const got = await holdToPin(owner, 'bob@example.com', { account: 'evil', publicKey: evil }).then(
    () => 'accepted',
    (e: unknown) => code(e),
  );
  const pin = await pinnedKey(owner, 'bob@example.com').catch(() => null);
  assert.notEqual(got, 'accepted', `the planted pin was taken: bob is pinned to ${pin?.key.account}, checked=${JSON.stringify(pin?.checked)}`);
});

test('a collection pin file written under a retired account key after the rotation is refused', async () => {
  const K0 = key();
  const account = { key: K0, retired: [] as Uint8Array[] };
  const owner = fake(account);
  const store = memoryPinFile();
  usePinFile(owner, store, COLLECTION_PINS_PATH);
  const id = 'a'.repeat(32);
  const realOwner = 'A'.repeat(87);
  const evilOwner = 'B'.repeat(87);
  await pinCollection(owner, id, { ownerKey: realOwner, floor: 3 });
  account.retired = [K0];
  account.key = key();
  await pinCollection(owner, 'b'.repeat(32), { ownerKey: realOwner, floor: 1 });

  const removed = fake({ key: K0, retired: [] });
  const forged = memoryPinFile();
  // Its own device memory is its own to set: every write claims a counter far above the real file's.
  let calls = 0;
  forged.seen = async () => (calls++ % 2 === 0 ? 0 : 1_000_000);
  usePinFile(removed, forged, COLLECTION_PINS_PATH);
  await pinCollection(removed, id, { ownerKey: evilOwner, floor: 1 });
  store.file = { bytes: (forged.file as { bytes: Uint8Array }).bytes, rev: 'planted' };

  const got = await collectionPins(owner).then(
    (pins) => pins.get(id)?.ownerKey,
    (e: unknown) => code(e),
  );
  assert.notEqual(got, evilOwner, 'the planted owner key was taken as the pin');
});
