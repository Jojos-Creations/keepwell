/** Rotation: revoking a device replaces the account key, reaches the others without it, and survives a crash. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SyncError, createLockedSpace, createSync, memoryKeyStore, memorySyncProvider, readLockedCard, sealLockedSpace, tiamat, unlockLockedSpace } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';
import { accountFileOf, keyIdOf, readRosterEntry, rosterEntryOf } from '../src/account.js';
import { openHandover, openRetired, sealHandover, sealRetired } from '../src/rotation.js';
import { sealedProvider } from '../src/sealed.js';
import { vaultIdOf } from '../src/vault.js';
import { tiamatServer } from './tiamatServer.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
type Memory = ReturnType<typeof memorySyncProvider>;
const json = (p: Memory, name: string) => JSON.parse(Buffer.from(p.files.get(name)?.bytes ?? new Uint8Array()).toString());
const names = (p: Memory, under: string) => [...p.files.keys()].filter((n) => n.startsWith(under)).sort();
const put = (p: SyncProvider & { files?: Memory['files'] }, name: string, value: unknown) =>
  p.write('t', name, new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)), p.files?.get(name)?.rev ?? null, 1);
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
// `notes.json` as a file name: the engine percent-encodes the dot.
const FILE = 'notes%2Ejson';

/**
 * A provider that throws once, the first time `when` matches a write, to stand in for a crash between two steps; or,
 * with `before`, runs another device's call just before that write.
 */
function crashing(inner: Memory) {
  let trap: { when: (name: string) => boolean; before?: () => Promise<unknown> } | null = null;
  const provider: Memory & { crashOn(when: (name: string) => boolean, before?: () => Promise<unknown>): void } = {
    ...inner,
    files: inner.files,
    crashOn(when, before) {
      trap = before ? { when, before } : { when };
    },
    async write(token, name, bytes, ifRev, modifiedAt) {
      const t = trap;
      if (t?.when(name)) {
        trap = null;
        if (!t.before) throw new Error(`crash before writing ${name}`);
        await t.before();
      }
      return inner.write(token, name, bytes, ifRev, modifiedAt);
    },
  };
  return provider;
}

async function device(provider: SyncProvider, clock = { t: 1_767_225_600_000 }) {
  const kv = memoryKv();
  const keyStore = memoryKeyStore();
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return Object.assign(sync, { kv, keyStore });
}

/** Mac sets up; iPad and Phone pair from it. */
async function three(provider: SyncProvider = memorySyncProvider(), make = device) {
  const clock = { t: 1_767_225_600_000 };
  const a = await make(provider, clock);
  const recovery = await a.setUpAccountKey('Mac');
  const pair = async (name: string) => {
    clock.t += 1000;
    const d = await make(provider, clock);
    const { code } = await d.requestPairing(name);
    await a.approvePairing(code);
    assert.equal(await d.checkPairing(), 'paired');
    return d;
  };
  const b = await pair('iPad');
  const c = await pair('Phone');
  // Every device reads the roster once, as a devices screen does, and pins the others' keys.
  for (const d of [a, b, c]) await d.devices();
  return { provider, clock, a, b, c, recovery };
}

test('revoking a device hands the new keys to the others without the recovery code, and leaves it on a retired key', async () => {
  const { provider, a, b, c } = await three();
  const old = await a.accountKey();
  const oldVault = await a.vaultKey();
  const bId = (await b.deviceId()).toLowerCase();
  const cId = (await c.deviceId()).toLowerCase();
  const result = await a.revokeDevices([bId]);
  assert.match(result.recoveryCode, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{1,4}){6}$/);
  assert.deepEqual([result.revoked, result.reached, result.unreached, result.pinRemoved], [[bId], [cId], [], false]);

  const fresh = await a.accountKey();
  assert.ok(!same(fresh, old), 'a new account key');
  assert.ok(!same(await a.vaultKey(), oldVault), 'and a new vault key');
  const account = json(provider as Memory, 'keys/account.json');
  assert.deepEqual(account.retired, [await keyIdOf(old)]);
  assert.equal(account.keyId, await keyIdOf(fresh));

  assert.equal(await c.keyStatus(), 'paired', 'the phone takes the new key on its next call');
  assert.ok(same(await c.accountKey(), fresh));
  assert.ok(same(await c.vaultKey(), await a.vaultKey()), 'its vault stays open, as it was');
  assert.deepEqual(names(provider as Memory, 'keys/handover/'), [], 'the handover is gone once taken');

  assert.equal(await b.keyStatus(), 'rotated');
  await assert.rejects(b.accountKey(), isCode('not-paired'));
  await assert.rejects(b.devices(), isCode('not-paired'));
  assert.deepEqual((await c.devices()).map((d) => [d.name, d.signed, d.keyed]), [['Mac', true, true], ['Phone', true, true]]);
  assert.ok(!c.keyStore.keys.has(await keyIdOf(old)), 'the phone forgets the old key');
  const retired = await c.retiredKeys();
  assert.deepEqual(retired.keys.map((r) => r.keyId), [await keyIdOf(old)]);
  assert.ok(same(retired.keys[0]?.accountKey ?? new Uint8Array(), old));
  assert.ok(same(retired.keys[0]?.vaultKey ?? new Uint8Array(), oldVault));
});

test('after revocation the revoked device cannot open anything sealed under the new keys', async () => {
  const { a, b } = await three();
  const oldKey = await b.accountKey();
  const oldVault = await b.vaultKey();
  await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  const space = await createLockedSpace({ accountKey: await a.accountKey(), vaultKey: await a.vaultKey(), spaceId: 'work' });
  const { bytes } = await sealLockedSpace(space, { name: 'Work', card: { panels: 3 }, body: new TextEncoder().encode('secret plans') });
  await a.push({ name: 'space-work', bytes });
  await assert.rejects(readLockedCard(bytes, oldKey), isCode('not-paired'));
  await assert.rejects(unlockLockedSpace(bytes, { accountKey: oldKey, vaultKey: oldVault }), isCode('not-paired'));
  const stream = { key: (await a.accountKey()).slice() };
  await a.appendChunks('history', [new TextEncoder().encode('visited bank.example')], stream);
  const chunks = await a.listChunks('history');
  await assert.rejects(a.readChunks(chunks, { key: oldKey }), isCode('unreadable'));
});

test("the revoked device's locked spaces and key changes are refused by the others", async () => {
  const { provider, a, b, c } = await three();
  const bId = (await b.deviceId()).toLowerCase();
  const oldKey = await b.accountKey();
  const oldVault = await b.vaultKey();
  const before = await createLockedSpace({ accountKey: oldKey, vaultKey: oldVault, spaceId: 'old' });
  const kept = await sealLockedSpace(before, { name: 'Old', card: {}, body: new Uint8Array([1]) });
  await a.push({ name: 'space-old', bytes: kept.bytes });
  await a.revokeDevices([bId]);
  const retired = await c.retiredKeys();
  const current = { accountKey: await c.accountKey(), vaultKey: await c.vaultKey() };

  // A space that was in the folder at the rotation still opens under the retired key, flagged for re-keying.
  const opened = await unlockLockedSpace(kept.bytes, { ...current, retired });
  assert.equal(opened.retired, true);
  await assert.rejects(sealLockedSpace(opened.space, { name: 'Old', card: {}, body: new Uint8Array([2]) }), TypeError);
  const resaved = await sealLockedSpace(opened.space, { name: 'Old', card: {}, body: new Uint8Array([2]) }, current);
  assert.equal((await readLockedCard(resaved.bytes, current.accountKey)).retired, false, 'saved under the current keys');
  await assert.rejects(readLockedCard(resaved.bytes, oldKey), isCode('not-paired'), 'which the revoked device cannot open');

  // A space the revoked device seals under its old key afterwards is not one the folder held. It runs in its own
  // process, which never saw the rotation, so the published version stands in for it.
  const elsewhere = await import('keepwell-0.1.0');
  const planted = await elsewhere.sealLockedSpace(await elsewhere.createLockedSpace({ accountKey: oldKey, vaultKey: oldVault, spaceId: 'old' }), { name: 'Old', card: {}, body: new Uint8Array([9]) });
  await assert.rejects(readLockedCard(planted.bytes, current.accountKey, undefined, retired), isCode('unreadable'));
  await assert.rejects(unlockLockedSpace(planted.bytes, { ...current, retired }), isCode('unreadable'));

  // The revoked device still has its own device key, which the phone pinned: it signs a key change of its own.
  const memory = provider as Memory;
  const rogue = crypto.getRandomValues(new Uint8Array(32));
  const rogueVault = crypto.getRandomValues(new Uint8Array(32));
  const rogueId = await keyIdOf(rogue);
  const cId = (await c.deviceId()).toLowerCase();
  const bDevice = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'X25519', d: Buffer.from((await b.keyStore.get(`device:${bId}`)) ?? []).toString('base64url'), x: (await b.kv.get('sync:memory:devicekey')) ?? '' }, { name: 'X25519' }, false, ['deriveBits']);
  const ephemeral = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
  const cPub = json(memory, `devices/${cId}.json`).pub;
  const handover = await sealHandover({ deviceId: cId, from: bId, revoked: [], unreached: [], key: rogue, vaultKey: rogueVault, oldVaultKey: current.vaultKey, devicePub: cPub, sender: bDevice, ephemeral });
  await put(memory, `keys/handover/${rogueId}/${cId}.json`, handover);
  await put(memory, 'keys/account.json', await accountFileOf(rogue, { keyId: rogueId, vaultId: await vaultIdOf(rogueVault), pin: null, retired: [await keyIdOf(current.accountKey)] }));
  assert.equal(await c.keyStatus(), 'rotated', 'the phone does not take a key from a device it saw revoked');
  await assert.rejects(c.accountKey(), isCode('not-paired'));
  assert.ok(!c.keyStore.keys.has(rogueId));
});

test('a revoked device cannot pair, approve or recover with what it kept', async () => {
  const { provider, clock, a, b, recovery } = await three();
  const memory = provider as Memory;
  const oldRecoveryFile = json(memory, 'keys/recovery.sealed');
  const { recoveryCode } = await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  await assert.rejects(b.recoverAccountKey(recovery, 'iPad'), isCode('wrong-code'), 'the old code opens nothing current');
  // Restored from the provider's history, the old file still opens with the old code, to a retired key.
  await put(memory, 'keys/recovery.sealed', oldRecoveryFile);
  await assert.rejects(b.recoverAccountKey(recovery, 'iPad'), isCode('wrong-code'));
  const fresh = await device(provider, clock);
  await assert.rejects(fresh.recoverAccountKey(recovery, 'Thief'), isCode('wrong-code'));
  const { code } = await fresh.requestPairing('Thief');
  await assert.rejects(b.approvePairing(code), isCode('not-paired'), 'the revoked device cannot let anyone in');
  await assert.rejects(b.revokeDevices([(await a.deviceId()).toLowerCase()]), isCode('not-paired'), 'nor revoke the others');
  // The new code works, for a device that lost everything.
  await a.newRecoveryCode();
  const later = await device(provider, clock);
  await assert.rejects(later.recoverAccountKey(recoveryCode, 'Laptop'), isCode('wrong-code'), 'a newer code replaced it');
});

test('the new recovery code brings back the key, the vault and the retired keys', async () => {
  const { provider, clock, a, b } = await three();
  const old = await a.accountKey();
  const { recoveryCode } = await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  const d = await device(provider, clock);
  await d.recoverAccountKey(recoveryCode, 'Laptop');
  assert.ok(same(await d.accountKey(), await a.accountKey()));
  assert.ok(same(await d.vaultKey(), await a.vaultKey()));
  assert.ok(same((await d.retiredKeys()).keys[0]?.accountKey ?? new Uint8Array(), old));
});

test('remaining devices keep syncing and pairing after a revocation', async () => {
  const { provider, clock, a, b, c } = await three();
  await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  clock.t += 1000;
  const e = await device(provider, clock);
  const { code } = await e.requestPairing('Laptop');
  await c.approvePairing(code);
  assert.equal(await e.checkPairing(), 'paired');
  assert.ok(same(await e.accountKey(), await a.accountKey()));
  assert.deepEqual((await a.devices()).map((d) => d.name), ['Mac', 'Phone', 'Laptop']);
  // A second rotation, from the phone this time, reaches the laptop it paired and the Mac.
  const second = await c.revokeDevices([(await e.deviceId()).toLowerCase()]);
  assert.deepEqual(second.reached, [(await a.deviceId()).toLowerCase()]);
  assert.equal(await a.keyStatus(), 'paired');
  assert.equal((await a.retiredKeys()).keys.length, 2, 'both earlier keys stay readable');
  assert.equal(await e.keyStatus(), 'rotated');
});

test('a device on an older version, without a device key, is not reached and pairs again', async () => {
  const { provider, a, b, c } = await three();
  const memory = provider as Memory;
  const cId = (await c.deviceId()).toLowerCase();
  // As a 0.1 device: no key pair, and an entry signed without one.
  const entry = json(memory, `devices/${cId}.json`);
  await c.keyStore.delete(`device:${cId}`);
  await c.kv.set('sync:memory:devicekey', '');
  await put(memory, `devices/${cId}.json`, await rosterEntryOf(await a.accountKey(), { id: cId, name: entry.name, pairedAt: entry.pairedAt }));
  assert.deepEqual((await a.devices()).filter((d) => !d.keyed).map((d) => [d.name, d.signed]), [['Phone', true]]);
  const result = await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  assert.deepEqual(result.unreached, [cId]);
  assert.equal(await c.keyStatus(), 'rotated');
  // It pairs again, and is keyed from then on.
  const { code } = await c.requestPairing('Phone');
  await a.approvePairing(code);
  assert.equal(await c.checkPairing(), 'paired');
  assert.ok(same(await c.accountKey(), await a.accountKey()));
  assert.equal((await a.devices()).find((d) => d.deviceId === cId)?.keyed, true);
});

test('an entry whose key changed since this device first saw it is not reached', async () => {
  const { provider, a, b, c } = await three();
  const memory = provider as Memory;
  const cId = (await c.deviceId()).toLowerCase();
  const path = `devices/${cId}.json`;
  const entry = json(memory, path);
  // Whoever learned the account key signs the phone's entry with a key pair of their own.
  const attacker = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const pub = Buffer.from(await crypto.subtle.exportKey('raw', attacker.publicKey)).toString('base64url');
  await put(memory, path, await rosterEntryOf(await a.accountKey(), { id: cId, name: entry.name, pairedAt: entry.pairedAt, pub }));
  const phone = (await a.devices()).find((d) => d.deviceId === cId);
  assert.deepEqual([phone?.signed, phone?.keyed], [false, false]);
  const result = await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  assert.deepEqual(result.unreached, [cId]);
  assert.deepEqual(result.reached, []);
  assert.deepEqual(names(memory, 'keys/handover/'), [], 'nothing was sealed to the planted key');
  const phoneAfter = (await a.devices()).find((d) => d.deviceId === cId);
  assert.deepEqual([phoneAfter?.signed, phoneAfter?.keyed], [false, false], 'the rotation does not sign the planted entry under the new account key');
  assert.equal(await c.keyStatus(), 'rotated', 'the phone pairs again');
});

test('a PIN is kept when given, removed when null, and asked for when missing', async () => {
  const argon2id = async ({ password }: { password: Uint8Array }) => new Uint8Array(32).fill(password[0] ?? 0);
  const params = { memoryKiB: 19_456, iterations: 2, parallelism: 1 };
  const { a, b, c } = await three();
  await a.setVaultPin({ pin: '1234', argon2id, params });
  const bId = (await b.deviceId()).toLowerCase();
  await assert.rejects(a.revokeDevices([bId]), isCode('locked'));
  await assert.rejects(a.revokeDevices([bId], { pin: { pin: '9999', argon2id } }), isCode('wrong-code'));
  const kept = await a.revokeDevices([bId], { pin: { pin: '1234', argon2id } });
  assert.equal(kept.pinRemoved, false);
  await c.lockVault();
  assert.equal(await c.keyStatus(), 'paired');
  await c.unlockVault('1234', { argon2id });
  assert.ok(same(await c.vaultKey(), await a.vaultKey()), 'a locked device opens the new vault with the PIN');
  const removed = await c.revokeDevices([(await a.deviceId()).toLowerCase()], { pin: null });
  assert.equal(removed.pinRemoved, true);
  assert.equal((await c.vaultStatus()).pin, false);
});

test('a device whose vault is locked takes the new account key, and needs the PIN for the new vault', async () => {
  const argon2id = async ({ password }: { password: Uint8Array }) => new Uint8Array(32).fill(password[0] ?? 0);
  const { a, b, c } = await three();
  await a.setVaultPin({ pin: '1234', argon2id, params: { memoryKiB: 19_456, iterations: 2, parallelism: 1 } });
  await c.lockVault();
  await a.revokeDevices([(await b.deviceId()).toLowerCase()], { pin: { pin: '1234', argon2id } });
  assert.equal(await c.keyStatus(), 'paired');
  assert.deepEqual((await c.vaultStatus()).unlocked, false, 'the handover gives the new vault only to a device that had the old one open');
  await c.unlockVault('1234', { argon2id });
  assert.ok(same(await c.vaultKey(), await a.vaultKey()));
});

test('revocation needs the vault open, at least one device, and never this one', async () => {
  const { a, b } = await three();
  await assert.rejects(a.revokeDevices([]), isCode('invalid-name'));
  await assert.rejects(a.revokeDevices([(await a.deviceId()).toLowerCase()]), isCode('invalid-name'));
  await assert.rejects(a.revokeDevices(['../keys']), isCode('invalid-name'));
  await a.lockVault();
  await assert.rejects(a.revokeDevices([(await b.deviceId()).toLowerCase()]), isCode('locked'));
  assert.equal(await b.keyStatus(), 'paired', 'nothing changed');
});

test('a crash before the commit leaves the account as it was, and the next call finishes the rotation', async () => {
  const provider = crashing(memorySyncProvider());
  const { a, b, c } = await three(provider);
  const old = await a.accountKey();
  const bId = (await b.deviceId()).toLowerCase();
  provider.crashOn((name) => name === 'keys/account.json');
  await assert.rejects(a.revokeDevices([bId]), /crash/);
  assert.equal(await b.keyStatus(), 'paired', 'not committed: every device still works');
  assert.ok(same(await c.accountKey(), old));
  const result = await a.revokeDevices([]);
  assert.deepEqual(result.revoked, [bId], 'the call resumes the unfinished revocation');
  assert.equal(await b.keyStatus(), 'rotated');
  assert.equal(await c.keyStatus(), 'paired');
});

test('a crash after the commit reads correctly on the other devices, and the next call finishes it', async () => {
  const provider = crashing(memorySyncProvider());
  const { a, b, c } = await three(provider);
  const bId = (await b.deviceId()).toLowerCase();
  provider.crashOn((name) => name === 'keys/recovery.sealed');
  await assert.rejects(a.revokeDevices([bId]), /crash/);
  assert.equal(await c.keyStatus(), 'paired', 'the phone takes the committed key already');
  assert.equal(await b.keyStatus(), 'rotated');
  const result = await a.revokeDevices([]);
  assert.match(result.recoveryCode, /^[0-9A-Z-]{32}$/);
  assert.deepEqual(names(provider, 'keys/retired/').length, 1);
  const d = await device(provider);
  await d.recoverAccountKey(result.recoveryCode, 'Laptop');
  assert.ok(same(await d.accountKey(), await c.accountKey()));
});

test('two devices revoking at once: the first commit wins, the other cleans up and reports a conflict', async () => {
  const provider = crashing(memorySyncProvider());
  const { a, b, c } = await three(provider);
  const bId = (await b.deviceId()).toLowerCase();
  provider.crashOn((name) => name === 'keys/account.json');
  await assert.rejects(a.revokeDevices([bId]), /crash/);
  const staged = names(provider, 'keys/handover/');
  assert.ok(staged.length > 0, 'the Mac staged a handover');
  await c.revokeDevices([bId]);
  await assert.rejects(a.revokeDevices([]), isCode('conflict'));
  for (const name of staged) assert.ok(!provider.files.has(name), `${name} was cleaned up`);
  assert.equal(await a.keyStatus(), 'paired', "the Mac takes the phone's key");
  assert.ok(same(await a.accountKey(), await c.accountKey()));
  assert.equal(await b.keyStatus(), 'rotated');
});

test("a rotation another device commits between this one's staging and its commit wins, and this one cleans up", async () => {
  const provider = crashing(memorySyncProvider());
  const { a, b, c } = await three(provider);
  const bId = (await b.deviceId()).toLowerCase();
  // The phone's whole rotation lands just before the Mac writes its account file.
  provider.crashOn((name) => name === 'keys/account.json', () => c.revokeDevices([bId]));
  await assert.rejects(a.revokeDevices([bId]), isCode('conflict'));
  assert.equal(await a.keyStatus(), 'paired');
  assert.deepEqual(names(provider, 'keys/handover/'), [], "the Mac's staged handovers are gone, and the phone's were taken");
  assert.ok(same(await a.accountKey(), await c.accountKey()), "the Mac holds the phone's key");
  assert.equal(await b.keyStatus(), 'rotated');
});

test('an account file that changes while the rotation stages is a conflict: nothing is committed and nothing staged stays', async () => {
  const provider = crashing(memorySyncProvider());
  const { a, b, c } = await three(provider);
  const old = await a.accountKey();
  const bId = (await b.deviceId()).toLowerCase();
  // Another device rewrites the account file, as a PIN change does, once the Mac has begun writing handovers.
  provider.crashOn(
    (name) => name.startsWith('keys/handover/'),
    async () => {
      const file = provider.files.get('keys/account.json');
      await put(provider, 'keys/account.json', Buffer.from(file?.bytes ?? []).toString());
    },
  );
  await assert.rejects(a.revokeDevices([bId]), isCode('conflict'));
  assert.equal(json(provider, 'keys/account.json').keyId, await keyIdOf(old), 'the account key is unchanged');
  assert.deepEqual([...names(provider, 'keys/handover/'), ...names(provider, 'keys/retired/')], [], 'no handover or retired file is left');
  assert.equal(await b.keyStatus(), 'paired');
  assert.ok(same(await c.accountKey(), old));
  const result = await a.revokeDevices([bId]);
  assert.deepEqual(result.revoked, [bId], 'a fresh call revokes');
  assert.equal(await b.keyStatus(), 'rotated');
});

test("a handover is taken only when its key id is the account file's and the file's MAC checks under the handed key", async () => {
  const { provider, b, c } = await three();
  const memory = provider as Memory;
  const bId = (await b.deviceId()).toLowerCase();
  const cId = (await c.deviceId()).toLowerCase();
  const k0 = await b.accountKey();
  const v0 = await b.vaultKey();
  const cDevice = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'X25519', d: Buffer.from((await c.keyStore.get(`device:${cId}`)) ?? []).toString('base64url'), x: (await c.kv.get('sync:memory:devicekey')) ?? '' }, { name: 'X25519' }, false, ['deriveBits']);
  const bPub = json(memory, `devices/${bId}.json`).pub;
  // The phone is pinned on the iPad, so a handover it seals opens there; only the checks after opening stand in the way.
  const handTo = async (key: Uint8Array, vaultKey: Uint8Array, at: string) => {
    const ephemeral = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
    await put(memory, `keys/handover/${at}/${bId}.json`, await sealHandover({ deviceId: bId, from: cId, revoked: [], unreached: [], key, vaultKey, oldVaultKey: v0, devicePub: bPub, sender: cDevice, ephemeral }));
  };
  const retired = [await keyIdOf(k0)];
  const x = crypto.getRandomValues(new Uint8Array(32));
  const xVault = crypto.getRandomValues(new Uint8Array(32));
  const xId = await keyIdOf(x);
  const xVaultId = await vaultIdOf(xVault);

  // The account file names another key id, though the handed key signs it.
  const yId = await keyIdOf(crypto.getRandomValues(new Uint8Array(32)));
  await handTo(x, xVault, yId);
  await put(memory, 'keys/account.json', await accountFileOf(x, { keyId: yId, vaultId: xVaultId, pin: null, retired }));
  assert.equal(await b.keyStatus(), 'rotated', 'a handover of another key id is refused');

  // The account file names the handed key's id, but another key signed it.
  await handTo(x, xVault, xId);
  await put(memory, 'keys/account.json', await accountFileOf(crypto.getRandomValues(new Uint8Array(32)), { keyId: xId, vaultId: xVaultId, pin: null, retired }));
  assert.equal(await b.keyStatus(), 'rotated', 'an account file the handed key does not sign is refused');
  assert.ok(!b.keyStore.keys.has(xId));

  // Control: the same handover under a file the handed key signs is taken, so the two refusals came from the checks.
  await put(memory, 'keys/account.json', await accountFileOf(x, { keyId: xId, vaultId: xVaultId, pin: null, retired }));
  assert.equal(await b.keyStatus(), 'paired');
  assert.ok(same(await b.accountKey(), x));
});

test('an entry planted after staging read the roster is not signed under the new key', async () => {
  const provider = crashing(memorySyncProvider());
  const { a, b } = await three(provider);
  const bId = (await b.deviceId()).toLowerCase();
  const k0 = await b.accountKey();
  const planted = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const pub = Buffer.from(await crypto.subtle.exportKey('raw', planted.publicKey)).toString('base64url');
  provider.crashOn(
    (name) => name === 'keys/account.json',
    async () => put(provider, 'devices/ghost.json', await rosterEntryOf(k0, { id: 'ghost', name: 'Laptop', pairedAt: 1, pub })),
  );
  await a.revokeDevices([bId]);
  const ghost = (await a.devices()).find((d) => d.deviceId === 'ghost');
  assert.deepEqual([ghost?.signed, ghost?.keyed], [false, false]);
});

test('a locked space written once handovers appear is not one the retired key opens', async () => {
  const provider = crashing(memorySyncProvider());
  const { a, b, c } = await three(provider);
  const bId = (await b.deviceId()).toLowerCase();
  const k0 = await b.accountKey();
  const v0 = await b.vaultKey();
  const elsewhere = await import('keepwell-0.1.0');
  const late = await elsewhere.sealLockedSpace(await elsewhere.createLockedSpace({ accountKey: k0, vaultKey: v0, spaceId: 'late' }), { name: 'Late', card: {}, body: new Uint8Array([7]) });
  // The revoked device sees the first handover and answers with a space under the key about to retire.
  provider.crashOn(
    (name) => name.startsWith('keys/handover/'),
    async () => provider.write('t', 'space-late', late.bytes, null, 1),
  );
  await a.revokeDevices([bId]);
  assert.ok(provider.files.has('space-late'), 'it landed during the rotation');
  const current = { accountKey: await c.accountKey(), vaultKey: await c.vaultKey() };
  await assert.rejects(unlockLockedSpace(late.bytes, { ...current, retired: await c.retiredKeys() }), isCode('unreadable'));
});

const pubOf = async () => {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  return Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url');
};

/** The Mac sets up and pairs the Watch and the Phone; the iPad pairs from the Watch, after the Mac last read the roster. */
async function iPadFromWatch() {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const pairFrom = async (approver: Device, name: string) => {
    clock.t += 1000;
    const d = await device(provider, clock);
    const { code } = await d.requestPairing(name);
    await approver.approvePairing(code);
    assert.equal(await d.checkPairing(), 'paired');
    return d;
  };
  const mac = await device(provider, clock);
  await mac.setUpAccountKey('Mac');
  const watch = await pairFrom(mac, 'Watch');
  const phone = await pairFrom(mac, 'Phone');
  await mac.devices();
  const ipad = await pairFrom(watch, 'iPad');
  await watch.devices();
  return { provider, clock, mac, watch, phone, ipad };
}
type Device = Awaited<ReturnType<typeof device>>;
const idOf = async (d: Device) => (await d.deviceId()).toLowerCase();

test('a device left unreached pairs again and is confirmed, and reached, on a device that did not approve it', async () => {
  const { clock, mac, watch, phone, ipad } = await iPadFromWatch();
  const ipadId = await idOf(ipad);
  const first = await mac.revokeDevices([await idOf(phone)]);
  assert.deepEqual(first.unreached, [ipadId], 'the Mac had not pinned the iPad before the call');
  assert.equal(await watch.keyStatus(), 'paired');
  assert.equal(await ipad.keyStatus(), 'rotated');
  clock.t += 11 * 60_000;
  // As the README says: it pairs again, here from the Mac, and is looked at well after the approval.
  const { code } = await ipad.requestPairing('iPad');
  await mac.approvePairing(code);
  assert.equal(await ipad.checkPairing(), 'paired');
  clock.t += 11 * 60_000;
  for (const d of [mac, watch]) {
    const seen = (await d.devices()).find((x) => x.deviceId === ipadId);
    assert.deepEqual([seen?.signed, seen?.keyed], [true, true]);
  }
  const later = await watch.revokeDevices([await idOf(mac)]);
  assert.deepEqual([later.reached, later.unreached], [[ipadId], []]);
  assert.ok(same(await ipad.accountKey(), await watch.accountKey()));
});

test('a device that recovers on the same install keeps its device key, so the others still reach it', async () => {
  const { provider, a, b, c } = await three();
  const bId = (await b.deviceId()).toLowerCase();
  const code = await a.newRecoveryCode();
  const pub = json(provider as Memory, `devices/${bId}.json`).pub;
  for (const k of [...b.keyStore.keys.keys()]) if (!k.startsWith('device:')) await b.keyStore.delete(k);
  await b.kv.set('sync:memory:held', '');
  assert.notEqual(await b.keyStatus(), 'paired');
  await b.recoverAccountKey(code, 'iPad');
  assert.equal(json(provider as Memory, `devices/${bId}.json`).pub, pub);
  const seen = (await c.devices()).find((d) => d.deviceId === bId);
  assert.deepEqual([seen?.signed, seen?.keyed], [true, true]);
  const result = await c.revokeDevices([(await a.deviceId()).toLowerCase()]);
  assert.deepEqual(result.reached, [bId]);
});

test('after a rotation a pin is confirmed under the new key, so an entry re-signed under it does not move the pin', async () => {
  const { provider, a, b, c } = await three();
  const memory = provider as Memory;
  const cId = (await c.deviceId()).toLowerCase();
  await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  // The phone, still trusted, takes the new key; whoever later steals it could re-sign the Mac's entry under it.
  const k1 = await c.accountKey();
  const aId = (await a.deviceId()).toLowerCase();
  const macEntry = json(memory, `devices/${aId}.json`);
  await put(memory, `devices/${aId}.json`, await rosterEntryOf(k1, { id: aId, name: macEntry.name, pairedAt: macEntry.pairedAt, pub: await pubOf() }));
  const seen = (await c.devices()).find((d) => d.deviceId === aId);
  assert.deepEqual([seen?.signed, seen?.keyed], [false, false], "the phone's pin for the Mac holds");
  // The Mac, which rotated, holds its pin for the phone too.
  const phoneEntry = json(memory, `devices/${cId}.json`);
  await put(memory, `devices/${cId}.json`, await rosterEntryOf(k1, { id: cId, name: phoneEntry.name, pairedAt: phoneEntry.pairedAt, pub: await pubOf() }));
  const onMac = (await a.devices()).find((d) => d.deviceId === cId);
  assert.deepEqual([onMac?.signed, onMac?.keyed], [false, false], "the Mac's pin for the phone holds");
});

test('in the gap after an approval, a new entry carrying another key is not pinned', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const mac = await device(provider, clock);
  await mac.setUpAccountKey('Mac');
  clock.t += 1000;
  const thief = await device(provider, clock);
  const req = await thief.requestPairing('Phone');
  await mac.approvePairing(req.code);
  await thief.checkPairing();
  await mac.devices();
  const k0 = await thief.accountKey();
  // A replacement is paired while the lost phone is still paired; the thief re-signs it before the Mac looks again.
  clock.t += 1000;
  const ipad = await device(provider, clock);
  const { code } = await ipad.requestPairing('iPad');
  await mac.approvePairing(code);
  await ipad.checkPairing();
  const ipadId = (await ipad.deviceId()).toLowerCase();
  const entry = json(provider, `devices/${ipadId}.json`);
  await put(provider, `devices/${ipadId}.json`, await rosterEntryOf(k0, { id: ipadId, name: entry.name, pairedAt: entry.pairedAt, pub: await pubOf() }));
  assert.equal((await mac.devices()).find((d) => d.deviceId === ipadId)?.keyed, false);
  const result = await mac.revokeDevices([(await thief.deviceId()).toLowerCase()]);
  assert.deepEqual([result.reached, result.unreached], [[], [ipadId]]);
});

test('an account call notes the retired key ids it reads, so a space under one refuses to save without current keys', async () => {
  const { provider, a } = await three();
  const k0 = await a.accountKey();
  // A retired id this process has not met in any rotation or handover: only the account call can note it.
  const gone = crypto.getRandomValues(new Uint8Array(32));
  const vault = await a.vaultKey();
  const space = await createLockedSpace({ accountKey: gone, vaultKey: vault, spaceId: 'old' });
  const content = { name: 'Old', card: {}, body: new Uint8Array([1]) };
  await sealLockedSpace(space, content);
  const account = json(provider as Memory, 'keys/account.json');
  await put(provider as Memory, 'keys/account.json', await accountFileOf(k0, { keyId: account.keyId, vaultId: account.vaultId, pin: null, retired: [await keyIdOf(gone)] }));
  await a.accountKey();
  await assert.rejects(sealLockedSpace(space, content), TypeError);
});

test('removing a device drops its pin, so an entry it signs again with a new key is confirmed', async () => {
  const { provider, a, b } = await three();
  const bId = (await b.deviceId()).toLowerCase();
  const k0 = await a.accountKey();
  const entry = json(provider as Memory, `devices/${bId}.json`);
  const signAgain = async () => put(provider as Memory, `devices/${bId}.json`, await rosterEntryOf(k0, { id: bId, name: entry.name, pairedAt: entry.pairedAt, pub: await pubOf() }));
  await signAgain();
  assert.equal((await a.devices()).find((d) => d.deviceId === bId)?.keyed, false, 'a moved key is not confirmed');
  await a.removeDevice(bId);
  await signAgain();
  assert.equal((await a.devices()).find((d) => d.deviceId === bId)?.keyed, true);
});

/** A provider whose revisions count from 1 again when a file is deleted and made anew, as Google Drive's do. */
function restartingRevisions(inner: Memory): SyncProvider & { files: Memory['files'] } {
  const count = new Map<string, number>();
  const innerRev = new Map<string, string>();
  const outer = (name: string, rev: string) => {
    if (innerRev.get(name) !== rev) {
      innerRev.set(name, rev);
      count.set(name, (count.get(name) ?? 0) + 1);
    }
    return String(count.get(name));
  };
  return {
    ...inner,
    files: inner.files,
    list: async (token) => (await inner.list(token)).map((e) => ({ ...e, rev: outer(e.name, e.rev) })),
    read: async (token, name) => {
      const f = await inner.read(token, name);
      return f && { ...f, rev: outer(name, f.rev) };
    },
    write: async (token, name, bytes, ifRev, modifiedAt) => outer(name, await inner.write(token, name, bytes, ifRev === null ? null : (innerRev.get(name) ?? ifRev), modifiedAt)),
    remove: async (token, name) => {
      await inner.remove(token, name);
      count.delete(name);
      innerRev.delete(name);
    },
  };
}

test('an entry deleted and made again under a revision it had before is read again', async () => {
  const provider = restartingRevisions(memorySyncProvider());
  const { a, b, clock } = await three(provider);
  const bId = (await b.deviceId()).toLowerCase();
  const k0 = await a.accountKey();
  const entry = json(provider as unknown as Memory, `devices/${bId}.json`);
  await a.removeDevice(bId);
  // The iPad signs itself in again with a new key, at the first revision once more.
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const pub = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url');
  clock.t += 5000;
  await provider.write('t', `devices/${bId}.json`, new TextEncoder().encode(await rosterEntryOf(k0, { id: bId, name: entry.name, pairedAt: entry.pairedAt, pub })), null, clock.t);
  assert.equal((await provider.list('t')).find((e) => e.name === `devices/${bId}.json`)?.rev, '1', 'the revision repeats');
  assert.equal((await a.devices()).find((d) => d.deviceId === bId)?.keyed, true);
  const result = await a.revokeDevices([(await a.devices()).find((d) => d.name === 'Phone')?.deviceId as string]);
  assert.deepEqual(result.reached, [bId]);
  const handover = provider.files.get(`keys/handover/${json(provider as unknown as Memory, 'keys/account.json').keyId}/${bId}.json`);
  const aPub = json(provider as unknown as Memory, `devices/${(await a.deviceId()).toLowerCase()}.json`).pub;
  assert.ok(handover && (await openHandover(Buffer.from(handover.bytes).toString(), { deviceId: bId, own: pair.privateKey, senderPub: aPub })), 'sealed to the key the entry holds now');
});

async function tiamatDevice(server: ReturnType<typeof tiamatServer>, clock = { t: 1_767_225_600_000 }, fetchFn: typeof fetch = server.fetch) {
  const kv = memoryKv();
  const keyStore = memoryKeyStore();
  const sync = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: fetchFn }), kv, keyStore, redirectUri: 'https://app.example/cb', fetch: fetchFn, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return Object.assign(sync, { kv, keyStore });
}

test('on Tiamat Drive every file is sealed again, and the revoked device can neither read nor write', async () => {
  const server = tiamatServer();
  const { a, b, c } = await three(undefined as unknown as SyncProvider, async (_p, clock) => tiamatDevice(server, clock));
  await a.push({ name: 'notes.json', text: 'before' });
  await a.appendChunks('history', [new TextEncoder().encode('visited bank.example')]);
  assert.deepEqual((await c.pull()).map((d) => d.text), ['before']);
  const oldKey = await b.accountKey();
  const before = new Set(server.objects.keys());
  await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  await a.push({ name: 'notes.json', text: 'after' });

  const raw = tiamat({ clientId: 'browser-app', fetch: server.fetch });
  const asOld = sealedProvider(raw, async () => oldKey, 'browser');
  const sealedNames = [...server.objects.keys()].filter((n) => !n.includes('/'));
  for (const name of sealedNames) assert.ok(!before.has(name) || server.objects.get(name)?.bytes.length === 1, 'every old file is gone or a one-byte marker');
  await assert.rejects(asOld.read('a', FILE), isCode('unreadable'), 'the old key reads the marker, not the new content');
  await assert.rejects(b.pull(), isCode('not-paired'), 'the revoked device is told it was cut off');
  await assert.rejects(b.push({ name: 'notes.json', text: 'from the thief' }), isCode('not-paired'));

  // Whatever it writes under the old key by hand, the others never see.
  await asOld.write('a', 'planted%2Ejson', new TextEncoder().encode('planted'), null, 1);
  const docs = await c.pull();
  assert.deepEqual(docs.map((d) => [d.name, d.text]), [['notes.json', 'after']]);
  assert.deepEqual((await c.documents()).sort(), ['notes.json']);
  const chunks = await c.listChunks('history');
  assert.deepEqual((await c.readChunks(chunks)).map((x) => x && Buffer.from(x).toString()), ['visited bank.example'], 'streams moved too');
  assert.deepEqual((await c.devices()).map((d) => d.name), ['Mac', 'Phone']);
});

test('on Tiamat Drive a write that lands under the old key after staging copied the file is not carried over', async () => {
  const server = tiamatServer();
  let onCommit: (() => Promise<void>) | null = null;
  const hooked = (async (input: string | URL | Request, init?: RequestInit) => {
    if (onCommit && init?.method === 'PUT' && String(input).endsWith(`/o/${encodeURIComponent('keys/account.json')}`)) {
      const run = onCommit;
      onCommit = null;
      await run();
    }
    return server.fetch(input, init);
  }) as typeof fetch;
  const { a, b, c } = await three(undefined as unknown as SyncProvider, async (_p, clock) => tiamatDevice(server, clock, hooked));
  await c.push({ name: 'notes.json', text: 'one', updatedAt: 1000 });
  const oldKey = await c.accountKey();
  const asOld = sealedProvider(tiamat({ clientId: 'browser-app', fetch: server.fetch }), async () => oldKey, 'browser');
  // The phone writes under the old key after the Mac staged its copy and before it finished.
  let landed = false;
  onCommit = async () => {
    const file = await asOld.read('a', FILE);
    await asOld.write('a', FILE, new TextEncoder().encode('two'), file?.rev ?? null, 2000);
    landed = true;
  };
  await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  assert.ok(landed, 'the write landed mid-rotation');
  // It may be the revoked device's, which still holds the old key until the commit: the documented loss window.
  assert.deepEqual((await c.pull()).map((d) => d.text), [], 'the phone keeps what it had');
  assert.deepEqual((await a.pull()).map((d) => d.text), ['one'], 'and the folder holds the copy staging made');
});

test('a client of version 0.1 meeting a rotated account fails closed with a clear code', async () => {
  const old = await import('keepwell-0.1.0');
  const provider = memorySyncProvider();
  const { a, b, clock } = await three(provider);
  const legacy = old.createSync({ provider, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await legacy.signInUrl());
  await legacy.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  const { code } = await legacy.requestPairing('Old phone');
  // Pairing changed format, so an older device is told to update; it can still come in with the recovery code.
  await assert.rejects(a.approvePairing(code), (e: unknown) => (e as { message?: string }).message?.includes('older keepwell') === true);
  await legacy.recoverAccountKey(await a.newRecoveryCode(), 'Old phone');
  const oldKey = await legacy.accountKey();
  await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  assert.equal(await legacy.keyStatus(), 'changed');
  await assert.rejects(legacy.accountKey(), (e: unknown) => (e as { code?: string }).code === 'not-paired');
  const space = await createLockedSpace({ accountKey: await a.accountKey(), vaultKey: await a.vaultKey(), spaceId: 's' });
  const { bytes } = await sealLockedSpace(space, { name: 'S', card: {}, body: new Uint8Array([1]) });
  await assert.rejects(old.readLockedCard(bytes, oldKey), (e: unknown) => (e as { code?: string }).code === 'not-paired');

  // On Tiamat Drive its pull reads the marker the rotation left and rejects.
  const server = tiamatServer();
  const t = await three(undefined as unknown as SyncProvider, async (_p, clock) => tiamatDevice(server, clock));
  await t.a.push({ name: 'notes.json', text: 'kept' });
  const legacyT = old.createSync({ provider: old.tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => t.clock.t });
  const u = new URL(await legacyT.signInUrl());
  await legacyT.finishSignIn(`https://app.example/cb?code=c&state=${u.searchParams.get('state')}`);
  await legacyT.recoverAccountKey(await t.a.newRecoveryCode(), 'Old tablet');
  // A newer device's first listing leaves the upgrade mark, so an older client fails closed before any rotation.
  await t.a.pull();
  await assert.rejects(legacyT.pull(), (e: unknown) => (e as { code?: string }).code === 'unreadable');
  await t.a.revokeDevices([(await t.b.deviceId()).toLowerCase()]);
  await assert.rejects(legacyT.pull(), (e: unknown) => (e as { code?: string }).code === 'unreadable');
});

test('handovers, retired files and keyed roster entries match the spec vectors, and every negative vector is refused', async () => {
  const v = JSON.parse(readFileSync(new URL('./vectors/rotation.json', import.meta.url), 'utf8'));
  const hex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
  const b = (x: string) => Uint8Array.from(Buffer.from(x, 'base64url'));
  const pair = async (jwk: JsonWebKey): Promise<CryptoKeyPair> => ({
    privateKey: await crypto.subtle.importKey('jwk', jwk, { name: 'X25519' }, false, ['deriveBits']),
    publicKey: await crypto.subtle.importKey('raw', b(jwk.x as string), { name: 'X25519' }, true, []),
  });
  const [oldKey, oldVault, newKey, newVault] = [v.oldAccountKey, v.oldVaultKey, v.newAccountKey, v.newVaultKey].map(hex) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const h = v.handover;
  const made = await sealHandover({ deviceId: h.file.deviceId, from: h.file.from, revoked: h.file.revoked, unreached: h.file.unreached, key: newKey, vaultKey: newVault, oldVaultKey: oldVault, devicePub: h.device.x, sender: (await pair(h.sender)).privateKey, ephemeral: await pair(h.ephemeral), vaultNonce: hex(h.vaultNonce) });
  assert.deepEqual(JSON.parse(made), h.file);
  const own = (await pair(h.device)).privateKey;
  const opened = await openHandover(JSON.stringify(h.file), { deviceId: h.file.deviceId, own, senderPub: h.sender.x, oldVaultKey: oldVault });
  assert.ok(opened && same(opened.key, newKey) && opened.vaultKey && same(opened.vaultKey, newVault));
  assert.deepEqual([opened?.revoked, opened?.unreached], [h.file.revoked, h.file.unreached]);
  const locked = await openHandover(JSON.stringify(h.file), { deviceId: h.file.deviceId, own, senderPub: h.sender.x });
  assert.equal(locked?.vaultKey, null, 'without the old vault key the new vault stays sealed');
  assert.equal(await openHandover(JSON.stringify(h.file), { deviceId: h.file.deviceId, own, senderPub: h.device.x, oldVaultKey: oldVault }), null, 'another sender');
  for (const [why, bad] of Object.entries(h.negative)) assert.equal(await openHandover(JSON.stringify(bad), { deviceId: h.file.deviceId, own, senderPub: h.sender.x, oldVaultKey: oldVault }), null, why);

  const r = v.retired;
  assert.deepEqual(JSON.parse(await sealRetired(newKey, newVault, { ids: r.file.retired, accounts: [oldKey], vaults: [oldVault], files: r.lockedFiles }, r.nonces.map(hex))), r.file);
  const keys = await openRetired(Buffer.from(JSON.stringify(r.file)), newKey, newVault);
  assert.ok(keys && same(keys.accounts[0] as Uint8Array, oldKey) && same(keys.vaults[0] as Uint8Array, oldVault));
  assert.deepEqual(keys?.files, r.lockedFiles);
  assert.deepEqual((await openRetired(Buffer.from(JSON.stringify(r.file)), newKey, undefined))?.vaults, [], 'the vault keys need the vault');
  for (const [why, bad] of Object.entries(r.negative)) assert.equal(await openRetired(Buffer.from(JSON.stringify(bad)), newKey, newVault), null, why);

  const e = v.rosterEntry;
  assert.deepEqual(JSON.parse(await rosterEntryOf(newKey, { id: e.deviceId, name: e.name, pairedAt: e.pairedAt, pub: e.pub })), e);
  const read = await readRosterEntry(`devices/${e.deviceId}.json`, Buffer.from(JSON.stringify(e)), newKey);
  assert.deepEqual([read?.signed, read?.pub], [true, e.pub]);
  const moved = await readRosterEntry(`devices/${e.deviceId}.json`, Buffer.from(JSON.stringify({ ...e, pub: h.sender.x })), newKey);
  assert.deepEqual([moved?.signed, moved?.pub], [true, undefined], 'a swapped key is not the entry key');
});

/** A file with a head on a sealed store, as Files keeps it: its objects by name and bytes, to compare after a rotation. */
async function heldFile(d: Awaited<ReturnType<typeof device>>, provider: Memory) {
  const fileId = '0123456789abcdef0123456789abcdef';
  const fileKey = crypto.getRandomValues(new Uint8Array(32));
  const data = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 13) & 0xff);
  const { version } = await d.uploadFileVersion(fileId, fileKey, data, { chunkBytes: 65_536 });
  await d.setFileHead(fileId, fileKey, version);
  const snapshot = () => new Map([...provider.files].filter(([n]) => n.startsWith('files/')).map(([n, f]) => [n, Buffer.from(f.bytes).toString('hex')]));
  const before = snapshot();
  assert.equal(before.size, 6, 'four chunks, an index and a head');
  return { fileId, fileKey, data, version, before, snapshot };
}

test('on a sealed store a rotation leaves Files as they are, and the others still read them', async () => {
  const inner = memorySyncProvider();
  let filesRead = 0;
  const read = inner.read.bind(inner);
  inner.read = (token, name) => {
    if (name.startsWith('files/')) filesRead++;
    return read(token, name);
  };
  const provider = crashing(Object.assign(inner, { sealed: true as const }));
  const { a, b, c } = await three(provider);
  const file = await heldFile(a, provider);
  filesRead = 0;
  await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
  assert.equal(filesRead, 0, 'a rotation does not download Files');
  assert.deepEqual(file.snapshot(), file.before);
  assert.equal((await c.fileHead(file.fileId, file.fileKey))?.version, file.version);
  assert.deepEqual(await c.readFileVersion(file.fileId, file.fileKey, file.version), file.data);
  assert.deepEqual(await c.listFiles(), [file.fileId]);
});

test('on a sealed store a rotation that loses the race cleans up without touching Files', async () => {
  const inner = memorySyncProvider();
  const provider = crashing(Object.assign(inner, { sealed: true as const }));
  const { a, b, c } = await three(provider);
  const file = await heldFile(a, provider);
  const bId = (await b.deviceId()).toLowerCase();
  provider.crashOn((name) => name === 'keys/account.json', () => c.revokeDevices([bId]));
  await assert.rejects(a.revokeDevices([bId]), isCode('conflict'));
  assert.deepEqual(file.snapshot(), file.before);
  assert.deepEqual(await a.readFileVersion(file.fileId, file.fileKey, file.version), file.data);
});
