/** Areas: a reading key per part of the account's data, given by role, and what a device refuses to take as one. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncAreaKeys, SyncKv, SyncProvider } from '../src/index.js';
import { readFileSync } from 'node:fs';
import { b64url, fields, hkdf, randomBytes } from '../src/bytes.js';
import { importSigningKey, signAsDevice, verifyDeviceSignature } from '../src/deviceSign.js';
import { areaKeyId } from '../src/areas.js';
import { deriveKeyPair, openFrom, sealTo } from '../src/hpke.js';
import { checkFolder } from '../src/folder.js';

const DAY = 86_400_000;
const memoryKv = () => {
  const map = new Map<string, string>();
  return { map, get: async (k: string) => map.get(k), set: async (k: string, v: string) => void map.set(k, v) } satisfies SyncKv & { map: Map<string, string> };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
type Memory = ReturnType<typeof memorySyncProvider>;
const json = (p: Memory, name: string) => JSON.parse(Buffer.from(p.files.get(name)?.bytes ?? new Uint8Array()).toString());
const put = (p: Memory, name: string, text: string) => p.write('t', name, new TextEncoder().encode(text), p.files.get(name)?.rev ?? null, 1);
const refused = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const names = (p: Memory, pattern: RegExp) => [...p.files.keys()].filter((n) => pattern.test(n)).sort();

async function device(provider: SyncProvider, clock: { t: number }) {
  const keyStore = memoryKeyStore();
  const kv = memoryKv();
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return { sync, keyStore, kv, id: '' };
}
type Device = Awaited<ReturnType<typeof device>>;

/** An account founded by a, with b a basic member, c a sub-admin, d an admin, and e paired but no member. */
async function account(sealed = false) {
  const provider = sealed ? Object.assign(memorySyncProvider(), { sealed: true as const }) : memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(provider, clock);
  await a.sync.setUpAccountKey('Founder phone');
  const join = async (name: string) => {
    clock.t += 1000;
    const d = await device(provider, clock);
    const { code } = await d.sync.requestPairing(name);
    await a.sync.approvePairing(code);
    await d.sync.checkPairing();
    return d;
  };
  const all = { a, b: await join('B'), c: await join('C'), d: await join('D'), e: await join('E') };
  for (const d of Object.values(all)) d.id = (await d.sync.devices()).find((e) => e.thisDevice)!.deviceId;
  for (const d of Object.values(all)) await d.sync.devices();
  await a.sync.foundMembership();
  await a.sync.admitMember(all.b.id, 'basic');
  await a.sync.admitMember(all.c.id, 'sub-admin');
  await a.sync.admitMember(all.d.id, 'admin');
  // Each member publishes the public key area keys are sealed to.
  for (const d of [all.a, all.b, all.c, all.d]) await d.sync.syncAreas();
  clock.t += 1000;
  return { provider, clock, ...all };
}
const keysOn = (d: Device, area: string): Promise<SyncAreaKeys> => d.sync.areaKeys(area);
const hexOf = (k: Uint8Array) => Buffer.from(k).toString('hex');
const groupOf = (p: Memory): string => json(p, 'members/founder.json').group;
const signerOf = async (p: Memory, x: Device) => importSigningKey((await x.keyStore.get(`sign:${x.id}`))!, json(p, `devices/${x.id}.json`).sig);
const currentKeyFile = (p: Memory, area: string) => names(p, new RegExp(`^areas/${area}/key-\\d+\\.json$`)).sort((x, y) => Number(/key-(\d+)/.exec(x)![1]) - Number(/key-(\d+)/.exec(y)![1])).at(-1)!;
const generationOf = (p: Memory, area: string): number => json(p, currentKeyFile(p, area)).generation;
/** A rule for `area`, signed by `by` with its real key and put at the path that names it. */
const plantRule = async (p: Memory, by: Device, area: string, reads: string, version: number, as = by, group = groupOf(p), at = area) => {
  const r = { group, area, reads, version, by: by.id };
  const signature = b64url(await signAsDevice(await signerOf(p, as), fields('area rule', 1, r.group, r.area, r.reads, r.version, r.by)));
  await put(p, `areas/${at}/rule.${by.id}.json`, JSON.stringify({ format: 1, ...r, signature }));
};
/** A key record for `area` signed by `by` with its real key, for a key `by` made up, and a grant of it to each of `to`. */
const plantKey = async (p: Memory, by: Device, area: string, generation: number, reads: string, to: Device[] = [], as = by, over: { group?: string; earlier?: [number, Uint8Array][] } = {}) => {
  const key = randomBytes(32);
  const keyId = await areaKeyId(key);
  const group = over.group ?? groupOf(p);
  const nonce = randomBytes(12);
  const plain = Buffer.concat((over.earlier ?? []).map(([n, k]) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return Buffer.concat([b, k]); }));
  const aes = await crypto.subtle.importKey('raw', await hkdf(key, 'keepwell area v1 earlier'), 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields('area earlier', 1, group, area, generation, keyId) }, aes, plain));
  const r = { group, area, generation, reads, keyId, earlier: { nonce: b64url(nonce), sealed: b64url(sealed) }, without: [], by: by.id };
  const signature = b64url(await signAsDevice(await signerOf(p, as), fields('area key', 1, r.group, r.area, r.generation, r.reads, r.keyId, r.earlier.nonce, r.earlier.sealed, 0, r.by)));
  await put(p, `areas/${area}/key-${generation}.json`, JSON.stringify({ format: 1, ...r, signature }));
  for (const d of to) {
    const sender = await sealTo({ to: Buffer.from(json(p, `areas/box-${d.id}.json`).pub, 'base64url'), info: new TextEncoder().encode('keepwell area v1') });
    await put(p, `areas/${area}/to-${generation}.${d.id}.json`, JSON.stringify({ format: 1, ephemeral: b64url(sender.enc), sealed: b64url(await sender.seal(key, fields('area grant', 1, r.group, area, generation, d.id, keyId))) }));
  }
  return key;
};

test('areas need a membership, and an app cannot take their folder', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(provider, clock);
  await a.sync.setUpAccountKey('Mac');
  await assert.rejects(a.sync.areas(), refused('not-member'));
  await assert.rejects(a.sync.setArea('lists', { reads: 'basic' }), refused('not-member'));
  await assert.rejects(a.sync.syncAreas(), refused('not-member'));
  assert.throws(() => checkFolder('areas'), refused('invalid-name'));
});

test('an area made for every member gives each of them one key, and a paired device that is no member none', async () => {
  const { provider, a, b, c, d, e } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  assert.deepEqual(await a.sync.areas(), [{ name: 'lists', reads: 'basic', generation: generationOf(provider, 'lists'), readable: true }]);
  const key = hexOf((await keysOn(a, 'lists')).current.key);
  for (const x of [b, c, d]) {
    const got = await keysOn(x, 'lists');
    assert.equal(hexOf(got.current.key), key);
    assert.equal(got.current.generation, generationOf(provider, 'lists'));
    assert.deepEqual(got.earlier, []);
  }
  await assert.rejects(keysOn(e, 'lists'), refused('not-member'));
  assert.deepEqual(await e.sync.syncAreas(), [{ name: 'lists', reads: 'basic', generation: generationOf(provider, 'lists'), readable: false }]);
  assert.equal(names(provider, /^areas\/lists\/to-/).some((n) => n.includes(e.id)), false);
  assert.equal(provider.files.has(`areas/box-${e.id}.json`), false, 'a device that is no member publishes nothing');
  // The account key is what it was: data outside any area is read as before.
  assert.equal(hexOf(await a.sync.accountKey()), hexOf(await e.sync.accountKey()));
  await assert.rejects(keysOn(a, 'nothing'), refused('not-member'));
  await assert.rejects(keysOn(a, 'Not A Name'), refused('invalid-name'));
});

test('an area named as something every object inherits is an area like any other', async () => {
  const { provider, a, b } = await account();
  await a.sync.setArea('constructor', { reads: 'basic' });
  const generation = generationOf(provider, 'constructor');
  assert.deepEqual(await a.sync.areas(), [{ name: 'constructor', reads: 'basic', generation, readable: true }]);
  assert.equal(hexOf((await keysOn(b, 'constructor')).current.key), hexOf((await keysOn(a, 'constructor')).current.key));
  // A device that has never seen the area remembers nothing of it, so it takes the rule in the folder.
  assert.deepEqual(await b.sync.syncAreas(), [{ name: 'constructor', reads: 'basic', generation, readable: true }]);
});

test('an area is read from its role up, and only an admin or the founder makes or changes one', async () => {
  const { provider, a, b, c, d } = await account();
  for (const x of [c, b]) await assert.rejects(x.sync.setArea('lists', { reads: 'basic' }), refused('not-member'));
  assert.deepEqual(names(provider, /^areas\/lists\//), [], 'and leaves nothing behind');
  await assert.rejects(a.sync.setArea('lists', { reads: 'founder' as 'admin' }), TypeError);
  await d.sync.setArea('reports', { reads: 'admin' });
  await d.sync.setArea('stock', { reads: 'sub-admin' });
  for (const x of [a, b, c, d]) await x.sync.syncAreas();
  const reports = hexOf((await keysOn(d, 'reports')).current.key);
  assert.equal(hexOf((await keysOn(a, 'reports')).current.key), reports);
  for (const x of [b, c]) await assert.rejects(keysOn(x, 'reports'), refused('not-member'));
  assert.equal(hexOf((await keysOn(c, 'stock')).current.key), hexOf((await keysOn(a, 'stock')).current.key));
  await assert.rejects(keysOn(b, 'stock'), refused('not-member'));
  const granted = (area: string) => names(provider, new RegExp(`^areas/${area}/to-`)).map((n) => /\.([^.]+)\.json$/.exec(n)![1]).sort();
  assert.deepEqual(granted('reports'), [a.id, d.id].sort());
  assert.deepEqual(granted('stock'), [a.id, c.id, d.id].sort());
  assert.deepEqual((await b.sync.areas()).map((x) => [x.name, x.reads, x.readable]), [['reports', 'admin', false], ['stock', 'sub-admin', false]]);
});

test('a member admitted later is given the key, and what was written before, by any reader that syncs', async () => {
  const { provider, clock, a, b, c, e } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  const first = await keysOn(b, 'lists');
  clock.t += 1000;
  await c.sync.rekeyArea('lists');
  await a.sync.admitMember(e.id, 'basic');
  await assert.rejects(keysOn(e, 'lists'), refused('not-member'), 'no reader has sealed it to this device yet');
  await e.sync.syncAreas();
  // A basic member is a reader, so it can pass the key on, though it could not change it.
  await b.sync.syncAreas();
  const got = await keysOn(e, 'lists');
  assert.equal(got.current.generation, generationOf(provider, 'lists'));
  assert.equal(hexOf(got.current.key), hexOf((await keysOn(c, 'lists')).current.key));
  assert.deepEqual(got.earlier.map((k) => [k.generation, hexOf(k.key)]), [[first.current.generation, hexOf(first.current.key)]]);
  await assert.rejects(b.sync.rekeyArea('lists'), refused('not-member'));
});

test('removing a member changes the key of every area it read, and of no other', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  await a.sync.setArea('reports', { reads: 'admin' });
  for (const x of [b, c, d]) await x.sync.syncAreas();
  await a.sync.syncAreas();
  const before = { lists: await keysOn(c, 'lists'), reports: await keysOn(d, 'reports') };
  clock.t += 1000;
  await c.sync.removeMember(b.id, { pin: null });
  for (const x of [a, c, d]) await x.sync.syncAreas();
  const after = await keysOn(c, 'lists');
  assert.ok(after.current.generation > before.lists.current.generation);
  assert.notEqual(hexOf(after.current.key), hexOf(before.lists.current.key));
  assert.deepEqual(after.earlier.map((k) => hexOf(k.key)), [hexOf(before.lists.current.key)], 'what was written before still opens');
  for (const x of [a, d]) assert.equal(hexOf((await keysOn(x, 'lists')).current.key), hexOf(after.current.key));
  assert.equal(provider.files.has(`areas/lists/to-${after.current.generation}.${b.id}.json`), false, 'nothing is sealed to the removed device');
  assert.equal(json(provider, currentKeyFile(provider, 'lists')).by, c.id);
  assert.equal((await keysOn(d, 'reports')).current.generation, before.reports.current.generation, 'an area it never read keeps its key');
});

test('lowering a member changes the key of the areas it no longer reads', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  await a.sync.setArea('reports', { reads: 'admin' });
  for (const x of [b, c, d, a]) await x.sync.syncAreas();
  const before = { lists: await keysOn(d, 'lists'), reports: await keysOn(d, 'reports') };
  clock.t += 1000;
  await a.sync.admitMember(d.id, 'basic');
  const reports = await keysOn(a, 'reports');
  assert.ok(reports.current.generation > before.reports.current.generation);
  assert.notEqual(hexOf(reports.current.key), hexOf(before.reports.current.key));
  await d.sync.syncAreas();
  await a.sync.syncAreas();
  await assert.rejects(keysOn(d, 'reports'), refused('not-member'));
  assert.equal(provider.files.has(`areas/reports/to-${reports.current.generation}.${d.id}.json`), false);
  assert.equal((await keysOn(d, 'lists')).current.generation, before.lists.current.generation, 'it still reads this one');
  // Renewing a member in the role it has changes no key.
  await a.sync.admitMember(c.id, 'sub-admin');
  assert.equal((await keysOn(a, 'lists')).current.generation, before.lists.current.generation);
});

test('a rule that lets fewer read changes the key, and one that lets more read gives them what came before', async () => {
  const { clock, a, b, c, d } = await account();
  await a.sync.setArea('stock', { reads: 'basic' });
  const open = await keysOn(b, 'stock');
  clock.t += 1000;
  await d.sync.setArea('stock', { reads: 'admin' });
  const closed = await keysOn(a, 'stock');
  assert.notEqual(hexOf(closed.current.key), hexOf(open.current.key));
  for (const x of [b, c]) {
    await x.sync.syncAreas();
    await assert.rejects(keysOn(x, 'stock'), refused('not-member'));
  }
  clock.t += 1000;
  await a.sync.setArea('stock', { reads: 'sub-admin' });
  const wider = await keysOn(c, 'stock');
  assert.deepEqual(wider.earlier.map((k) => hexOf(k.key)), [hexOf(open.current.key), hexOf(closed.current.key)]);
  await assert.rejects(keysOn(b, 'stock'), refused('not-member'));
});

test('a rule or a key signed by a member too low for it is not taken', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.setArea('reports', { reads: 'admin' });
  await a.sync.setArea('lists', { reads: 'basic' });
  await d.sync.syncAreas();
  const reports = await keysOn(d, 'reports');
  const lists = await keysOn(d, 'lists');
  // A sub-admin and a basic member each sign a rule opening the admins' area, and a rule for an area of their own.
  for (const x of [b, c]) await plantRule(provider, x, 'reports', 'basic', clock.t + DAY);
  await plantRule(provider, c, 'mine', 'basic', clock.t);
  // The sub-admin signs a key for the admins' area and seals it to everyone; the basic member one for an area it reads.
  await plantKey(provider, c, 'reports', clock.t + DAY, 'basic', [a, b, c, d]);
  await plantKey(provider, c, 'reports', clock.t + 2 * DAY, 'admin', [a, b, c, d]);
  await plantKey(provider, b, 'lists', clock.t + DAY, 'basic', [a, b, c, d]);
  for (const x of [a, d]) {
    assert.deepEqual((await x.sync.syncAreas()).map((y) => [y.name, y.reads, y.generation]), [['lists', 'basic', lists.current.generation], ['reports', 'admin', reports.current.generation]]);
    assert.equal(hexOf((await keysOn(x, 'reports')).current.key), hexOf(reports.current.key));
    assert.equal(hexOf((await keysOn(x, 'lists')).current.key), hexOf(lists.current.key));
  }
  for (const x of [b, c]) await assert.rejects(keysOn(x, 'reports'), refused('not-member'));
  // Nor is one that names a signer high enough, signed with another member's key.
  await plantRule(provider, d, 'reports', 'basic', clock.t + 2 * DAY, b);
  await plantKey(provider, d, 'reports', clock.t + 3 * DAY, 'admin', [a, b, c, d], b);
  await plantKey(provider, c, 'lists', clock.t + 3 * DAY, 'basic', [a, b, c, d], b);
  assert.deepEqual((await a.sync.areas()).map((y) => [y.name, y.reads, y.generation]), [['lists', 'basic', lists.current.generation], ['reports', 'admin', reports.current.generation]]);
  // A rule numbered further ahead than any clock explains is not followed, whoever signed it.
  await plantRule(provider, d, 'reports', 'basic', clock.t + 367 * DAY);
  assert.equal((await a.sync.areas()).find((y) => y.name === 'reports')?.reads, 'admin');
  // Nor a real admin's rule for another membership, or for another area and copied into this one's folder.
  await plantRule(provider, d, 'reports', 'basic', clock.t + 3 * DAY, d, 'another-group');
  assert.equal((await a.sync.areas()).find((y) => y.name === 'reports')?.reads, 'admin');
  await provider.remove('t', `areas/reports/rule.${d.id}.json`);
  await plantRule(provider, d, 'reports', 'basic', clock.t + 3 * DAY, d, groupOf(provider), 'lists');
  assert.equal((await a.sync.areas()).find((y) => y.name === 'reports')?.reads, 'admin');
  await provider.remove('t', `areas/lists/rule.${d.id}.json`);
  // A sub-admin does sign keys for an area it reads, and a number no clock explains is not followed.
  await plantKey(provider, c, 'lists', clock.t + 367 * DAY, 'basic', [a, b, c, d]);
  assert.equal((await keysOn(a, 'lists')).current.generation, lists.current.generation);
  const theirs = await plantKey(provider, c, 'lists', clock.t + 365 * DAY, 'basic', [a, b, c, d]);
  assert.equal(hexOf((await keysOn(a, 'lists')).current.key), hexOf(theirs));
});

test('the folder cannot put an earlier key or rule back on a device that has read a later one', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  const old = await keysOn(c, 'lists');
  const oldFiles = new Map([...provider.files.entries()].filter(([n]) => n.startsWith('areas/lists/')).map(([n, f]) => [n, Buffer.from(f.bytes).toString()]));
  clock.t += 1000;
  await a.sync.setArea('lists', { reads: 'admin' });
  const next = await keysOn(d, 'lists');
  await c.sync.syncAreas();
  // The folder goes back to how it was: the later rule and key deleted, the earlier ones in place.
  for (const n of names(provider, /^areas\/lists\/(rule|key)/)) if (!oldFiles.has(n)) await provider.remove('t', n);
  for (const [n, text] of oldFiles) await put(provider, n, text);
  assert.deepEqual((await d.sync.areas()).map((x) => [x.reads, x.generation, x.readable]), [['admin', 0, false]], 'between keys, not back on the old one');
  await assert.rejects(keysOn(d, 'lists'), refused('not-member'));
  // The sub-admin read the later rule too, and gives the old key to nobody under it.
  await assert.rejects(keysOn(c, 'lists'), refused('not-member'));
  // A device that had read neither takes what the folder shows: the limit the spec states.
  assert.equal(hexOf((await keysOn(b, 'lists')).current.key), hexOf(old.current.key));
  // The admin's next sync signs the rule again and makes a key above the one it remembers, carrying the keys it held.
  clock.t += 1000;
  await d.sync.syncAreas();
  const mended = await keysOn(d, 'lists');
  assert.ok(mended.current.generation > next.current.generation);
  assert.deepEqual(mended.earlier.map((k) => hexOf(k.key)), [hexOf(old.current.key), hexOf(next.current.key)]);
  assert.equal(json(provider, currentKeyFile(provider, 'lists')).reads, 'admin');
  const rules = names(provider, /^areas\/lists\/rule\./).map((n) => json(provider, n)).sort((x, y) => y.version - x.version);
  assert.deepEqual([rules[0].reads, rules[0].by], ['admin', d.id], 'the rule it remembered is in the folder again, above the one put back');
  await a.sync.syncAreas();
  await b.sync.syncAreas();
  await assert.rejects(keysOn(b, 'lists'), refused('not-member'));
});

test('a key made under a rule a device has not read is still not handed below the role its signer sealed it to', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  clock.t += 1000;
  await a.sync.setArea('lists', { reads: 'admin' });
  const generation = generationOf(provider, 'lists');
  // The admin was away for the change, and the later rule is gone from the folder before it looks.
  await provider.remove('t', names(provider, /^areas\/lists\/rule\./).find((n) => json(provider, n).reads === 'admin')!);
  await plantRule(provider, a, 'lists', 'basic', clock.t - 5000);
  assert.deepEqual((await d.sync.syncAreas()).map((x) => [x.reads, x.generation, x.readable]), [['admin', generation, true]]);
  for (const x of [b, c]) {
    await x.sync.syncAreas();
    assert.equal(provider.files.has(`areas/lists/to-${generation}.${x.id}.json`), false);
    await assert.rejects(keysOn(x, 'lists'), refused('not-member'));
  }
  // Nor does a key change by that admin widen it.
  clock.t += 1000;
  await d.sync.rekeyArea('lists');
  assert.equal(json(provider, currentKeyFile(provider, 'lists')).reads, 'admin');
  assert.deepEqual(names(provider, new RegExp(`^areas/lists/to-${generationOf(provider, 'lists')}\\.`)).length, 2);
  // Nor the key it makes once the folder has lost every key record: it remembers how far the last one went.
  for (const n of names(provider, /^areas\/lists\/key-/)) await provider.remove('t', n);
  clock.t += 1000;
  assert.deepEqual((await d.sync.syncAreas()).map((x) => [x.reads, x.readable]), [['admin', true]]);
  assert.equal(json(provider, currentKeyFile(provider, 'lists')).reads, 'admin');
  for (const x of [b, c]) assert.equal(provider.files.has(`areas/lists/to-${generationOf(provider, 'lists')}.${x.id}.json`), false);
});

test('a key is sealed only to the public key a member signed for itself', async () => {
  const { provider, clock, a, b, d } = await account();
  const real = json(provider, `areas/box-${d.id}.json`);
  // The basic member puts its own public key in the admin's place: unsigned, signed by itself, and with the admin's signature for another key.
  const mine = json(provider, `areas/box-${b.id}.json`);
  const forged = { group: real.group, deviceId: d.id, pub: mine.pub };
  const bySelf = b64url(await signAsDevice(await signerOf(provider, b), fields('area box', 1, forged.group, forged.deviceId, forged.pub)));
  for (const signature of [bySelf, real.signature, mine.signature]) {
    await put(provider, `areas/box-${d.id}.json`, JSON.stringify({ format: 1, ...forged, signature }));
    clock.t += 1000;
    await a.sync.setArea('reports', { reads: 'admin' });
    await a.sync.rekeyArea('reports');
    assert.equal(provider.files.has(`areas/reports/to-${generationOf(provider, 'reports')}.${d.id}.json`), false, 'no key is sealed to a public key the member did not sign');
  }
  // Nor does a statement in the basic member's own file, truly signed by it, that names the admin.
  await provider.remove('t', `areas/box-${d.id}.json`);
  await put(provider, `areas/box-${b.id}.json`, JSON.stringify({ format: 1, ...forged, signature: bySelf }));
  clock.t += 1000;
  await a.sync.rekeyArea('reports');
  assert.equal(provider.files.has(`areas/reports/to-${generationOf(provider, 'reports')}.${d.id}.json`), false);
  await d.sync.syncAreas();
  assert.equal(json(provider, `areas/box-${d.id}.json`).pub, real.pub, 'the member puts its own statement back');
  await a.sync.syncAreas();
  assert.equal(hexOf((await keysOn(d, 'reports')).current.key), hexOf((await keysOn(a, 'reports')).current.key));
});

test('a grant that does not open is cleared and written again, and a key that is not the signed one is not used', async () => {
  const { provider, a, b } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  const generation = generationOf(provider, 'lists');
  const path = `areas/lists/to-${generation}.${b.id}.json`;
  const real = await keysOn(b, 'lists');
  // Another key, sealed to this device as a grant must be, but not the key the record names.
  const other = randomBytes(32);
  const record = json(provider, currentKeyFile(provider, 'lists'));
  const sender = await sealTo({ to: Buffer.from(json(provider, `areas/box-${b.id}.json`).pub, 'base64url'), info: new TextEncoder().encode('keepwell area v1') });
  for (const text of ['{}', 'junk', JSON.stringify({ format: 1, ephemeral: b64url(sender.enc), sealed: b64url(await sender.seal(other, fields('area grant', 1, record.group, 'lists', generation, b.id, record.keyId))) })]) {
    await put(provider, path, text);
    await assert.rejects(keysOn(b, 'lists'), refused('not-member'));
    await b.sync.syncAreas();
    assert.equal(provider.files.has(path), false);
    await a.sync.syncAreas();
    assert.equal(hexOf((await keysOn(b, 'lists')).current.key), hexOf(real.current.key));
  }
});

test('a key signed by a member since removed is not current, and the remover makes the next', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  clock.t += 1000;
  await c.sync.rekeyArea('lists');
  for (const x of [a, b, d]) await x.sync.syncAreas();
  const theirs = await keysOn(b, 'lists');
  assert.equal(json(provider, currentKeyFile(provider, 'lists')).by, c.id);
  clock.t += 1000;
  await d.sync.removeMember(c.id, { pin: null });
  await b.sync.syncAreas();
  await d.sync.syncAreas();
  const after = await keysOn(b, 'lists');
  assert.ok(after.current.generation > theirs.current.generation);
  assert.equal(json(provider, currentKeyFile(provider, 'lists')).by, d.id);
  assert.equal(after.earlier.some((k) => hexOf(k.key) === hexOf(theirs.current.key)), true);
  assert.equal(provider.files.has(`areas/lists/to-${after.current.generation}.${c.id}.json`), false);
});

test('on a sealed store areas work the same, and nothing in a file name says what they are', async () => {
  const { provider, clock, a, b, c, d } = await account(true);
  await a.sync.setArea('lists', { reads: 'basic' });
  await d.sync.setArea('reports', { reads: 'admin' });
  for (const x of [a, b, c, d]) await x.sync.syncAreas();
  assert.equal(hexOf((await keysOn(b, 'lists')).current.key), hexOf((await keysOn(a, 'lists')).current.key));
  await assert.rejects(keysOn(c, 'reports'), refused('not-member'));
  assert.equal([...provider.files.keys()].some((n) => n.includes('areas') || n.includes('lists')), false);
  const before = await keysOn(a, 'lists');
  clock.t += 1000;
  await a.sync.removeMember(b.id, { pin: null });
  for (const x of [c, d]) await x.sync.syncAreas();
  const after = await keysOn(c, 'lists');
  assert.ok(after.current.generation > before.current.generation);
  assert.deepEqual(after.earlier.map((k) => hexOf(k.key)), [hexOf(before.current.key)]);
});

test('the vectors: a rule, a key record, a statement and a grant check as the spec says, and no changed one does', async () => {
  const v = JSON.parse(readFileSync(new URL('./vectors/areas.json', import.meta.url), 'utf8'));
  const signed = (signature: string, data: Uint8Array) => verifyDeviceSignature(v.signingKey, Buffer.from(signature, 'base64url'), data);
  const { rule, record, box, grant } = { rule: v.rule.file, record: v.record.file, box: v.box.file, grant: v.grant.file };
  const key = Buffer.from(v.key, 'hex');
  assert.equal(await areaKeyId(key), v.keyId);
  assert.equal(record.keyId, v.keyId);
  assert.equal(v.rule.path, `areas/${rule.area}/rule.${rule.by}.json`);
  assert.equal(v.record.path, `areas/${record.area}/key-${record.generation}.json`);
  const ruleBytes = (r: typeof rule) => fields('area rule', 1, r.group, r.area, r.reads, r.version, r.by);
  const recordBytes = (r: typeof record) => fields('area key', 1, r.group, r.area, r.generation, r.reads, r.keyId, r.earlier.nonce, r.earlier.sealed, r.without.length, ...r.without.flatMap((w: { deviceId: string; below: number }) => [w.deviceId, w.below]), r.by);
  const boxBytes = (b: typeof box) => fields('area box', 1, b.group, b.deviceId, b.pub);
  assert.equal(await signed(rule.signature, ruleBytes(rule)), true);
  assert.equal(await signed(record.signature, recordBytes(record)), true);
  assert.equal(await signed(box.signature, boxBytes(box)), true);
  for (const field of ['group', 'area', 'reads', 'version', 'by']) assert.equal(await signed(rule.signature, ruleBytes({ ...rule, [field]: field === 'version' ? rule.version + 1 : 'basic' })), false, `rule ${field}`);
  for (const field of ['group', 'area', 'generation', 'reads', 'keyId', 'by']) assert.equal(await signed(record.signature, recordBytes({ ...record, [field]: field === 'generation' ? record.generation + 1 : 'basic' })), false, `record ${field}`);
  assert.equal(await signed(record.signature, recordBytes({ ...record, earlier: { ...record.earlier, nonce: 'AAAAAAAAAAAAAAAA' } })), false);
  assert.equal(record.without.length, 1);
  for (const without of [[], [{ ...record.without[0], below: record.without[0].below - 1 }], [{ ...record.without[0], deviceId: 'devB' }]]) assert.equal(await signed(record.signature, recordBytes({ ...record, without })), false);
  for (const field of ['group', 'deviceId', 'pub']) assert.equal(await signed(box.signature, boxBytes({ ...box, [field]: 'x' })), false, `statement ${field}`);
  // The earlier keys open under the key, bound to the record they came in.
  const earlierKey = await crypto.subtle.importKey('raw', await hkdf(key, 'keepwell area v1 earlier'), 'AES-GCM', false, ['decrypt']);
  const earlier = (generation: number) => crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(record.earlier.nonce, 'base64url'), additionalData: fields('area earlier', 1, record.group, record.area, generation, record.keyId) }, earlierKey, Buffer.from(record.earlier.sealed, 'base64url'));
  const plain = Buffer.from(await earlier(record.generation));
  assert.equal(plain.length, 40);
  assert.equal(Number(plain.readBigUInt64BE(0)), v.earlier[0].generation);
  assert.equal(plain.subarray(8).toString('hex'), v.earlier[0].key);
  await assert.rejects(earlier(record.generation + 1));
  // The grant opens with the reader's private key, and only as a grant of this key to this device in this area.
  const pair = await deriveKeyPair(Buffer.from(v.boxIkm, 'hex'));
  assert.equal(b64url(pair.publicKey), box.pub);
  const open = async (area: string, generation: number, deviceId: string, keyId: string) => (await openFrom({ own: pair.privateKey, enc: Buffer.from(grant.ephemeral, 'base64url'), info: new TextEncoder().encode('keepwell area v1') }))?.open(Buffer.from(grant.sealed, 'base64url'), fields('area grant', 1, record.group, area, generation, deviceId, keyId));
  assert.equal(Buffer.from((await open(record.area, record.generation, box.deviceId, v.keyId))!).toString('hex'), v.key);
  for (const wrong of [open('lists', record.generation, box.deviceId, v.keyId), open(record.area, record.generation + 1, box.deviceId, v.keyId), open(record.area, record.generation, 'devA', v.keyId), open(record.area, record.generation, box.deviceId, '00'.repeat(16))]) assert.equal(await wrong, null);
});

test('a member whose time has run out is given no new key until it is renewed', async () => {
  const { provider, clock, a, b, c } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  clock.t += 91 * DAY;
  await a.sync.renewMembers();
  await assert.rejects(keysOn(b, 'lists'), refused('not-member'), 'a lapsed member is not a reader');
  await a.sync.rekeyArea('lists');
  const generation = generationOf(provider, 'lists');
  assert.deepEqual(names(provider, new RegExp(`^areas/lists/to-${generation}\\.`)), [`areas/lists/to-${generation}.${a.id}.json`]);
  await a.sync.admitMember(c.id, 'sub-admin');
  await c.sync.syncAreas();
  assert.equal(hexOf((await keysOn(c, 'lists')).current.key), hexOf((await keysOn(a, 'lists')).current.key));
  assert.equal(provider.files.has(`areas/lists/to-${generation}.${b.id}.json`), false);
});

test('a key change that could not be made at a lowering is owed, and until it is made the lowered member is refused', async () => {
  const { provider, clock, a, c, d } = await account();
  await a.sync.setArea('reports', { reads: 'admin' });
  await d.sync.syncAreas();
  const before = await keysOn(d, 'reports');
  // The folder refuses the new key's record: the lowering is signed, the key change is not made.
  const write = provider.write.bind(provider);
  provider.write = async (...args: Parameters<typeof write>) => {
    if (/^areas\/reports\/key-/.test(args[1])) throw new SyncError('http', 'the write failed');
    return write(...args);
  };
  clock.t += 1000;
  await a.sync.admitMember(d.id, 'sub-admin');
  provider.write = write;
  assert.equal(generationOf(provider, 'reports'), before.current.generation);
  await assert.rejects(keysOn(d, 'reports'), refused('not-member'), 'it holds the key, and is no longer a reader');
  // Another reader does not hand it the key either, and the device that lowered it makes the change when it next can.
  await c.sync.syncAreas();
  await a.sync.syncAreas();
  const after = await keysOn(a, 'reports');
  assert.ok(after.current.generation > before.current.generation);
  assert.deepEqual(after.earlier.map((k) => hexOf(k.key)), [hexOf(before.current.key)]);
  assert.equal(provider.files.has(`areas/reports/to-${after.current.generation}.${d.id}.json`), false);
  // Made once: nothing is owed any more.
  await a.sync.syncAreas();
  assert.equal(generationOf(provider, 'reports'), after.current.generation);
});

test('a key record written over with another key at the same number is not taken by a device that read the first', async () => {
  const { provider, clock, a, b, c } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  clock.t += 1000;
  await c.sync.rekeyArea('lists');
  await a.sync.syncAreas();
  const read = await keysOn(b, 'lists');
  const other = await plantKey(provider, c, 'lists', read.current.generation, 'basic', [a, b, c]);
  await assert.rejects(keysOn(b, 'lists'), refused('not-member'), 'between keys');
  clock.t += 1000;
  await a.sync.syncAreas();
  const next = await keysOn(b, 'lists');
  assert.ok(next.current.generation > read.current.generation);
  assert.notEqual(hexOf(next.current.key), hexOf(other));
  assert.deepEqual(next.earlier.map((k) => hexOf(k.key)).includes(hexOf(other)), false);
});

/** Puts `members/` back exactly as `before` had it. */
const membersOf = (p: Memory) => new Map([...p.files.entries()].filter(([n]) => n.startsWith('members/')).map(([n, f]) => [n, Buffer.from(f.bytes).toString()]));
const putBack = async (p: Memory, before: Map<string, string>) => {
  for (const n of names(p, /^members\//)) if (!before.has(n)) await p.remove('t', n);
  for (const [n, text] of before) await put(p, n, text);
};

test('a device shown the membership from before a lowering or a removal still seals the new key to no one it left out', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.setArea('stock', { reads: 'sub-admin' });
  await a.sync.setArea('lists', { reads: 'basic' });
  for (const x of [a, b, c, d]) await x.sync.syncAreas();
  const before = membersOf(provider);
  clock.t += 1000;
  await a.sync.admitMember(c.id, 'basic');
  const stock = generationOf(provider, 'stock');
  assert.deepEqual(json(provider, currentKeyFile(provider, 'stock')).without.map((w: { deviceId: string }) => w.deviceId), [c.id]);
  // The lowered member puts the membership back as it was. The admin had not read the lowering.
  await putBack(provider, before);
  assert.equal((await d.sync.members()).members.find((m) => m.deviceId === c.id)?.role, 'sub-admin', 'the admin is shown the earlier role');
  await d.sync.syncAreas();
  await c.sync.syncAreas();
  assert.equal(provider.files.has(`areas/stock/to-${stock}.${c.id}.json`), false);
  await assert.rejects(keysOn(c, 'stock'), refused('not-member'));
  // Nor does a key the admin makes itself go to it, though the admin still reads it as a sub-admin.
  clock.t += 1000;
  await d.sync.rekeyArea('stock');
  assert.equal(provider.files.has(`areas/stock/to-${generationOf(provider, 'stock')}.${c.id}.json`), false);
  // The same after a removal, with a basic member handing the key on.
  clock.t += 1000;
  await a.sync.admitMember(c.id, 'basic');
  const again = membersOf(provider);
  clock.t += 1000;
  await a.sync.removeMember(c.id, { pin: null });
  const lists = generationOf(provider, 'lists');
  await putBack(provider, again);
  await b.sync.syncAreas();
  assert.equal((await b.sync.members()).members.some((m) => m.deviceId === c.id), true, 'the basic member is shown it as a member still');
  assert.equal(provider.files.has(`areas/lists/to-${lists}.${c.id}.json`), false);
});

test('a member raised again after a lowering is given the key', async () => {
  const { provider, clock, a, c } = await account();
  await a.sync.setArea('stock', { reads: 'sub-admin' });
  await c.sync.syncAreas();
  clock.t += 1000;
  await a.sync.admitMember(c.id, 'basic');
  clock.t += 1000;
  await a.sync.admitMember(c.id, 'sub-admin');
  await a.sync.syncAreas();
  assert.equal(json(provider, currentKeyFile(provider, 'stock')).without.some((w: { deviceId: string }) => w.deviceId === c.id), true, 'still named, and past the number named');
  assert.equal(hexOf((await keysOn(c, 'stock')).current.key), hexOf((await keysOn(a, 'stock')).current.key));
});

test('a member raised again by the first record that can follow its lowering is given the key', async () => {
  const { provider, clock, a, c } = await account();
  await a.sync.setArea('stock', { reads: 'sub-admin' });
  await c.sync.syncAreas();
  clock.t += 1000;
  await a.sync.admitMember(c.id, 'basic');
  const { below } = json(provider, currentKeyFile(provider, 'stock')).without.find((w: { deviceId: string }) => w.deviceId === c.id);
  clock.t = below;
  await a.sync.admitMember(c.id, 'sub-admin');
  assert.equal(json(provider, `members/device-${c.id}.${a.id}.json`).version, below + 1, 'no record raising it can carry a lower number, the lowering itself has the one named');
  await a.sync.syncAreas();
  assert.equal(hexOf((await keysOn(c, 'stock')).current.key), hexOf((await keysOn(a, 'stock')).current.key));
});

test('a device that read a key only under an earlier membership still keeps the lowered member out of the key it makes next', async () => {
  const { provider, clock, a, c, d } = await account();
  await a.sync.setArea('stock', { reads: 'sub-admin' });
  for (const x of [c, d, a]) await x.sync.syncAreas();
  const before = membersOf(provider);
  clock.t += 1000;
  await a.sync.admitMember(c.id, 'basic');
  await putBack(provider, before);
  // The admin reads the new key, and who it is kept from, while shown the earlier membership. Then the record goes.
  await d.sync.areas();
  await provider.remove('t', currentKeyFile(provider, 'stock'));
  clock.t += 1000;
  await d.sync.syncAreas();
  const made = json(provider, currentKeyFile(provider, 'stock'));
  assert.equal(made.by, d.id);
  assert.equal(made.without.some((w: { deviceId: string }) => w.deviceId === c.id), true);
  assert.equal(provider.files.has(`areas/stock/to-${made.generation}.${c.id}.json`), false);
});

test('a key signed by a member whose time has run out is not taken, and the next signer to sync makes another', async () => {
  const { provider, clock, a, b, c } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  clock.t += 1000;
  await c.sync.rekeyArea('lists');
  await a.sync.syncAreas();
  const theirs = await keysOn(a, 'lists');
  clock.t += 91 * DAY;
  await a.sync.renewMembers();
  assert.equal((await a.sync.areas())[0]?.generation, 0, 'its signer has lapsed: between keys');
  // The lapsed sub-admin signs a new key and seals it to everyone.
  await plantKey(provider, c, 'lists', clock.t + DAY, 'basic', [a, b, c]);
  assert.equal((await a.sync.areas())[0]?.generation, 0);
  await a.sync.syncAreas();
  const next = await keysOn(a, 'lists');
  assert.equal(json(provider, currentKeyFile(provider, 'lists')).by === c.id, true, 'the planted record has the higher number');
  assert.equal(json(provider, `areas/lists/key-${next.current.generation}.json`).by, a.id);
  assert.deepEqual(next.earlier.map((k) => hexOf(k.key)).includes(hexOf(theirs.current.key)), true);
  assert.equal(provider.files.has(`areas/lists/to-${next.current.generation}.${c.id}.json`), false);
});

test('a later key record cannot put another key in an earlier one\'s place, nor one at or above its own number', async () => {
  const { provider, clock, a, b, c } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  const first = await keysOn(b, 'lists');
  const fake = randomBytes(32);
  const generation = clock.t + DAY;
  await plantKey(provider, c, 'lists', generation, 'basic', [a, b, c], c, { earlier: [[first.current.generation, fake], [generation, fake], [generation + 5, fake]] });
  const got = await keysOn(b, 'lists');
  assert.equal(got.current.generation, generation);
  assert.deepEqual(got.earlier.map((k) => [k.generation, hexOf(k.key)]), [[first.current.generation, hexOf(first.current.key)]], 'the key it knew, from its own grant');
  clock.t += 2 * DAY;
  await a.sync.rekeyArea('lists');
  assert.deepEqual((await keysOn(a, 'lists')).earlier.map((k) => hexOf(k.key)).includes(hexOf(fake)), false);
});

test('a key record counts only in its own membership, and only signed by a reader of the role it names', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  const lists = await keysOn(a, 'lists');
  await plantKey(provider, c, 'lists', clock.t + DAY, 'basic', [a, b, c, d], c, { group: 'another-group' });
  // A sub-admin signs a key for an area it reads, but says it is for admins only: it could not sign an admins' key.
  await plantKey(provider, c, 'lists', clock.t + 2 * DAY, 'admin', [a, d]);
  assert.equal(hexOf((await keysOn(a, 'lists')).current.key), hexOf(lists.current.key));
  assert.equal((await a.sync.areas())[0]?.reads, 'basic');
});

test('of two rules with one number the one that lets fewer read is in force', async () => {
  const { provider, clock, a, b, d } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  await plantRule(provider, a, 'lists', 'basic', clock.t + DAY);
  await plantRule(provider, d, 'lists', 'admin', clock.t + DAY);
  assert.equal((await b.sync.areas())[0]?.reads, 'admin');
  await assert.rejects(keysOn(b, 'lists'), refused('not-member'));
});

test('a rule this device remembers falls with its signer, and the key stays where its own record put it', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await d.sync.setArea('reports', { reads: 'admin' });
  await a.sync.syncAreas();
  const key = await keysOn(a, 'reports');
  // The admin that signed the rule is lowered while the founder cannot write the area's files; then the folder loses the key record.
  const write = provider.write.bind(provider);
  provider.write = async (...args: Parameters<typeof write>) => {
    if (/^areas\/reports\//.test(args[1])) throw new SyncError('http', 'the write failed');
    return write(...args);
  };
  clock.t += 1000;
  await a.sync.admitMember(d.id, 'basic');
  assert.deepEqual(await a.sync.areas(), [], 'no rule: its signer could no longer sign it');
  // An earlier rule that lets everyone read is put in the folder, and the key record is gone.
  provider.write = write;
  await plantRule(provider, a, 'reports', 'basic', clock.t - 60_000);
  await provider.remove('t', currentKeyFile(provider, 'reports'));
  assert.deepEqual(await a.sync.areas(), [], 'and no earlier rule in its place');
  await a.sync.syncAreas();
  // The founder signed the rule it remembered again, and the new key went no lower than the last.
  assert.deepEqual((await a.sync.areas()).map((x) => [x.reads, x.readable]), [['admin', true]]);
  const record = json(provider, currentKeyFile(provider, 'reports'));
  assert.equal(record.reads, 'admin');
  assert.ok(record.generation > key.current.generation);
  for (const x of [b, c, d]) assert.equal(provider.files.has(`areas/reports/to-${record.generation}.${x.id}.json`), false);
});

test('a key change passes by a number whose path is taken, and leaves no key current that nobody can open', async () => {
  const { provider, clock, a, b } = await account();
  await a.sync.setArea('lists', { reads: 'basic' });
  // A basic member fills the next number's path, and a grant at it for another reader.
  clock.t += 1000;
  await put(provider, `areas/lists/key-${clock.t}.json`, 'junk');
  await put(provider, `areas/lists/to-${clock.t}.${b.id}.json`, 'theirs');
  await a.sync.rekeyArea('lists');
  assert.equal(generationOf(provider, 'lists'), clock.t + 1);
  assert.equal(Buffer.from(provider.files.get(`areas/lists/to-${clock.t}.${b.id}.json`)!.bytes).toString(), 'theirs', 'nothing at the taken number is written over');
  // A write of a grant fails: the record is not there either.
  const write = provider.write.bind(provider);
  provider.write = async (...args: Parameters<typeof write>) => {
    if (/^areas\/lists\/to-/.test(args[1])) throw new SyncError('http', 'the write failed');
    return write(...args);
  };
  clock.t += 1000;
  await assert.rejects(a.sync.rekeyArea('lists'), refused('http'));
  provider.write = write;
  assert.equal(generationOf(provider, 'lists'), clock.t - 999);
  assert.equal((await keysOn(b, 'lists')).current.generation, clock.t - 999);
});
