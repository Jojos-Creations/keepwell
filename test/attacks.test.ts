/**
 * Attacks by a lost device that still holds the account key, each asserting it now fails, or, where only a server
 * could stop it, asserting the behaviour the README documents.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createLockedSpace, createSync, memoryKeyStore, memorySyncProvider, sealLockedSpace, tiamat } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';
import { accountFileOf, keyIdOf, rosterEntryOf } from '../src/account.js';
import { openHandover, sealHandover } from '../src/rotation.js';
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
const put = (p: Memory, name: string, value: string) => p.write('t', name, new TextEncoder().encode(value), p.files.get(name)?.rev ?? null, 1);
const names = (p: Memory, under: string) => [...p.files.keys()].filter((n) => n.startsWith(under)).sort();
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

type Make = (clock: { t: number }) => Promise<Device>;
type Device = Awaited<ReturnType<typeof connect>>;
async function connect(provider: SyncProvider, clock: { t: number }, fetchFn: typeof fetch = tokenFetch) {
  const kv = memoryKv();
  const keyStore = memoryKeyStore();
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: fetchFn, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return Object.assign(sync, { kv, keyStore });
}
/** The Mac sets up; each named device pairs from it in turn. */
async function account(make: Make, ...joining: string[]) {
  const clock = { t: 1_767_225_600_000 };
  const mac = await make(clock);
  await mac.setUpAccountKey('Mac');
  const others: Device[] = [];
  for (const name of joining) {
    clock.t += 1000;
    const d = await make(clock);
    const { code } = await d.requestPairing(name);
    await mac.approvePairing(code);
    assert.equal(await d.checkPairing(), 'paired');
    others.push(d);
  }
  return { clock, mac, others };
}
const idOf = async (d: Device) => (await d.deviceId()).toLowerCase();
const deviceKey = async (d: Device) => {
  const id = await idOf(d);
  const pub = [...d.kv.map.entries()].find(([k]) => k.endsWith('devicekey'))?.[1] as string;
  const priv = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'X25519', d: Buffer.from((await d.keyStore.get(`device:${id}`)) ?? []).toString('base64url'), x: pub }, { name: 'X25519' }, false, ['deriveBits']);
  return { id, pub, priv };
};
const random = () => crypto.getRandomValues(new Uint8Array(32));

test("a thief that re-signs another device's entry with its own key, before the devices screen is opened, gets no handover", async () => {
  const provider = memorySyncProvider();
  const { mac, others } = await account((clock) => connect(provider, clock), 'iPad', 'Phone');
  const [ipad, thief] = others as [Device, Device];
  const k0 = await thief.accountKey();
  const t = await deviceKey(thief);
  const ipadId = await idOf(ipad);
  const entry = json(provider, `devices/${ipadId}.json`);
  await put(provider, `devices/${ipadId}.json`, await rosterEntryOf(k0, { id: ipadId, name: entry.name, pairedAt: entry.pairedAt, pub: t.pub }));
  // The Mac pinned the iPad's key when it approved the phone, before the theft. The phone's key, now on two entries,
  // is pinned to neither.
  const shown = await mac.devices();
  assert.deepEqual(shown.map((d) => [d.name, d.signed, d.keyed]), [['Mac', true, true], ['iPad', false, false], ['Phone', true, false]]);
  const result = await mac.revokeDevices([t.id]);
  assert.deepEqual([result.reached, result.unreached], [[], [ipadId]], 'reported unreached, never reached');
  assert.deepEqual(names(provider, 'keys/handover/'), [], 'nothing was sealed to the planted key');
  assert.equal(await ipad.keyStatus(), 'rotated', 'the iPad pairs again');
});

test("an entry planted with the thief's own key, or under a new id after the roster was read, is not reached", async () => {
  const provider = memorySyncProvider();
  const { mac, others } = await account((clock) => connect(provider, clock), 'Phone');
  const thief = others[0] as Device;
  await mac.devices();
  const k0 = await thief.accountKey();
  const t = await deviceKey(thief);
  // Planted before the Mac reads the roster again: its key is pinned to the phone already, so to no other id.
  await put(provider, 'devices/ghost.json', await rosterEntryOf(k0, { id: 'ghost', name: 'Mac', pairedAt: 1, pub: t.pub }));
  assert.equal((await mac.devices()).find((d) => d.deviceId === 'ghost')?.keyed, false);
  const fresh = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const freshPub = Buffer.from(await crypto.subtle.exportKey('raw', fresh.publicKey)).toString('base64url');
  await put(provider, 'devices/ghost2.json', await rosterEntryOf(k0, { id: 'ghost2', name: 'iPad', pairedAt: 1, pub: freshPub }));
  const result = await mac.revokeDevices([t.id]);
  assert.deepEqual(result.reached, []);
  assert.deepEqual([...result.unreached].sort(), ['ghost', 'ghost2'], 'first seen during the revocation itself');
});

test("a thief that drops its own entry and puts its key on a new one still gets no pin for it", async () => {
  const provider = memorySyncProvider();
  const { mac, others } = await account((clock) => connect(provider, clock), 'Phone');
  const thief = others[0] as Device;
  await mac.devices();
  const k0 = await thief.accountKey();
  const t = await deviceKey(thief);
  await provider.remove('t', `devices/${t.id}.json`);
  await put(provider, 'devices/ghost.json', await rosterEntryOf(k0, { id: 'ghost', name: 'iPad', pairedAt: 1, pub: t.pub }));
  assert.equal((await mac.devices()).find((d) => d.deviceId === 'ghost')?.keyed, false, 'the key is pinned to the phone already');
  const result = await mac.revokeDevices([t.id]);
  assert.deepEqual([result.reached, result.unreached], [[], ['ghost']]);
});

test('documented: an entry the lost device planted before the revocation, and this device already pinned, is reached', async () => {
  const provider = memorySyncProvider();
  const { mac, others } = await account((clock) => connect(provider, clock), 'Phone');
  const thief = others[0] as Device;
  const k0 = await thief.accountKey();
  const fresh = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const freshPub = Buffer.from(await crypto.subtle.exportKey('raw', fresh.publicKey)).toString('base64url');
  await put(provider, 'devices/ghost.json', await rosterEntryOf(k0, { id: 'ghost', name: 'iPad', pairedAt: 1, pub: freshPub }));
  // The devices screen shows it as one more signed device: the README tells the user to remove every one they do not recognise.
  assert.ok((await mac.devices()).some((d) => d.deviceId === 'ghost' && d.keyed));
  const result = await mac.revokeDevices([await idOf(thief)]);
  assert.deepEqual(result.reached, ['ghost']);
  // Removing it with the lost device closes it.
  const again = await mac.revokeDevices(['ghost']);
  assert.deepEqual(again.revoked, ['ghost']);
});

test('a key approved more than ten minutes ago, which its device never enrolled, cannot move another entry\'s pin', async () => {
  const provider = memorySyncProvider();
  const { clock, mac, others } = await account((clock) => connect(provider, clock), 'iPad');
  const ipad = others[0] as Device;
  await mac.devices();
  // A phone is approved, and then stolen before the Mac reads the roster again; the thief drops its own entry.
  clock.t += 1000;
  const thief = await connect(provider, clock);
  const { code } = await thief.requestPairing('Phone');
  await mac.approvePairing(code);
  await thief.checkPairing();
  const t = await deviceKey(thief);
  const k0 = await thief.accountKey();
  await provider.remove('t', `devices/${t.id}.json`);
  const ipadId = await idOf(ipad);
  const entry = json(provider, `devices/${ipadId}.json`);
  await put(provider, `devices/${ipadId}.json`, await rosterEntryOf(k0, { id: ipadId, name: entry.name, pairedAt: entry.pairedAt, pub: t.pub }));
  clock.t += 11 * 60_000;
  const shown = (await mac.devices()).find((d) => d.deviceId === ipadId);
  assert.deepEqual([shown?.signed, shown?.keyed], [false, false], "the iPad's pin stays");
  const result = await mac.revokeDevices([t.id]);
  assert.deepEqual([result.reached, result.unreached], [[], [ipadId]]);
});

test('a device idle through a rotation fixes its pins as it takes the new key, so a later thief cannot move the Mac\'s', async () => {
  const provider = memorySyncProvider();
  const { clock, mac, others } = await account((clock) => connect(provider, clock), 'Watch', 'Phone', 'Old');
  const [watch, phone, old] = others as [Device, Device, Device];
  for (const d of [mac, watch, phone]) await d.devices();
  clock.t += 20 * 60_000;
  await mac.revokeDevices([await idOf(old)]);
  await phone.devices();
  // The phone, holding the new key, is stolen and re-signs the Mac's entry before the Watch comes back.
  const k1 = await phone.accountKey();
  const fresh = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const freshPub = Buffer.from(await crypto.subtle.exportKey('raw', fresh.publicKey)).toString('base64url');
  const macId = await idOf(mac);
  const entry = json(provider, `devices/${macId}.json`);
  await put(provider, `devices/${macId}.json`, await rosterEntryOf(k1, { id: macId, name: entry.name, pairedAt: entry.pairedAt, pub: freshPub }));
  assert.equal(await watch.keyStatus(), 'paired');
  const seen = (await watch.devices()).find((d) => d.deviceId === macId);
  assert.deepEqual([seen?.signed, seen?.keyed], [false, false], 'the pin was fixed when the handover was taken');
  const result = await watch.revokeDevices([await idOf(phone)]);
  assert.deepEqual([result.reached, result.unreached], [[], [macId]]);
  assert.deepEqual(names(provider, 'keys/handover/'), [], 'nothing was sealed to the thief');
});

test('documented: a device a rotation left unreached can be taken over by a device holding the new key until it pairs again', async () => {
  const provider = memorySyncProvider();
  const { clock, mac, others } = await account((clock) => connect(provider, clock), 'Watch', 'Phone', 'Old');
  const [watch, phone, old] = others as [Device, Device, Device];
  await watch.devices();
  clock.t += 1000;
  const ipad = await connect(provider, clock);
  const { code } = await ipad.requestPairing('iPad');
  await watch.approvePairing(code);
  await ipad.checkPairing();
  await watch.devices();
  clock.t += 20 * 60_000;
  const ipadId = await idOf(ipad);
  const first = await mac.revokeDevices([await idOf(old)]);
  assert.deepEqual(first.unreached, [ipadId]);
  for (const d of [watch, phone]) await d.devices();
  // Only the id the Mac declared unreached is open: as first sight of a new id would be, it is the same trust.
  const k1 = await phone.accountKey();
  const fresh = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const freshPub = Buffer.from(await crypto.subtle.exportKey('raw', fresh.publicKey)).toString('base64url');
  const entry = json(provider, `devices/${ipadId}.json`);
  await put(provider, `devices/${ipadId}.json`, await rosterEntryOf(k1, { id: ipadId, name: entry.name, pairedAt: entry.pairedAt, pub: freshPub }));
  assert.equal((await watch.devices()).find((d) => d.deviceId === ipadId)?.keyed, true);
  const watchId = await idOf(watch);
  const watchEntry = json(provider, `devices/${watchId}.json`);
  await put(provider, `devices/${watchId}.json`, await rosterEntryOf(k1, { id: watchId, name: watchEntry.name, pairedAt: watchEntry.pairedAt, pub: freshPub }));
  assert.equal((await mac.devices()).find((d) => d.deviceId === watchId)?.keyed, false, 'a reached device is not open');
});

test('documented: a device that pairs again after a rotation trusts what it first sees under the new key', async () => {
  const provider = memorySyncProvider();
  const { clock, mac, others } = await account((clock) => connect(provider, clock), 'Phone', 'Old');
  const [phone, old] = others as [Device, Device];
  await mac.devices();
  clock.t += 1000;
  const ipad = await connect(provider, clock);
  const req = await ipad.requestPairing('iPad');
  await phone.approvePairing(req.code);
  await ipad.checkPairing();
  await ipad.devices();
  clock.t += 20 * 60_000;
  await mac.revokeDevices([await idOf(old)]);
  assert.equal(await ipad.keyStatus(), 'rotated', 'the Mac had not pinned the iPad');
  // The phone, holding the new key, is stolen and re-signs the Mac's entry before the iPad pairs again.
  const k1 = await phone.accountKey();
  const fresh = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const freshPub = Buffer.from(await crypto.subtle.exportKey('raw', fresh.publicKey)).toString('base64url');
  const macId = await idOf(mac);
  const entry = json(provider, `devices/${macId}.json`);
  await put(provider, `devices/${macId}.json`, await rosterEntryOf(k1, { id: macId, name: entry.name, pairedAt: entry.pairedAt, pub: freshPub }));
  clock.t += 20 * 60_000;
  const { code } = await ipad.requestPairing('iPad');
  await phone.approvePairing(code);
  assert.equal(await ipad.checkPairing(), 'paired');
  // Its pin for the Mac is from the old key, so it is open: the entry signed under the new key moves it, as first sight
  // of a new device would. Pins frozen at pairing would instead keep a stale key for a device that paired again.
  assert.equal((await ipad.devices()).find((d) => d.deviceId === macId)?.keyed, true);
});

test('an unreached device that recovers with its device key is confirmed on sight, and then cannot be moved', async () => {
  const provider = memorySyncProvider();
  const { clock, mac, others } = await account((clock) => connect(provider, clock), 'Watch', 'Phone', 'Old');
  const [watch, phone, old] = others as [Device, Device, Device];
  await watch.devices();
  clock.t += 1000;
  const ipad = await connect(provider, clock);
  const req = await ipad.requestPairing('iPad');
  await watch.approvePairing(req.code);
  await ipad.checkPairing();
  await watch.devices();
  clock.t += 20 * 60_000;
  const ipadId = await idOf(ipad);
  const { recoveryCode, unreached } = await mac.revokeDevices([await idOf(old)]);
  assert.deepEqual(unreached, [ipadId]);
  await watch.devices();
  await ipad.recoverAccountKey(recoveryCode, 'iPad');
  assert.equal((await watch.devices()).find((d) => d.deviceId === ipadId)?.keyed, true, 'the same key, now signed under the new one');
  const k1 = await phone.accountKey();
  const fresh = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const freshPub = Buffer.from(await crypto.subtle.exportKey('raw', fresh.publicKey)).toString('base64url');
  const entry = json(provider, `devices/${ipadId}.json`);
  await put(provider, `devices/${ipadId}.json`, await rosterEntryOf(k1, { id: ipadId, name: entry.name, pairedAt: entry.pairedAt, pub: freshPub }));
  assert.equal((await watch.devices()).find((d) => d.deviceId === ipadId)?.keyed, false);
});

async function pairVia(provider: Memory, clock: { t: number }, approver: Device, name: string) {
  clock.t += 1000;
  const d = await connect(provider, clock);
  const { code } = await d.requestPairing(name);
  await approver.approvePairing(code);
  assert.equal(await d.checkPairing(), 'paired');
  return d;
}
const freshPubKey = async () => {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  return { pair, pub: Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url') };
};
/** A key change of the sender's own, from `from` to `to`'s device, written over the account file. */
async function forgeRotation(provider: Memory, sender: { id: string; priv: CryptoKey }, to: Device, revoked: string[]) {
  const rogue = random();
  const rogueVault = random();
  const rogueId = await keyIdOf(rogue);
  const toId = await idOf(to);
  const ephemeral = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
  const acct = json(provider, 'keys/account.json');
  const handover = await sealHandover({ deviceId: toId, from: sender.id, revoked, unreached: [], key: rogue, vaultKey: rogueVault, oldVaultKey: random(), devicePub: json(provider, `devices/${toId}.json`).pub, sender: sender.priv, ephemeral });
  await put(provider, `keys/handover/${rogueId}/${toId}.json`, handover);
  await put(provider, 'keys/account.json', await accountFileOf(rogue, { keyId: rogueId, vaultId: await vaultIdOf(rogueVault), pin: null, retired: [...acct.retired, acct.keyId] }));
  return { rogue, rogueId };
}

test('R4-T1: a device that paired again after being left unreached refuses a key change from the device revoked then', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const mac = await connect(provider, clock);
  await mac.setUpAccountKey('Mac');
  const watch = await pairVia(provider, clock, mac, 'Watch');
  const thief = await pairVia(provider, clock, mac, 'Phone');
  await watch.devices();
  const ipad = await pairVia(provider, clock, watch, 'iPad');
  await ipad.devices();
  clock.t += 20 * 60_000;
  const first = await mac.revokeDevices([await idOf(thief)]);
  assert.deepEqual(first.unreached, [await idOf(ipad)]);
  assert.equal(await ipad.keyStatus(), 'rotated');
  clock.t += 1000;
  const { code } = await ipad.requestPairing('iPad');
  await mac.approvePairing(code);
  assert.equal(await ipad.checkPairing(), 'paired');
  await ipad.devices();
  const k1 = await mac.accountKey();
  const { rogueId } = await forgeRotation(provider, await deviceKey(thief), ipad, [await idOf(mac), await idOf(watch)]);
  assert.notEqual(await ipad.keyStatus(), 'paired', 'the iPad takes no key from a sender it holds only an open pin for');
  assert.ok(!ipad.keyStore.keys.has(rogueId));
  assert.ok(same((await ipad.keyStore.get(await keyIdOf(k1))) ?? new Uint8Array(), k1), 'and keeps the real key');
});

test('a device a rotation left a planted entry unreached for refuses a key change sealed from that entry', async () => {
  const provider = memorySyncProvider();
  const { clock, mac, others } = await account((clock) => connect(provider, clock), 'Watch', 'Phone');
  const [watch, thief] = others as [Device, Device];
  await mac.devices();
  // The phone plants an entry with a key of its own; the Watch pins it on sight, the Mac has not read it yet.
  const k0 = await thief.accountKey();
  const ghost = await freshPubKey();
  await put(provider, 'devices/ghost.json', await rosterEntryOf(k0, { id: 'ghost', name: 'Laptop', pairedAt: 1, pub: ghost.pub }));
  await watch.devices();
  clock.t += 20 * 60_000;
  const first = await mac.revokeDevices([await idOf(thief)]);
  assert.deepEqual(first.unreached, ['ghost']);
  assert.equal(await watch.keyStatus(), 'paired');
  // The ghost's pin is open on the Watch; the key change it seals is refused.
  const { rogueId } = await forgeRotation(provider, { id: 'ghost', priv: ghost.pair.privateKey }, watch, [await idOf(mac)]);
  assert.notEqual(await watch.keyStatus(), 'paired');
  assert.ok(!watch.keyStore.keys.has(rogueId));
});

test('R4-T2: two devices left unreached pair again one after the other, and each confirms the other', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const mac = await connect(provider, clock);
  await mac.setUpAccountKey('Mac');
  const watch = await pairVia(provider, clock, mac, 'Watch');
  const old = await pairVia(provider, clock, mac, 'Old');
  await watch.devices();
  const ipad = await pairVia(provider, clock, watch, 'iPad');
  const tv = await pairVia(provider, clock, watch, 'TV');
  for (const d of [watch, ipad, tv]) await d.devices();
  clock.t += 20 * 60_000;
  const first = await mac.revokeDevices([await idOf(old)]);
  assert.deepEqual([...first.unreached].sort(), [await idOf(ipad), await idOf(tv)].sort());
  for (const d of [ipad, tv]) {
    clock.t += 60 * 60_000;
    const { code } = await d.requestPairing('again');
    await mac.approvePairing(code);
    assert.equal(await d.checkPairing(), 'paired');
    for (const x of [mac, watch, d]) await x.devices();
  }
  clock.t += 60 * 60_000;
  const ipadId = await idOf(ipad);
  const onTv = (await tv.devices()).find((x) => x.deviceId === ipadId);
  assert.deepEqual([onTv?.signed, onTv?.keyed], [true, true], 'the TV confirms the iPad');
  const result = await tv.revokeDevices([await idOf(watch)]);
  assert.deepEqual([[...result.reached].sort(), result.unreached], [[await idOf(ipad), await idOf(mac)].sort(), []]);
});

for (const watchTook of [false, true]) {
  test(`R5-T1: a device ${watchTook ? 'that took the first key and then went offline' : 'offline across two rotations'} leaves open the pin of a device that paired again in between`, async () => {
    const provider = memorySyncProvider();
    const clock = { t: 1_767_225_600_000 };
    const mac = await connect(provider, clock);
    await mac.setUpAccountKey('Mac');
    const watch = await pairVia(provider, clock, mac, 'Watch');
    const old = await pairVia(provider, clock, mac, 'Old');
    await watch.devices();
    const ipad = await pairVia(provider, clock, watch, 'iPad');
    for (const d of [watch, ipad]) await d.devices();
    clock.t += 20 * 60_000;
    const ipadId = await idOf(ipad);
    const first = await mac.revokeDevices([await idOf(old)]);
    assert.deepEqual(first.unreached, [ipadId]);
    if (watchTook) assert.equal(await watch.keyStatus(), 'paired');
    // The Watch is offline from here: it does not see the iPad pair again.
    clock.t += 60 * 60_000;
    const { code } = await ipad.requestPairing('iPad');
    await mac.approvePairing(code);
    assert.equal(await ipad.checkPairing(), 'paired');
    await mac.devices();
    clock.t += 60 * 60_000;
    const tv = await pairVia(provider, clock, mac, 'TV');
    await mac.devices();
    clock.t += 60 * 60_000;
    const second = await mac.revokeDevices([await idOf(tv)]);
    assert.deepEqual([second.reached.includes(ipadId), second.unreached], [true, []]);
    const onWatch = (await watch.devices()).find((d) => d.deviceId === ipadId);
    assert.deepEqual([onWatch?.signed, onWatch?.keyed], [true, true], 'the stale pin stayed open and moved on sight');
    // Fixed under the current key, so a revocation the Watch makes seals to the iPad's current device key.
    clock.t += 24 * 60 * 60_000;
    const pins = JSON.parse([...watch.kv.map.entries()].find(([k]) => k.endsWith('pins'))?.[1] ?? '{}');
    assert.deepEqual([pins.ids[ipadId], pins.under[ipadId]], [json(provider, `devices/${ipadId}.json`).pub, json(provider, 'keys/account.json').keyId]);
  });
}

test('a device left unreached recovers after another unreached device paired again, and confirms that device', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const mac = await connect(provider, clock);
  await mac.setUpAccountKey('Mac');
  const watch = await pairVia(provider, clock, mac, 'Watch');
  const old = await pairVia(provider, clock, mac, 'Old');
  await watch.devices();
  const ipad = await pairVia(provider, clock, watch, 'iPad');
  const tv = await pairVia(provider, clock, watch, 'TV');
  for (const d of [watch, ipad, tv]) await d.devices();
  clock.t += 20 * 60_000;
  const { recoveryCode, unreached } = await mac.revokeDevices([await idOf(old)]);
  assert.deepEqual([...unreached].sort(), [await idOf(ipad), await idOf(tv)].sort());
  clock.t += 60 * 60_000;
  const { code } = await tv.requestPairing('TV');
  await mac.approvePairing(code);
  assert.equal(await tv.checkPairing(), 'paired');
  clock.t += 60 * 60_000;
  // The iPad still pins the TV's old device key; recovery must not fix that pin under the new account key.
  await ipad.recoverAccountKey(recoveryCode, 'iPad');
  const tvId = await idOf(tv);
  const onIpad = (await ipad.devices()).find((d) => d.deviceId === tvId);
  assert.deepEqual([onIpad?.signed, onIpad?.keyed], [true, true]);
});

test('R2-T1: a device revoked by mistake pairs again and is confirmed and reached by a third device', async () => {
  const provider = memorySyncProvider();
  const { clock, mac, others } = await account((clock) => connect(provider, clock), 'iPad', 'Phone');
  const [ipad, phone] = others as [Device, Device];
  for (const d of [mac, ipad, phone]) await d.devices();
  clock.t += 20 * 60_000;
  await mac.revokeDevices([await idOf(ipad)]);
  const { code } = await ipad.requestPairing('iPad');
  await mac.approvePairing(code);
  assert.equal(await ipad.checkPairing(), 'paired');
  clock.t += 60 * 60_000;
  const seen = (await phone.devices()).find((d) => d.name === 'iPad');
  assert.deepEqual([seen?.signed, seen?.keyed], [true, true]);
  const result = await phone.revokeDevices([await idOf(mac)]);
  assert.deepEqual(result.reached, [await idOf(ipad)]);
});

test('R2-T3 and R3-T3: an approved key planted on another entry within the window, or a pairing never finished, costs no key', async () => {
  const provider = memorySyncProvider();
  const { clock, mac, others } = await account((clock) => connect(provider, clock), 'iPad', 'Phone');
  const [ipad, thief] = others as [Device, Device];
  await mac.devices();
  const k0 = await thief.accountKey();
  clock.t += 1000;
  const laptop = await connect(provider, clock);
  const req = await laptop.requestPairing('Laptop');
  await mac.approvePairing(req.code);
  // The request's key is in the folder in the clear: the thief signs it into the iPad's entry before the laptop enrolls.
  const reqFile = [...provider.files.keys()].find((n) => n.endsWith('.req')) as string;
  const approvedPub = json(provider, reqFile).devicePub;
  const ipadId = await idOf(ipad);
  const entry = json(provider, `devices/${ipadId}.json`);
  await put(provider, `devices/${ipadId}.json`, await rosterEntryOf(k0, { id: ipadId, name: entry.name, pairedAt: entry.pairedAt, pub: approvedPub }));
  await laptop.checkPairing();
  await mac.devices();
  const result = await mac.revokeDevices([await idOf(thief)]);
  const acct = json(provider, 'keys/account.json');
  for (const id of result.reached) {
    const file = provider.files.get(`keys/handover/${acct.keyId}/${id}.json`);
    assert.ok(file);
    const tk = await deviceKey(thief);
    assert.equal(await openHandover(Buffer.from(file.bytes).toString(), { deviceId: id, own: tk.priv, senderPub: json(provider, `devices/${await idOf(mac)}.json`).pub }), null, 'the thief opens no handover');
  }
  // A pairing approved and never finished holds first sight back for ten minutes only.
  clock.t += 1000;
  const never = await connect(provider, clock);
  const abandoned = await never.requestPairing('Never');
  await mac.approvePairing(abandoned.code);
  const late = await freshPubKey();
  await put(provider, 'devices/late.json', await rosterEntryOf(await mac.accountKey(), { id: 'late', name: 'Late', pairedAt: 1, pub: late.pub }));
  assert.equal((await mac.devices()).find((d) => d.deviceId === 'late')?.keyed, false, 'held back');
  clock.t += 11 * 60_000;
  assert.equal((await mac.devices()).find((d) => d.deviceId === 'late')?.keyed, true, 'and pinned once the window ends');
});

for (const how of ['recovers', 'pairs again'] as const) {
  test(`U6/U7: a device left unreached that ${how} fixes, in that step, the pins its entries still carry`, async () => {
    const provider = memorySyncProvider();
    const { clock, mac, others } = await account((clock) => connect(provider, clock), 'Phone', 'Old');
    const [phone, old] = others as [Device, Device];
    await mac.devices();
    const ipad = await pairVia(provider, clock, phone, 'iPad');
    await ipad.devices();
    clock.t += 20 * 60_000;
    const { recoveryCode } = await mac.revokeDevices([await idOf(old)]);
    assert.equal(await ipad.keyStatus(), 'rotated');
    if (how === 'recovers') await ipad.recoverAccountKey(recoveryCode, 'iPad');
    else {
      const { code } = await ipad.requestPairing('iPad');
      await mac.approvePairing(code);
      assert.equal(await ipad.checkPairing(), 'paired');
    }
    // The phone, holding the new key, is stolen right after and re-signs the Mac's entry.
    const k1 = await phone.accountKey();
    const macId = await idOf(mac);
    const entry = json(provider, `devices/${macId}.json`);
    await put(provider, `devices/${macId}.json`, await rosterEntryOf(k1, { id: macId, name: entry.name, pairedAt: entry.pairedAt, pub: (await freshPubKey()).pub }));
    assert.equal((await ipad.devices()).find((d) => d.deviceId === macId)?.keyed, false);
  });
}

test('the rotating device drops the pin of a device it revoked, so that device pairing again elsewhere is confirmed on it', async () => {
  const provider = memorySyncProvider();
  const { clock, mac, others } = await account((clock) => connect(provider, clock), 'Watch', 'iPad');
  const [watch, ipad] = others as [Device, Device];
  for (const d of [mac, watch, ipad]) await d.devices();
  clock.t += 20 * 60_000;
  await mac.revokeDevices([await idOf(ipad)]);
  // Revoked by mistake: it pairs again from the Watch, with a new device key, well after any approval on the Mac.
  clock.t += 20 * 60_000;
  const { code } = await ipad.requestPairing('iPad');
  await watch.approvePairing(code);
  assert.equal(await ipad.checkPairing(), 'paired');
  clock.t += 20 * 60_000;
  const seen = (await mac.devices()).find((d) => d.name === 'iPad');
  assert.deepEqual([seen?.signed, seen?.keyed], [true, true]);
});

async function revokedWhileIpadOffline() {
  const provider = memorySyncProvider();
  const { mac, others } = await account((clock) => connect(provider, clock), 'iPad', 'Phone');
  const [ipad, thief] = others as [Device, Device];
  for (const d of [mac, ipad, thief]) await d.devices();
  const k0 = await thief.accountKey();
  const v0 = await thief.vaultKey();
  const t = await deviceKey(thief);
  await mac.revokeDevices([t.id]);
  const k1 = await mac.accountKey();
  // The iPad was offline throughout and still trusts the phone. The thief writes a rotation of its own.
  const rogue = random();
  const rogueVault = random();
  const rogueId = await keyIdOf(rogue);
  const ipadId = await idOf(ipad);
  const ephemeral = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
  const handover = await sealHandover({ deviceId: ipadId, from: t.id, revoked: [await idOf(mac)], unreached: [], key: rogue, vaultKey: rogueVault, oldVaultKey: v0, devicePub: json(provider, `devices/${ipadId}.json`).pub, sender: t.priv, ephemeral });
  const k0Id = await keyIdOf(k0);
  const plant = async (retired = [k0Id]) => {
    await put(provider, `keys/handover/${rogueId}/${ipadId}.json`, handover);
    await put(provider, 'keys/account.json', await accountFileOf(rogue, { keyId: rogueId, vaultId: await vaultIdOf(rogueVault), pin: null, retired }));
  };
  return { provider, mac, ipad, k0, k1, rogue, rogueId, ipadId, plant };
}

test("a device offline during the revocation refuses a key change from the device another handover to it revokes", async () => {
  const { mac, ipad, rogue, rogueId, plant } = await revokedWhileIpadOffline();
  await plant();
  assert.equal(await ipad.keyStatus(), 'rotated', 'the iPad takes neither key');
  await assert.rejects(ipad.accountKey(), isCode('not-paired'));
  assert.ok(!ipad.keyStore.keys.has(rogueId));
  assert.equal(await mac.keyStatus(), 'changed', 'the Mac refuses a file that does not retire its key');
  await assert.rejects(mac.accountKey(), isCode('not-paired'));
  assert.ok(!same(await mac.keyStore.get(rogueId).then((k) => k ?? new Uint8Array()), rogue));
});

test("documented: with the Mac's handover deleted too, the offline device takes the thief's key; only a server stops it", async () => {
  const { provider, mac, ipad, k1, rogue, ipadId, plant } = await revokedWhileIpadOffline();
  await provider.remove('t', `keys/handover/${await keyIdOf(k1)}/${ipadId}.json`);
  await plant();
  assert.equal(await ipad.keyStatus(), 'paired');
  assert.ok(same(await ipad.accountKey(), rogue), 'the README names this and the sign-out that prevents it');
  assert.equal(await mac.keyStatus(), 'changed', 'the Mac still refuses it, and shows the account as changed');
});

test('an offline device refuses an account file that does not retire the key it holds, even with a handover it opens', async () => {
  const { provider, ipad, k1, rogueId, ipadId, plant } = await revokedWhileIpadOffline();
  await provider.remove('t', `keys/handover/${await keyIdOf(k1)}/${ipadId}.json`);
  await plant([]);
  assert.equal(await ipad.keyStatus(), 'changed');
  assert.ok(!ipad.keyStore.keys.has(rogueId));
});

test('a device that took the new key refuses the account file rolled back to the retired key', async () => {
  const provider = memorySyncProvider();
  const { mac, others } = await account((clock) => connect(provider, clock), 'Phone');
  const thief = others[0] as Device;
  await mac.devices();
  const before = provider.files.get('keys/account.json')?.bytes as Uint8Array;
  await mac.revokeDevices([await idOf(thief)]);
  await put(provider, 'keys/account.json', Buffer.from(before).toString());
  assert.equal(await mac.keyStatus(), 'changed');
  await assert.rejects(mac.accountKey(), isCode('rolled-back'));
});

test('a device kept from its handover refuses the account file from before the rotation, until it pairs again', async () => {
  const provider = memorySyncProvider();
  const { mac, others } = await account((clock) => connect(provider, clock), 'iPad', 'Phone');
  const [ipad, phone] = others as [Device, Device];
  for (const d of [mac, ipad]) await d.devices();
  const before = Buffer.from(provider.files.get('keys/account.json')?.bytes as Uint8Array).toString();
  await mac.revokeDevices([await idOf(phone)]);
  const after = Buffer.from(provider.files.get('keys/account.json')?.bytes as Uint8Array).toString();
  // The folder holder withholds the iPad's handover, then puts back the file from before the rotation.
  for (const name of names(provider, 'keys/handover/')) await provider.remove('t', name);
  assert.equal(await ipad.keyStatus(), 'rotated');
  await put(provider, 'keys/account.json', before);
  assert.equal(await ipad.keyStatus(), 'rotated');
  await assert.rejects(ipad.accountKey(), isCode('rolled-back'));
  // Pairing again is the user's word for the current key.
  await put(provider, 'keys/account.json', after);
  const { code } = await ipad.requestPairing('iPad');
  await mac.approvePairing(code);
  assert.equal(await ipad.checkPairing(), 'paired');
  assert.equal(await ipad.keyStatus(), 'paired');
  assert.ok(same(await ipad.accountKey(), await mac.accountKey()));
});

test('a forged rotation that retires the real key costs a pairing, never the real key for good', async () => {
  const provider = memorySyncProvider();
  const { mac, others } = await account((clock) => connect(provider, clock), 'iPad');
  const ipad = others[0] as Device;
  await ipad.devices();
  const real = Buffer.from(provider.files.get('keys/account.json')?.bytes as Uint8Array).toString();
  const { keyId, vaultId } = json(provider, 'keys/account.json');
  const forger = crypto.getRandomValues(new Uint8Array(32));
  await put(provider, 'keys/account.json', await accountFileOf(forger, { keyId: await keyIdOf(forger), vaultId, pin: null, retired: [keyId] }));
  assert.equal(await ipad.keyStatus(), 'rotated');
  await put(provider, 'keys/account.json', real);
  await assert.rejects(ipad.accountKey(), isCode('rolled-back'));
  const { code } = await ipad.requestPairing('iPad');
  await mac.approvePairing(code);
  assert.equal(await ipad.checkPairing(), 'paired');
  assert.ok(same(await ipad.accountKey(), await mac.accountKey()));
});

async function tiamatAccount() {
  const server = tiamatServer();
  let hook: ((url: string, init?: RequestInit) => Promise<void>) | null = null;
  const hooked = (async (input: string | URL | Request, init?: RequestInit) => {
    if (hook) await hook(String(input), init);
    return server.fetch(input, init);
  }) as typeof fetch;
  const make: Make = (clock) => connect(tiamat({ clientId: 'browser-app', folder: 'browser', fetch: hooked }), clock, hooked);
  const { mac, others } = await account(make, 'iPad', 'Phone');
  for (const d of [mac, ...others]) await d.devices();
  return { server, mac, others: others as [Device, Device], setHook: (h: typeof hook) => void (hook = h) };
}
const accountPut = (url: string, init?: RequestInit) => init?.method === 'PUT' && url.endsWith(`/o/${encodeURIComponent('keys/account.json')}`);

test('on Tiamat, a document the revoked device writes under the old key after the commit is not carried into the new key', async () => {
  const { server, mac, others, setHook } = await tiamatAccount();
  const [ipad, thief] = others;
  await mac.push({ name: 'notes.json', text: 'mine' });
  const k0 = await thief.accountKey();
  let committed = false;
  setHook(async (url, init) => {
    if (accountPut(url, init)) committed = true;
    else if (committed && init?.method === 'PUT') {
      setHook(null);
      throw new Error('crash after commit');
    }
  });
  await assert.rejects(mac.revokeDevices([await idOf(thief)]), /crash after commit/);
  assert.ok(committed, 'the commit happened');
  const asOld = sealedProvider(tiamat({ clientId: 'browser-app', fetch: server.fetch }), async () => k0, 'browser');
  await asOld.write('a', 'payload%2Ejson', new TextEncoder().encode('planted after revocation'), null, 9_999_999_999_999);
  await mac.revokeDevices([]);
  assert.deepEqual((await ipad.pull()).map((d) => [d.name, d.text]), [['notes.json', 'mine']]);
});

test('on Tiamat, a device whose account file cannot be read does not fall back to the key it holds', async () => {
  const { mac, others, setHook } = await tiamatAccount();
  const ipad = others[0];
  await mac.push({ name: 'notes.json', text: 'mine' });
  setHook(async (url, init) => {
    if ((init?.method ?? 'GET') === 'GET' && url.endsWith(`/o/${encodeURIComponent('keys/account.json')}`)) throw new TypeError('fetch failed');
  });
  await assert.rejects(ipad.pull());
  setHook(null);
  assert.deepEqual((await ipad.pull()).map((d) => d.text), ['mine'], 'and syncs again once it can check the file');
});

test('a space handle made before a rotation and saved after it without the current keys is refused', async () => {
  const provider = memorySyncProvider();
  const { mac, others } = await account((clock) => connect(provider, clock), 'Phone');
  const k0 = await mac.accountKey();
  const v0 = await mac.vaultKey();
  const space = await createLockedSpace({ accountKey: k0, vaultKey: v0, spaceId: 'diary' });
  await mac.revokeDevices([await idOf(others[0] as Device)]);
  const content = { name: 'Diary', card: {}, body: new TextEncoder().encode('written after revocation') };
  await assert.rejects(sealLockedSpace(space, content), TypeError);
  const saved = await sealLockedSpace(space, content, { accountKey: await mac.accountKey(), vaultKey: await mac.vaultKey() });
  assert.ok(!same(saved.space.streamKey, space.streamKey), 'with them it is re-keyed');
});
