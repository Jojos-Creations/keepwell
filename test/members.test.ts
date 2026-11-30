/** Membership: records signed down from a founder, and what a device refuses to take as one. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { Sync, SyncKv, SyncProvider, SyncRole } from '../src/index.js';
import { b64url, fields, hkdf, utf8 } from '../src/bytes.js';
import { importSigningKey, newSigningKey, signAsDevice } from '../src/deviceSign.js';
import { fromBase32, keyIdOf, openGrant, requestIdOf, rosterEntryOf, sealGrant } from '../src/account.js';
import { sealTo } from '../src/hpke.js';
import { vaultIdOf } from '../src/vault.js';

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

async function device(provider: SyncProvider, clock: { t: number }, keyStore = memoryKeyStore()) {
  const kv = memoryKv();
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return { sync, keyStore, kv, id: '' };
}
type Device = Awaited<ReturnType<typeof device>>;

/** An account with devices a to e paired, a the founder. Nobody else is a member yet. */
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
  // Every device reads the whole roster once, so each has pinned the others' signing keys.
  for (const d of Object.values(all)) await d.sync.devices();
  const { founderCode } = await a.sync.foundMembership();
  return { provider, clock, code: founderCode, ...all };
}
const roleOf = async (on: Sync, d: Device): Promise<SyncRole | undefined> => (await on.members()).members.find((m) => m.deviceId === d.id && !m.expired)?.role;
const rolesOn = async (on: Device, ...of: Device[]) => Promise.all(of.map((d) => roleOf(on.sync, d)));
/** The file `by` signed for `d`. */
const memberFile = (d: Device | string, by: Device | string) => `members/device-${typeof d === 'string' ? d : d.id}.${typeof by === 'string' ? by : by.id}.json`;
const text = (p: Memory, name: string) => Buffer.from(p.files.get(name)!.bytes).toString();
const MAX = Number.MAX_SAFE_INTEGER;
const T0 = 1_767_225_700_000;

/** What a member gone bad has: its own signing key, and a folder it can write anything into. */
const signerOf = async (p: Memory, x: Device) => importSigningKey((await x.keyStore.get(`sign:${x.id}`))!, json(p, `devices/${x.id}.json`).sig);
const groupOf = (p: Memory): string => json(p, 'members/founder.json').group;
const sigOf = (p: Memory, x: Device): string => json(p, `devices/${x.id}.json`).sig;
type Fields = { group: string; deviceId: string; sig: string; name: string; role: string; by: string; version: number; joinedAt: number; issuedAt: number; validUntil: number };
const signedRecord = async (r: Fields, privateKey: CryptoKey) => {
  const bytes = fields('member', 1, r.group, r.deviceId, r.sig, r.name, r.role, r.by, r.version, r.joinedAt, r.issuedAt, r.validUntil);
  return JSON.stringify({ format: 1, ...r, signature: b64url(await signAsDevice(privateKey, bytes)) });
};
type Code = { code: string; codeNonce: string; codeSealed: string; n: number; handover: string };
/** A founder's record, with what a founder's record carries, signed by the key it names. */
const signedFounder = async (r: Fields & Code, privateKey: CryptoKey) => {
  const bytes = fields('member', 1, r.group, r.deviceId, r.sig, r.name, r.role, r.by, r.version, r.joinedAt, r.issuedAt, r.validUntil, r.code, r.codeNonce, r.codeSealed, r.n, r.handover);
  return JSON.stringify({ format: 1, ...r, signature: b64url(await signAsDevice(privateKey, bytes)) });
};
/** A founder's record bound under the account key `x` holds, as SPEC "Records" lays the binding out. */
const boundText = async (p: Memory, x: Device, record: string): Promise<string> => {
  const keyId = json(p, 'keys/account.json').keyId as string;
  const key = await crypto.subtle.importKey('raw', await hkdf((await x.keyStore.get(keyId))!, 'keepwell founder bound v1'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const r = JSON.parse(record);
  const tag = await crypto.subtle.sign('HMAC', key, fields('member founder bound', 1, keyId, r.group, r.deviceId, r.sig, r.code, r.n));
  return JSON.stringify({ ...r, boundKey: keyId, bound: b64url(new Uint8Array(tag)) });
};
const unbound = (record: string): string => {
  const { boundKey: _key, bound: _bound, ...r } = JSON.parse(record);
  return JSON.stringify(r);
};
/** A record for `target` in `role`, signed by `by` with its real key (or `as`'s) and put at the path that names `by`. */
const plant = async (p: Memory, by: Device, target: Device | { id: string; sig: string }, role: string, over: Partial<Fields> = {}, as = by) => {
  const sig = 'sig' in target ? target.sig : sigOf(p, target);
  const r: Fields = { group: groupOf(p), deviceId: target.id, sig, name: 'planted', role, by: by.id, version: T0, joinedAt: T0, issuedAt: T0, validUntil: T0 + 90 * DAY, ...over };
  await put(p, memberFile(r.deviceId, r.by), await signedRecord(r, await signerOf(p, as)));
};
const plantRemoval = async (p: Memory, by: Device, n: number, target: string, under: string, below = MAX, as = by) => {
  const r = { group: groupOf(p), deviceId: target, below, under, by: by.id, n };
  const signature = b64url(await signAsDevice(await signerOf(p, as), fields('member removed', 1, r.group, r.deviceId, r.below, r.under, r.by, r.n)));
  await put(p, `members/removed-${by.id}-${n}.json`, JSON.stringify({ format: 1, ...r, signature }));
};

test('an account has no membership until a device founds one, and only one device can', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(provider, clock);
  await a.sync.setUpAccountKey('Mac');
  assert.deepEqual(await a.sync.members(), { founded: false, role: undefined, members: [] });
  assert.deepEqual(await a.sync.renewMembers(), []);
  await assert.rejects(a.sync.admitMember('abc', 'basic'), refused('not-member'));
  await assert.rejects(a.sync.removeMember('abc'), refused('not-member'));

  await a.sync.foundMembership();
  const m = await a.sync.members();
  assert.equal(m.founded, true);
  assert.equal(m.role, 'founder');
  assert.equal(m.members.length, 1);
  assert.equal(m.members[0]?.name, 'Mac');
  assert.equal(m.members[0]?.validUntil, clock.t + 90 * DAY);
  assert.equal(m.members[0]?.admittedBy, m.members[0]?.deviceId);
  await assert.rejects(a.sync.foundMembership(), refused('already-set-up'));
});

test('a founder\'s record without a founder code, counted past what a file may carry, or not bound under the account key, is not one', async () => {
  const provider = memorySyncProvider();
  const solo = await device(provider, { t: T0 });
  await solo.sync.setUpAccountKey('Mac');
  const key = await newSigningKey();
  const r: Fields = { group: 'ffffffffffffffffffffffffffffffff', deviceId: 'someone', sig: key.sig, name: 'X', role: 'founder', by: 'someone', version: T0, joinedAt: T0, issuedAt: T0, validUntil: T0 + 90 * DAY };
  await put(provider, 'members/founder.json', await signedRecord(r, key.privateKey));
  assert.equal((await solo.sync.members()).founded, false);
  const code = { code: key.sig, codeNonce: 'AA', codeSealed: 'AA', handover: '' };
  await put(provider, 'members/founder.json', await signedFounder({ ...r, ...code, n: 1_000_000_000_000_000 }, key.privateKey));
  assert.equal((await solo.sync.members()).founded, false);
  const whole = await signedFounder({ ...r, ...code, n: 0 }, key.privateKey);
  await put(provider, 'members/founder.json', whole);
  assert.equal((await solo.sync.members()).founded, false, 'well formed, but anyone who can write the folder could have put it there');
  await put(provider, 'members/founder.json', await boundText(provider, solo, whole));
  assert.equal((await solo.sync.members()).founded, true, 'the same record, bound under the account key');
});

test('a founder put in the folder without the account key blocks neither pairing nor cutting a device off', async () => {
  const provider = memorySyncProvider();
  const clock = { t: T0 };
  const a = await device(provider, clock);
  await a.sync.setUpAccountKey('Mac');
  const join = async (name: string) => {
    clock.t += 1000;
    const d = await device(provider, clock);
    const { code } = await d.sync.requestPairing(name);
    await a.sync.approvePairing(code);
    await d.sync.checkPairing();
    d.id = (await d.sync.devices()).find((e) => e.thisDevice)!.deviceId;
    return d;
  };
  const b = await join('B');
  const theirs = await newSigningKey();
  const r: Fields & Code = { group: 'ffffffffffffffffffffffffffffffff', deviceId: 'intruder', sig: theirs.sig, name: 'X', role: 'founder', by: 'intruder', version: T0, joinedAt: T0, issuedAt: T0, validUntil: T0 + 90 * DAY, code: theirs.sig, codeNonce: 'AA', codeSealed: 'AA', n: 0, handover: '' };
  const planted = await signedFounder(r, theirs.privateKey);
  await put(provider, 'members/founder.json', planted);
  assert.deepEqual(await a.sync.members(), { founded: false, role: undefined, members: [] });
  const c = await join('C');
  assert.equal((await a.sync.devices()).length, 3, 'a pairs a device as in an account with no membership');
  assert.deepEqual((await a.sync.revokeDevices([b.id])).revoked, [b.id]);
  assert.equal((await c.sync.members()).founded, false, 'nor does a device that reads the folder later take it');
  // No device entry carries the plant's signing key under the account key, so it is nobody's founding.
  await a.sync.foundMembership();
  assert.equal((await a.sync.members()).role, 'founder');
  a.id = (await a.sync.devices()).find((e) => e.thisDevice)!.deviceId;
  assert.equal((await c.sync.members()).members[0]?.deviceId, a.id, 'a device reading it first takes the real founder');
});

test('a founder put in the folder with a binding that does not check under the account key does not stand in the way of founding', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, { t: T0 });
  await a.sync.setUpAccountKey('Mac');
  const theirs = await newSigningKey();
  const r: Fields & Code = { group: 'ffffffffffffffffffffffffffffffff', deviceId: 'intruder', sig: theirs.sig, name: 'X', role: 'founder', by: 'intruder', version: T0, joinedAt: T0, issuedAt: T0, validUntil: T0 + 90 * DAY, code: theirs.sig, codeNonce: 'AA', codeSealed: 'AA', n: 0, handover: '' };
  const keyId = json(provider, 'keys/account.json').keyId as string;
  await put(provider, 'members/founder.json', JSON.stringify({ ...JSON.parse(await signedFounder(r, theirs.privateKey)), boundKey: keyId, bound: b64url(new Uint8Array(32)) }));
  assert.equal((await a.sync.members()).founded, false);
  await a.sync.foundMembership();
  assert.equal((await a.sync.members()).role, 'founder');
});

test('a real founding without the binding, as an earlier version writes it, still keeps a device from founding over it', async () => {
  const { provider, a, c, e } = await account();
  await put(provider, 'members/founder.json', unbound(text(provider, 'members/founder.json')));
  assert.equal((await c.sync.members()).founded, false, 'c has not read the membership, and cannot take an unbound founder');
  // The founder's own roster entry carries the record's signing key under the account key.
  await assert.rejects(c.sync.foundMembership(), refused('already-set-up'));
  assert.equal(json(provider, 'members/founder.json').deviceId, a.id);
  // With that entry written again without its signing key, as a key change an earlier version began leaves it, the
  // key e pinned for the founder still vouches for it.
  const keyId = json(provider, 'keys/account.json').keyId as string;
  const entry = json(provider, `devices/${a.id}.json`);
  await put(provider, `devices/${a.id}.json`, await rosterEntryOf((await a.keyStore.get(keyId))!, { id: a.id, name: entry.name, pairedAt: entry.pairedAt, pub: entry.pub }));
  await assert.rejects(e.sync.foundMembership(), refused('already-set-up'));
  assert.equal(json(provider, 'members/founder.json').deviceId, a.id);
  // A record bound under another key id is no different: only a device entry tells it from a plant.
  await put(provider, 'members/founder.json', JSON.stringify({ ...JSON.parse(text(provider, 'members/founder.json')), boundKey: 'k_other', bound: b64url(new Uint8Array(32)) }));
  await assert.rejects(e.sync.foundMembership(), refused('already-set-up'));
  assert.equal((await a.sync.members()).role, 'founder', 'the founder still is one');
});

test('a founder\'s record without the binding is bound again by a device that checks it, and a key change binds it under the new key', async () => {
  for (const sealed of [false, true]) {
    const { provider, a, b, c, d, e } = await account(sealed);
    assert.equal((await b.sync.members()).members[0]?.deviceId, a.id, 'b reads the founder first');
    if (!sealed) {
      // As an older version writes it: the same signed record, with no binding.
      await put(provider, 'members/founder.json', unbound(text(provider, 'members/founder.json')));
      assert.equal((await c.sync.members()).founded, false, 'a device reading it first cannot tell it from one anybody put there');
      await b.sync.renewMembers();
      assert.equal(json(provider, 'members/founder.json').boundKey, json(provider, 'keys/account.json').keyId);
      assert.equal((await c.sync.members()).members[0]?.deviceId, a.id, 'bound again by b, which is no member');
    }
    await a.sync.revokeDevices([d.id]);
    assert.equal((await e.sync.members()).members[0]?.deviceId, a.id, `after the key change${sealed ? ', on a sealed store' : ''}`);
  }
});

test('a second device cannot found over the first, and a file nobody signed does not stand in the way of founding', async () => {
  const { b, a } = await account();
  await assert.rejects(b.sync.foundMembership(), refused('already-set-up'));
  assert.equal((await b.sync.members()).members[0]?.deviceId, a.id);
  assert.equal((await b.sync.members()).role, undefined, 'paired, but not a member until admitted');

  const provider = memorySyncProvider();
  const solo = await device(provider, { t: T0 });
  await solo.sync.setUpAccountKey('Mac');
  await put(provider, 'members/founder.json', '{"format":1,"role":"founder"}');
  assert.equal((await solo.sync.members()).founded, false);
  await solo.sync.foundMembership();
  assert.equal((await solo.sync.members()).role, 'founder');
});

test('each role admits only the roles below it', async () => {
  const { a, b, c, d, e } = await account();
  await assert.rejects(a.sync.admitMember(b.id, 'founder' as 'admin'), refused('not-member'));
  await a.sync.admitMember(b.id, 'admin');
  await assert.rejects(b.sync.admitMember(c.id, 'admin'), refused('not-member'));
  await b.sync.admitMember(c.id, 'sub-admin');
  await assert.rejects(c.sync.admitMember(d.id, 'sub-admin'), refused('not-member'));
  await c.sync.admitMember(d.id, 'basic');
  await assert.rejects(d.sync.admitMember(e.id, 'basic'), refused('not-member'));
  await assert.rejects(e.sync.admitMember(d.id, 'basic'), refused('not-member'));

  for (const on of [a, b, c, d, e]) assert.deepEqual(await rolesOn(on, a, b, c, d, e), ['founder', 'admin', 'sub-admin', 'basic', undefined]);
  const listed = (await e.sync.members()).members;
  assert.deepEqual(listed.map((m) => m.admittedBy), [a.id, a.id, b.id, c.id]);
  assert.equal((await d.sync.members()).role, 'basic');
});

test('a member cannot change itself, its equals or anyone above it', async () => {
  const { a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(c.id, 'admin');
  await b.sync.admitMember(d.id, 'sub-admin');
  await assert.rejects(b.sync.admitMember(b.id, 'basic'), refused('not-member'));
  await assert.rejects(b.sync.admitMember(c.id, 'basic'), refused('not-member'), 'an admin cannot demote another admin');
  await assert.rejects(b.sync.admitMember(a.id, 'basic'), refused('not-member'));
  await assert.rejects(d.sync.admitMember(b.id, 'basic'), refused('not-member'));
  await assert.rejects(a.sync.admitMember(a.id, 'admin'), refused('not-member'));
  await assert.rejects(a.sync.admitMember('NOT AN ID', 'basic'), refused('invalid-name'));
  await assert.rejects(a.sync.admitMember('nobody0000000000', 'basic'), refused('not-paired'));
  assert.equal(await roleOf(a.sync, c), 'admin');
});

test('a record signed by a member without the role for it is not a membership', async () => {
  const { provider, a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'basic');
  await a.sync.admitMember(c.id, 'sub-admin');
  // A basic member signs an admission, signs itself up as an admin, and signs in the founder's name.
  await plant(provider, b, d, 'basic');
  await plant(provider, b, b, 'admin');
  await plant(provider, a, d, 'basic', {}, b);
  assert.deepEqual(await rolesOn(c, b, d), ['basic', undefined]);
  // A sub-admin signs an equal, then a role it may give.
  await plant(provider, c, d, 'sub-admin');
  assert.equal(await roleOf(a.sync, d), undefined);
  await plant(provider, c, d, 'basic');
  assert.equal(await roleOf(a.sync, d), 'basic');
});

test('a member cannot lower an equal or anyone above it by signing a lesser record for them', async () => {
  const { provider, a, b, c, d, e } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(c.id, 'admin');
  await c.sync.admitMember(e.id, 'sub-admin');
  await e.sync.admitMember(d.id, 'basic');
  assert.deepEqual(await rolesOn(d, b, c, e), ['admin', 'admin', 'sub-admin'], 'd has read the membership as it should be');
  // Admin b signs sub-admin and basic records for admin c; sub-admin e signs a basic one for admin b and for the founder.
  await plant(provider, b, c, 'sub-admin', { version: MAX - 1 });
  await plant(provider, e, b, 'basic', { version: MAX - 1 });
  await plant(provider, e, a, 'basic', { version: MAX - 1 });
  for (const on of [a, d, c]) assert.deepEqual(await rolesOn(on, a, b, c, e, d), ['founder', 'admin', 'admin', 'sub-admin', 'basic']);
  // And the real members can still be acted on by those above them, with numbers that can be read.
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(c.id, 'basic');
  assert.deepEqual(await rolesOn(d, b, c), ['admin', 'sub-admin'], 'the limit: lowered by the founder, c falls to the role an admin had signed for it far ahead');
  await a.sync.removeMember(c.id);
  assert.deepEqual(await rolesOn(d, b, c), ['admin', undefined], 'a removal goes above that record too');
  assert.deepEqual(await a.sync.renewMembers(), []);
});

test('a file nobody signed, with the largest number there is, breaks nothing', async () => {
  const { provider, clock, a, b, c } = await account();
  await a.sync.admitMember(b.id, 'admin');
  const junk = { format: 1, group: groupOf(provider), sig: 'AA', name: 'x', role: 'basic', version: MAX, joinedAt: 1, issuedAt: 1, validUntil: 2, signature: 'AA' };
  for (const [target, by] of [[a.id, a.id], [b.id, a.id], [c.id, a.id], [c.id, b.id]] as const) {
    await put(provider, memberFile(target, by), JSON.stringify({ ...junk, deviceId: target, by }));
    await put(provider, memberFile(target, by), JSON.stringify({ ...junk, deviceId: target, by, version: MAX - 1 }));
  }
  // Removal paths under the founder's name: junk at its next numbers, and well-formed but unsigned at the last.
  for (let n = 2; n <= 40; n++) await put(provider, `members/removed-${a.id}-${n}.json`, 'junk');
  await put(provider, `members/removed-${a.id}-999999999999999.json`, JSON.stringify({ format: 1, group: groupOf(provider), deviceId: b.id, below: MAX, under: 'founder', by: a.id, n: 999999999999999, signature: 'AA' }));
  await plant(provider, a, c, 'admin', { version: MAX });
  assert.equal(await roleOf(b.sync, c), undefined, 'no record carries the largest number');
  await put(provider, `members/removed-${a.id}-1.json`, JSON.stringify({ format: 1, group: groupOf(provider), deviceId: b.id, below: MAX, under: 'founder', by: a.id, n: 1, signature: 'AA' }));
  clock.t += 50 * DAY;
  assert.deepEqual(await a.sync.renewMembers(), [a.id]);
  await a.sync.admitMember(c.id, 'sub-admin');
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.removeMember(c.id);
  assert.deepEqual(await rolesOn(b, a, b, c), ['founder', 'admin', undefined]);
  assert.equal(json(provider, `members/removed-${a.id}-41.json`).deviceId, c.id, 'the removal took the first free number');
  await a.sync.removeMember(b.id);
  assert.equal(json(provider, `members/removed-${a.id}-42.json`).deviceId, b.id);
  for (const name of provider.files.keys()) {
    if (!/^members\/(device|founder)/.test(name)) continue;
    const r = json(provider, name);
    if (r.signature !== 'AA') assert.equal(Number.isSafeInteger(r.version) && r.version < 2 * clock.t, true, `${name} carries a number near the clock`);
  }
});

test('the founder writes its record again when the folder lost it', async () => {
  const { provider, a, b, c } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.admitMember(c.id, 'basic');
  await provider.remove('t', 'members/founder.json');
  assert.deepEqual((await c.sync.members()).members, []);
  assert.deepEqual(await b.sync.renewMembers(), [], 'only the founder can');
  assert.deepEqual(await a.sync.renewMembers(), [a.id]);
  assert.deepEqual(await rolesOn(c, a, b, c), ['founder', 'admin', 'basic']);
  await put(provider, 'members/founder.json', 'junk');
  assert.deepEqual(await a.sync.renewMembers(), [a.id]);
  assert.deepEqual(await rolesOn(c, a, b, c), ['founder', 'admin', 'basic']);
});

test('a device keeps the first founder it read, whatever the folder says later', async () => {
  const { provider, a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  assert.equal(await roleOf(c.sync, b), 'admin');
  const real = text(provider, 'members/founder.json');
  // Someone who holds the account key founds again in the same place with a key of their own.
  const theirs = await newSigningKey();
  const was = JSON.parse(real) as Code;
  const forged: Fields & Code = { group: 'ffffffffffffffffffffffffffffffff', deviceId: 'intruder', sig: theirs.sig, name: 'X', role: 'founder', by: 'intruder', version: T0 * 2, joinedAt: T0, issuedAt: T0, validUntil: T0 + 90 * DAY, code: was.code, codeNonce: was.codeNonce, codeSealed: was.codeSealed, n: 0, handover: '' };
  await put(provider, 'members/founder.json', await signedFounder(forged, theirs.privateKey));
  assert.equal((await d.sync.members()).founded, false, 'not bound under the account key: a device that reads only now does not take it');
  await put(provider, 'members/founder.json', await boundText(provider, a, await signedFounder(forged, theirs.privateKey)));
  assert.equal((await d.sync.members()).members[0]?.deviceId, 'intruder', 'the limit: a device that reads only now takes the founder it finds, bound by whoever holds the account key');
  // c goes on with the founder's record it last checked: nothing is taken from the new one, and nobody is put out.
  const stands = async () => assert.deepEqual((await c.sync.members()).members.map((m) => [m.deviceId, m.role, m.expired]), [[a.id, 'founder', false], [b.id, 'admin', false]]);
  await stands();
  // The same group and the real founder's id do not help: the key is what was remembered.
  await put(provider, 'members/founder.json', await signedFounder({ ...forged, group: JSON.parse(real).group, deviceId: a.id, by: a.id }, theirs.privateKey));
  await stands();
  // Nor does a founder that claims the code handed over to it, signed by any key but the code's.
  const group = JSON.parse(real).group as string;
  for (const signer of [theirs.privateKey, await signerOf(provider, a), await signerOf(provider, b)]) {
    const handover = b64url(await signAsDevice(signer, fields('member founder', 1, group, 1, 'intruder', theirs.sig)));
    await put(provider, 'members/founder.json', await signedFounder({ ...forged, group, n: 1, handover }, theirs.privateKey));
    await stands();
  }
  // Nor the real founder counting itself on without the code.
  const { format: _format, signature: _signature, ...own } = JSON.parse(real);
  // Each of these is numbered above the real record and has lapsed, so taking it would show.
  const later = { ...own, version: own.version + 5, validUntil: own.issuedAt };
  await put(provider, 'members/founder.json', await signedFounder({ ...later, n: 1 }, await signerOf(provider, a)));
  await stands();
  // Nor the real founder under another code key.
  await put(provider, 'members/founder.json', await signedFounder({ ...later, code: theirs.sig }, await signerOf(provider, a)));
  await stands();
  await provider.remove('t', 'members/founder.json');
  await stands();
  await put(provider, 'members/founder.json', real);
  assert.equal(await roleOf(c.sync, b), 'admin');
});

test('a key change that cannot read the roster once it is done still resolves, and binds the founder later', async () => {
  const provider = memorySyncProvider();
  const clock = { t: T0 };
  // The old key leaves the key store only once the key change is done; from then on every listing fails.
  let broken = false;
  let armed = false;
  const keys = memoryKeyStore();
  const keyStore = { ...keys, delete: async (id: string) => {
    await keys.delete(id);
    if (armed) broken = true;
  } };
  const list = provider.list.bind(provider);
  provider.list = async (...args: Parameters<typeof list>) => {
    if (broken) throw new Error('the folder cannot be listed');
    return list(...args);
  };
  const a = await device(provider, clock, keyStore);
  await a.sync.setUpAccountKey('Mac');
  const join = async (name: string) => {
    clock.t += 1000;
    const d = await device(provider, clock);
    const { code } = await d.sync.requestPairing(name);
    await a.sync.approvePairing(code);
    await d.sync.checkPairing();
    d.id = (await d.sync.devices()).find((e) => e.thisDevice)!.deviceId;
    return d;
  };
  const b = await join('B');
  const c = await join('C');
  a.id = (await a.sync.devices()).find((e) => e.thisDevice)!.deviceId;
  await a.sync.foundMembership();
  armed = true;
  assert.deepEqual((await a.sync.revokeDevices([b.id])).revoked, [b.id]);
  assert.equal(broken, true, 'the listing failed after the key change');
  broken = false;
  armed = false;
  assert.notEqual(json(provider, 'members/founder.json').boundKey, json(provider, 'keys/account.json').keyId, 'left bound under the old key');
  await a.sync.renewMembers();
  assert.equal(json(provider, 'members/founder.json').boundKey, json(provider, 'keys/account.json').keyId);
  assert.equal((await c.sync.members()).members[0]?.deviceId, a.id);
});

test("lowering a member's role holds against its earlier record put back, on every device", async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  const asAdmin = text(provider, memberFile(b, a));
  assert.equal(await roleOf(c.sync, b), 'admin');
  clock.t += 1000;
  await a.sync.admitMember(b.id, 'basic');
  assert.equal(await roleOf(c.sync, b), 'basic');
  const asBasic = text(provider, memberFile(b, a));
  await put(provider, memberFile(b, a), asAdmin);
  assert.equal(await roleOf(c.sync, b), undefined, 'the earlier record does not check, and the later one is no longer in the folder');
  assert.equal(await roleOf(d.sync, b), undefined, 'nor on a device that reads the membership for the first time');
  await put(provider, memberFile(b, a), asBasic);
  // The earlier record beside the later one, at a path of its own, changes nothing either.
  await put(provider, memberFile(b, 'zz'), asAdmin);
  assert.equal(await roleOf(d.sync, b), 'basic');
});

test("lowering a member's role keeps the memberships it signed, in the name of whoever lowered it", async () => {
  const { clock, a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.admitMember(c.id, 'sub-admin');
  await c.sync.admitMember(d.id, 'basic');
  clock.t += 1000;
  await a.sync.admitMember(b.id, 'basic');
  const seen = (await d.sync.members()).members;
  assert.equal(seen.find((m) => m.deviceId === b.id)?.role, 'basic');
  assert.equal(seen.find((m) => m.deviceId === c.id)?.role, 'sub-admin');
  assert.equal(seen.find((m) => m.deviceId === c.id)?.admittedBy, a.id, 'the founder signed it again');
  assert.equal(seen.find((m) => m.deviceId === d.id)?.admittedBy, c.id, 'what c signed is untouched');
});

test('a removed member put back from an old record is refused, with or without the removal still in the folder', async () => {
  const { provider, clock, a, b, c, d, e } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(c.id, 'basic');
  const cBasic = text(provider, memberFile(c, a));
  clock.t += 1000;
  await a.sync.removeMember(c.id);
  await put(provider, memberFile(c, a), cBasic);
  assert.equal(await roleOf(d.sync, c), undefined, 'd reads the membership for the first time, removal and all');
  // Once read, a removal holds on that device even with its file gone.
  for (const name of [...provider.files.keys()]) if (name.startsWith('members/removed-')) await provider.remove('t', name);
  assert.equal(await roleOf(d.sync, c), undefined);
  assert.equal(await roleOf(a.sync, c), undefined);
  assert.equal(await roleOf(e.sync, c), 'basic', 'the limit: a device that reads only now has nothing to refuse it with');
});

test('removing a member cuts its device off and keeps the members it admitted', async () => {
  const { provider, clock, a, b, c, d, e } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.admitMember(c.id, 'sub-admin');
  await c.sync.admitMember(d.id, 'basic', { validDays: 300 });
  await c.sync.admitMember(e.id, 'basic');
  clock.t += 1000;
  const result = await b.sync.removeMember(c.id);
  assert.equal((await a.sync.members()).members.find((x) => x.deviceId === d.id)?.validUntil, clock.t + 90 * DAY, 'signed again for no longer than a new admission');
  assert.deepEqual(result.revoked, [c.id]);
  assert.equal(result.recoveryCode.length > 20, true);
  assert.equal([...provider.files.keys()].some((name) => name.startsWith(`members/device-${c.id}.`)), false);
  assert.equal(await c.sync.keyStatus(), 'rotated', 'the removed device no longer holds the account key');
  for (const on of [a, d, e]) {
    const m = (await on.sync.members()).members;
    assert.equal(m.some((x) => x.deviceId === c.id), false);
    assert.equal(m.find((x) => x.deviceId === d.id)?.role, 'basic', 'the members it admitted keep their place');
    assert.equal(m.find((x) => x.deviceId === d.id)?.admittedBy, b.id);
  }
  assert.equal((await a.sync.devices()).some((x) => x.deviceId === c.id), false);
  await assert.rejects(a.sync.admitMember(c.id, 'basic'), refused('not-paired'), 'it is off the roster until it pairs again');
  await assert.rejects(b.sync.removeMember(c.id), refused('not-member'));
});

test('a removed device that pairs again can be admitted again', async () => {
  const { clock, a, b, c } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(c.id, 'basic');
  clock.t += 1000;
  await a.sync.removeMember(c.id);
  clock.t += 1000;
  const { code } = await c.sync.requestPairing('C');
  await a.sync.approvePairing(code);
  await c.sync.checkPairing();
  await a.sync.admitMember(c.id, 'sub-admin');
  assert.equal((await c.sync.members()).role, 'sub-admin');
  assert.equal(await roleOf(b.sync, c), 'sub-admin');
});

test('removal only goes downward', async () => {
  const { a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(c.id, 'admin');
  await b.sync.admitMember(d.id, 'sub-admin');
  await assert.rejects(b.sync.removeMember(c.id), refused('not-member'), 'an admin cannot remove an admin');
  await assert.rejects(b.sync.removeMember(a.id), refused('not-member'));
  await assert.rejects(d.sync.removeMember(b.id), refused('not-member'));
  await assert.rejects(b.sync.removeMember(b.id), refused('not-member'));
  await assert.rejects(a.sync.removeMember(a.id), refused('not-member'));
  await assert.rejects(a.sync.removeMember('NOT AN ID'), refused('invalid-name'));
  await assert.rejects(a.sync.removeMember('nobody0000000000'), refused('not-member'));
  assert.equal(await roleOf(a.sync, c), 'admin');
  assert.equal(await c.sync.keyStatus(), 'paired');
});

test('a removal reaches only under its signer, whatever it claims and whoever signs it again', async () => {
  const { provider, clock, a, b, c, d, e } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(c.id, 'admin');
  await b.sync.admitMember(d.id, 'sub-admin');
  await d.sync.admitMember(e.id, 'basic');
  // Upward, sideways, on itself, claiming a reach above its signer, and under a forged name.
  await plantRemoval(provider, d, 1, b.id, 'sub-admin');
  await plantRemoval(provider, d, 2, b.id, 'founder');
  await plantRemoval(provider, d, 3, a.id, 'founder');
  await plantRemoval(provider, d, 4, d.id, 'sub-admin');
  await plantRemoval(provider, b, 1, c.id, 'admin');
  await plantRemoval(provider, b, 2, c.id, 'founder');
  await plantRemoval(provider, b, 3, a.id, 'admin');
  await plantRemoval(provider, a, 9, b.id, 'founder', MAX, d);
  for (const on of [e, a]) assert.deepEqual(await rolesOn(on, a, b, c, d, e), ['founder', 'admin', 'admin', 'sub-admin', 'basic']);
  // The limit: under its own role a member's removals count, on itself too, so d can no longer be made a basic member.
  clock.t += 1000;
  await assert.rejects(a.sync.admitMember(d.id, 'basic'), refused('not-member'));
  // The founder removes b: it signs b's removals again, with the reach they had and no more.
  await a.sync.removeMember(b.id);
  for (const on of [e, a, c]) assert.deepEqual(await rolesOn(on, a, b, c, d, e), ['founder', undefined, 'admin', 'sub-admin', 'basic']);
  const resigned = [...provider.files.keys()].filter((name) => name.startsWith(`members/removed-${a.id}-`)).map((name) => json(provider, name));
  assert.deepEqual(resigned.filter((r) => r.deviceId === c.id).map((r) => r.under), ['admin'], 'the one removal of b that counted, signed again as it was');
  // Downward counts, and the same statement moved to another number or signer is not one.
  const fresh = await account();
  await fresh.a.sync.admitMember(fresh.b.id, 'sub-admin');
  await fresh.a.sync.admitMember(fresh.c.id, 'basic');
  await plantRemoval(fresh.provider, fresh.b, 4, fresh.c.id, 'sub-admin');
  const moved = text(fresh.provider, `members/removed-${fresh.b.id}-4.json`);
  await fresh.provider.remove('t', `members/removed-${fresh.b.id}-4.json`);
  await put(fresh.provider, `members/removed-${fresh.b.id}-5.json`, moved);
  await put(fresh.provider, `members/removed-${fresh.a.id}-4.json`, moved);
  await put(fresh.provider, `members/removed-${fresh.b.id}-04.json`, moved);
  // Signed by a member with the reach for it, but for another membership.
  const other = { group: '00000000000000000000000000000000', deviceId: fresh.c.id, below: MAX, under: 'sub-admin', by: fresh.b.id, n: 6 };
  const otherSig = b64url(await signAsDevice(await signerOf(fresh.provider, fresh.b), fields('member removed', 1, other.group, other.deviceId, other.below, other.under, other.by, other.n)));
  await put(fresh.provider, `members/removed-${fresh.b.id}-6.json`, JSON.stringify({ format: 1, ...other, signature: otherSig }));
  assert.equal(await roleOf(fresh.d.sync, fresh.c), 'basic');
  await put(fresh.provider, `members/removed-${fresh.b.id}-4.json`, moved);
  assert.equal(await roleOf(fresh.d.sync, fresh.c), undefined);
});

test('removing a member does not carry over what it signed for devices or keys the remover cannot vouch for', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.admitMember(c.id, 'sub-admin');
  await c.sync.admitMember(d.id, 'basic');
  // Before it goes, c signs a place for a made-up device under its own key, and puts its own key under b's id.
  const own = sigOf(provider, c);
  await plant(provider, c, { id: 'zzpuppet', sig: own }, 'basic', { validUntil: T0 + 366 * DAY });
  await plant(provider, c, { id: b.id, sig: own }, 'basic', { validUntil: T0 + 366 * DAY });
  assert.equal((await a.sync.members()).members.some((m) => m.deviceId === 'zzpuppet'), true, 'while c is a sub-admin these are its to sign');
  clock.t += 1000;
  await a.sync.removeMember(c.id);
  const left = (await d.sync.members()).members.map((m) => m.deviceId).sort();
  assert.deepEqual(left, [a.id, d.id].sort(), 'only the device the founder knows from the roster keeps its place');
});

test("a removed member's own removals still hold", async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.admitMember(c.id, 'basic');
  const cBasic = text(provider, memberFile(c, b));
  clock.t += 1000;
  await b.sync.removeMember(c.id);
  clock.t += 1000;
  await a.sync.removeMember(b.id);
  // b is gone, and so is the authority its removal of c stood on; the founder signed that removal again.
  await put(provider, memberFile(c, b), cBasic);
  await put(provider, memberFile(c, a), cBasic);
  assert.equal(await roleOf(d.sync, c), undefined);
  assert.equal(await roleOf(a.sync, c), undefined);
});

test('a removal goes above every record that checks for the member, not only the one that made it a member', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'sub-admin');
  await a.sync.admitMember(c.id, 'admin');
  // A sub-admin's basic record for the admin, numbered far ahead: nothing while c is an admin.
  await plant(provider, b, c, 'basic', { version: 5 * T0 });
  const ahead = text(provider, memberFile(c, b));
  assert.equal(await roleOf(d.sync, c), 'admin');
  clock.t += 1000;
  await a.sync.removeMember(c.id);
  await put(provider, memberFile(c, b), ahead);
  assert.equal(await roleOf(d.sync, c), undefined);
  assert.equal(await roleOf(b.sync, c), undefined);
});

test('of two records in the same role, the later number is the member\'s record', async () => {
  const { provider, a, b, c, d, e } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(c.id, 'admin');
  await plant(provider, b, d, 'basic', { version: T0 + 5, name: 'later' });
  await plant(provider, c, d, 'basic', { version: T0 + 4, name: 'earlier' });
  const seen = (await e.sync.members()).members.find((m) => m.deviceId === d.id);
  assert.equal(seen?.name, 'later');
  assert.equal(seen?.admittedBy, b.id);
});

test('a lowering that cannot sign its removal leaves the member put out, not back in its earlier role', async () => {
  const { provider, clock, a, b, c } = await account();
  await a.sync.admitMember(b.id, 'admin');
  const asAdmin = text(provider, memberFile(b, a));
  clock.t += 1000;
  const write = provider.write.bind(provider);
  provider.write = async (...args: Parameters<typeof write>) => {
    if (args[1].startsWith('members/device-')) throw new Error('storage went away');
    return write(...args);
  };
  await assert.rejects(a.sync.admitMember(b.id, 'basic'));
  provider.write = write;
  await put(provider, memberFile(b, a), asAdmin);
  assert.equal(await roleOf(c.sync, b), undefined);
  await a.sync.admitMember(b.id, 'basic');
  assert.equal(await roleOf(c.sync, b), 'basic');
});

test('a removal refused for the PIN signs nothing', async () => {
  const { clock, a, b, c } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(c.id, 'basic');
  await a.sync.setVaultPin({ pin: '1234', argon2id: async () => new Uint8Array(32).fill(7), params: { memoryKiB: 19456, iterations: 2, parallelism: 1 } });
  await assert.rejects(a.sync.removeMember(c.id), refused('locked'), 'the PIN was not passed');
  assert.equal(await roleOf(b.sync, c), 'basic', 'and nothing was signed');
  clock.t += 1000;
  const done = await a.sync.removeMember(c.id, { pin: null });
  assert.deepEqual(done.revoked, [c.id]);
  assert.equal(await roleOf(b.sync, c), undefined);
});

test('a membership lapses after its time, and a lapsed member can do nothing as one', async () => {
  const { clock, a, b, c } = await account();
  await a.sync.admitMember(b.id, 'admin', { validDays: 30 });
  await b.sync.admitMember(c.id, 'basic');
  clock.t += 31 * DAY;
  const m = (await a.sync.members()).members.find((x) => x.deviceId === b.id);
  assert.equal(m?.expired, true);
  assert.equal((await b.sync.members()).role, undefined);
  await assert.rejects(b.sync.admitMember(c.id, 'basic'), refused('not-member'));
  await assert.rejects(b.sync.removeMember(c.id), refused('not-member'));
  assert.equal(await roleOf(a.sync, c), 'basic', 'what it signed before it lapsed stands');
  await a.sync.admitMember(b.id, 'admin');
  assert.equal((await b.sync.members()).role, 'admin');
  await assert.rejects(a.sync.admitMember(c.id, 'basic', { validDays: 0 }), TypeError);
  await assert.rejects(a.sync.admitMember(c.id, 'basic', { validDays: 367 }), TypeError);
});

test('a lapsed signer cannot date a record after its own lapse, and no record stands for more than 366 days', async () => {
  const { provider, clock, a, b, c } = await account();
  await a.sync.admitMember(b.id, 'admin', { validDays: 30 });
  const lapse = clock.t + 30 * DAY;
  clock.t += 40 * DAY;
  await plant(provider, b, c, 'basic', { version: clock.t, issuedAt: lapse + 1, validUntil: lapse + 60 * DAY });
  assert.equal(await roleOf(a.sync, c), undefined);
  await plant(provider, b, c, 'basic', { version: clock.t + 1, issuedAt: lapse - 1, validUntil: lapse - 1 + 367 * DAY });
  assert.equal(await roleOf(a.sync, c), undefined);
  await plant(provider, b, c, 'basic', { version: clock.t + 2, issuedAt: lapse - 1, validUntil: lapse - 1 + 366 * DAY });
  assert.equal(await roleOf(a.sync, c), 'basic', 'the limit this design accepts: a lapsed signer can still date a record inside its own time');
});

test('a member that keeps running the app is renewed, and one that stops lapses', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.admitMember(c.id, 'basic');
  await b.sync.admitMember(d.id, 'basic');
  const until = async (x: Device) => (await a.sync.members()).members.find((m) => m.deviceId === x.id)?.validUntil;
  const first = await until(c);
  assert.deepEqual(await c.sync.renewMembers(), [], 'nothing to ask for in the first half');
  assert.deepEqual(await b.sync.renewMembers(), []);
  assert.equal(provider.files.has(`members/ask-${c.id}.json`), false);

  clock.t += 50 * DAY;
  await c.sync.renewMembers();
  assert.equal(provider.files.has(`members/ask-${c.id}.json`), true);
  // An ask the member did not sign renews nothing: d never asked, and c signs one in its name.
  const cAsk = json(provider, `members/ask-${c.id}.json`);
  const dVersion = json(provider, memberFile(d, b)).version;
  const forged = b64url(await signAsDevice(await signerOf(provider, c), fields('member ask', 1, cAsk.group, d.id, dVersion)));
  await put(provider, `members/ask-${d.id}.json`, JSON.stringify({ ...cAsk, deviceId: d.id, version: dVersion, signature: forged }));
  assert.deepEqual(await a.sync.renewMembers(), [a.id, c.id], 'the founder renews itself and whoever asked below it; b has not asked');
  await b.sync.renewMembers();
  assert.deepEqual(await a.sync.renewMembers(), [b.id]);
  assert.equal(await until(c), clock.t + 90 * DAY);
  assert.notEqual(await until(c), first);
  assert.equal(await until(d), first, 'd never asked');
  assert.deepEqual(await a.sync.renewMembers(), [], 'an ask is good for one renewal');

  // An old ask copied back renews nothing.
  const ask = text(provider, `members/ask-${c.id}.json`);
  clock.t += 50 * DAY;
  assert.equal((await a.sync.members()).members.find((m) => m.deviceId === d.id)?.expired, true);
  await put(provider, `members/ask-${c.id}.json`, ask);
  assert.deepEqual(await a.sync.renewMembers(), [a.id]);
  assert.equal(await roleOf(a.sync, d), undefined, 'the device that stopped has lapsed');
});

test('the founder renews itself even after it has lapsed', async () => {
  const { clock, a, b } = await account();
  await a.sync.admitMember(b.id, 'admin');
  clock.t += 200 * DAY;
  assert.equal((await a.sync.members()).role, undefined);
  assert.deepEqual(await a.sync.renewMembers(), [a.id]);
  assert.equal((await a.sync.members()).role, 'founder');
  await a.sync.admitMember(b.id, 'admin');
  assert.equal((await b.sync.members()).role, 'admin');
});

test("a record at another member's path, for another membership or with a changed field is not a membership", async () => {
  const { provider, a, b, c } = await account();
  await a.sync.admitMember(b.id, 'admin');
  const record = text(provider, memberFile(b, a));
  await put(provider, memberFile(c, a), record);
  await put(provider, memberFile(b, c), record);
  assert.deepEqual(await rolesOn(a, b, c), ['admin', undefined], "b's record at c's path, and at a path naming another signer");
  // The founder's own key signs a record that names another membership.
  await plant(provider, a, c, 'admin', { group: '00000000000000000000000000000000' });
  assert.equal(await roleOf(b.sync, c), undefined);
  await put(provider, memberFile(b, a), JSON.stringify({ ...JSON.parse(record), role: 'sub-admin' }));
  assert.equal(await roleOf(c.sync, b), undefined, 'a changed field breaks the signature');
  for (const broken of ['null', '[]', '{', JSON.stringify({ ...JSON.parse(record), version: -1 }), JSON.stringify({ ...JSON.parse(record), version: MAX }), JSON.stringify({ ...JSON.parse(record), signature: 'AA' })]) {
    await put(provider, memberFile(b, a), broken);
    assert.deepEqual((await c.sync.members()).members.map((m) => m.deviceId), [a.id]);
  }
});

test('membership survives a key rotation', async () => {
  const { a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.admitMember(c.id, 'basic');
  await a.sync.revokeDevices([d.id]);
  assert.equal(await roleOf(b.sync, c), 'basic');
  assert.equal((await c.sync.members()).role, 'basic');
  assert.equal((await a.sync.members()).role, 'founder');
});

test('on a sealed store the records are sealed like every other file, and survive a rotation there too', async () => {
  const { provider, a, b, c, d } = await account(true);
  await a.sync.admitMember(b.id, 'sub-admin');
  await b.sync.admitMember(c.id, 'basic');
  assert.equal(await roleOf(c.sync, b), 'sub-admin');
  assert.equal([...provider.files.keys()].some((name) => name.includes('members')), false, 'no file name says members');
  assert.equal([...provider.files.values()].some((f) => Buffer.from(f.bytes).includes('sub-admin') || Buffer.from(f.bytes).includes('"role"')), false);
  await a.sync.revokeDevices([d.id]);
  assert.equal(await roleOf(b.sync, c), 'basic');
  assert.equal((await c.sync.members()).role, 'basic');
});

test('the founder code makes another paired device the founder, and everything the lost founder signed stands', async () => {
  const { provider, clock, code, a, b, c, d, e } = await account();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{1,4}){6}$/);
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.admitMember(c.id, 'sub-admin');
  const cSubAdmin = text(provider, memberFile(c, b));
  clock.t += 1000;
  await a.sync.admitMember(c.id, 'basic');
  clock.t += 1000;

  await assert.rejects(e.sync.becomeFounder('0000-0000-0000-0000-0000-0000-00'), refused('wrong-code'));
  await assert.rejects(e.sync.becomeFounder('not a code'), refused('wrong-code'));
  await assert.rejects(a.sync.becomeFounder(code), refused('already-set-up'));
  assert.deepEqual(await rolesOn(b, a, b, c, e), ['founder', 'admin', 'basic', undefined], 'a refused code changes nothing');

  await e.sync.becomeFounder(code.toLowerCase().replaceAll('-', ' '));
  // b's earlier record for c comes back: the removal the lost founder signed against it holds, in the new founder's name.
  await put(provider, memberFile(c, b), cSubAdmin);
  for (const on of [e, b, c, a, d]) assert.deepEqual(await rolesOn(on, a, b, c, e), [undefined, 'admin', 'basic', 'founder'], 'd reads the membership only now');
  const seen = (await c.sync.members()).members;
  assert.equal(seen.find((m) => m.deviceId === b.id)?.admittedBy, e.id);
  assert.equal((await a.sync.members()).role, undefined, 'the earlier founder follows, and is no member');
  await assert.rejects(a.sync.admitMember(d.id, 'basic'), refused('not-member'));
  await assert.rejects(a.sync.foundMembership(), refused('already-set-up'));
  assert.deepEqual(await a.sync.renewMembers(), []);
  await e.sync.admitMember(d.id, 'admin');
  await e.sync.admitMember(a.id, 'basic');
  assert.deepEqual(await rolesOn(c, a, d), ['basic', 'admin']);
});

test('no device goes back to an earlier founder, and the code works again', async () => {
  const { provider, clock, code, a, b, c, d, e } = await account();
  await a.sync.admitMember(b.id, 'admin');
  const first = text(provider, 'members/founder.json');
  assert.equal(await roleOf(c.sync, b), 'admin');
  clock.t += 1000;
  await e.sync.becomeFounder(code);
  assert.equal(await roleOf(c.sync, e), 'founder');
  const second = text(provider, 'members/founder.json');
  await put(provider, 'members/founder.json', first);
  assert.deepEqual(await rolesOn(c, a, b, e), [undefined, 'admin', 'founder'], 'the earlier founder is not taken back, and nobody is put out');
  assert.deepEqual(await rolesOn(d, a, b, e), ['founder', 'admin', undefined], 'the limit: a device that reads only now takes the record it finds');
  assert.deepEqual(await e.sync.renewMembers(), [e.id], 'the founder writes its record again');
  assert.deepEqual(await rolesOn(c, a, b, e), [undefined, 'admin', 'founder']);
  assert.deepEqual(await rolesOn(d, a, b, e), [undefined, 'admin', 'founder'], 'and d follows the code forward');

  clock.t += 1000;
  await b.sync.becomeFounder(code);
  assert.deepEqual(await rolesOn(a, a, b, e), [undefined, 'founder', undefined], 'a reads two changes at once');
  await put(provider, 'members/founder.json', second);
  assert.deepEqual(await rolesOn(a, a, b, e), [undefined, 'founder', undefined]);
  assert.deepEqual(await b.sync.renewMembers(), [b.id]);
  assert.equal((await c.sync.members()).members.find((m) => m.deviceId === b.id)?.role, 'founder');
});

test('a founder code is for a founded membership, and its sealed key does not open under another', async () => {
  const provider = memorySyncProvider();
  const solo = await device(provider, { t: T0 });
  await solo.sync.setUpAccountKey('Mac');
  await assert.rejects(solo.sync.becomeFounder('0000-0000-0000-0000-0000-0000-00'), refused('not-member'));
  const one = await account();
  const two = await account();
  await assert.rejects(two.b.sync.becomeFounder(one.code), refused('wrong-code'));
  // The other membership's code and sealed key, signed into this one's founder record by its own founder.
  const theirs = json(one.provider, 'members/founder.json');
  const mine = json(two.provider, 'members/founder.json');
  const { format: _format, signature: _signature, ...fieldsOf } = mine;
  await put(two.provider, 'members/founder.json', await boundText(two.provider, two.a, await signedFounder({ ...fieldsOf, code: theirs.code, codeNonce: theirs.codeNonce, codeSealed: theirs.codeSealed }, await signerOf(two.provider, two.a))));
  await assert.rejects(two.c.sync.becomeFounder(one.code), refused('wrong-code'), 'sealed for another membership');
});

test('of two devices using the founder code at once, one becomes the founder and the other is refused', async () => {
  const { code, a, b, c, d, e } = await account();
  await a.sync.admitMember(c.id, 'admin');
  const done = await Promise.allSettled([b.sync.becomeFounder(code), e.sync.becomeFounder(code)]);
  const won = done[0].status === 'fulfilled' ? b : e;
  const lost = won === b ? e : b;
  assert.deepEqual(done.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(refused('conflict')((done.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason), true);
  for (const on of [a, b, c, d, e]) assert.deepEqual(await rolesOn(on, won, lost, c), ['founder', undefined, 'admin']);
  assert.deepEqual(await lost.sync.renewMembers(), [], 'the one refused does not write itself in afterwards');
  assert.equal(await roleOf(d.sync, won), 'founder');
});

test('a device that has read the membership takes the founder\'s place with the code even after the folder lost the founder\'s record', async () => {
  const { provider, code, a, b, c, d, e } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.admitMember(c.id, 'basic');
  assert.equal(await roleOf(e.sync, b), 'admin');
  await provider.remove('t', 'members/founder.json');
  await assert.rejects(d.sync.becomeFounder(code), refused('not-member'), 'the limit: a device that never read the membership has nothing to open the code with');
  await e.sync.becomeFounder(code);
  for (const on of [d, c]) assert.deepEqual(await rolesOn(on, a, b, c, e), [undefined, 'admin', 'basic', 'founder']);
});

test('a founder\'s renewal holds on every device that read it, the founder\'s own included, against its earlier record put back', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  const earlier = text(provider, 'members/founder.json');
  clock.t += 60 * DAY;
  assert.deepEqual(await a.sync.renewMembers(), [a.id]);
  assert.equal(await roleOf(c.sync, a), 'founder');
  clock.t += 40 * DAY;
  await put(provider, 'members/founder.json', earlier);
  // The earlier record still checks, and has lapsed. a and c hold the later one; d reads only now.
  assert.equal((await a.sync.members()).role, 'founder');
  await a.sync.admitMember(b.id, 'admin');
  assert.equal(await roleOf(c.sync, a), 'founder');
  assert.equal(await roleOf(c.sync, b), 'admin');
  assert.equal(await roleOf(d.sync, a), undefined, 'the limit: a device that reads only now has the lapsed record alone');
  assert.deepEqual(await a.sync.renewMembers(), [a.id], 'the founder puts its record back');
  assert.equal(await roleOf(d.sync, b), 'admin');
});

/** A sixth device, paired by `approver` after the account was made. */
async function joins(provider: Memory, clock: { t: number }, approver: Device, options?: Parameters<Sync['approvePairing']>[1], between?: () => Promise<void>) {
  clock.t += 1000;
  const f = await device(provider, clock);
  const { code } = await f.sync.requestPairing('F');
  await approver.sync.approvePairing(code, options);
  await between?.();
  await f.sync.checkPairing();
  f.id = (await f.sync.devices()).find((e) => e.thisDevice)!.deviceId;
  return f;
}
const grantIn = (p: Memory) => [...p.files.keys()].find((name) => name.endsWith('.grant'))!;
/** A founder's record of an intruder's own, well formed, where the real one was. */
const plantFounder = async (p: Memory) => {
  const theirs = await newSigningKey();
  const r = { group: 'ffffffffffffffffffffffffffffffff', deviceId: 'intruder', sig: theirs.sig, name: 'X', role: 'founder', by: 'intruder', version: T0, joinedAt: T0, issuedAt: T0, validUntil: T0 + 90 * DAY, code: theirs.sig, codeNonce: 'AA', codeSealed: 'AA', n: 0, handover: '' };
  await put(p, 'members/founder.json', await signedFounder(r, theirs.privateKey));
};

test('a device paired into a membership is told its founder by the device that let it in, not by the folder', async () => {
  const { provider, clock, a, b } = await account();
  await a.sync.admitMember(b.id, 'admin');
  assert.equal((await b.sync.members()).role, 'admin');
  const real = text(provider, 'members/founder.json');
  await plantFounder(provider);
  let grant: { format?: number; members?: string } = {};
  const f = await joins(provider, clock, b, undefined, async () => void (grant = json(provider, grantIn(provider))));
  assert.equal(grant.format, 3);
  assert.equal(typeof grant.members, 'string');
  assert.deepEqual((await f.sync.members()).members.map((m) => [m.deviceId, m.role]), [[a.id, 'founder'], [b.id, 'admin']]);
  await put(provider, 'members/founder.json', real);
  assert.equal(await roleOf(f.sync, b), 'admin');
});

test('the founder passed on at pairing cannot be taken off the grant or changed', async () => {
  const { provider, clock, a } = await account();
  for (const change of [(g: Record<string, unknown>) => ({ ...g, format: 2, members: undefined }), (g: Record<string, unknown>) => ({ ...g, members: undefined }), (g: Record<string, unknown>) => ({ ...g, members: JSON.stringify({ ...JSON.parse(g.members as string), by: 'intruder' }) })]) {
    clock.t += 1000;
    const f = await device(provider, clock);
    const { code } = await f.sync.requestPairing('F');
    await a.sync.approvePairing(code);
    const name = grantIn(provider);
    const real = text(provider, name);
    await put(provider, name, JSON.stringify(change(JSON.parse(real))));
    await assert.rejects(f.sync.checkPairing(), refused('wrong-code'));
    await put(provider, name, real);
    assert.equal(await f.sync.checkPairing(), 'paired');
  }
});

test('an account without a membership pairs as it always did', async () => {
  const provider = memorySyncProvider();
  const clock = { t: T0 };
  const a = await device(provider, clock);
  await a.sync.setUpAccountKey('Mac');
  let grant: { format?: number; members?: string } = {};
  await joins(provider, clock, a, undefined, async () => void (grant = json(provider, grantIn(provider))));
  assert.equal(grant.format, 2);
  assert.equal('members' in grant, false);
  const { code } = await (await device(provider, clock)).sync.requestPairing('G');
  await assert.rejects(a.sync.approvePairing(code, { admit: 'basic' }), refused('not-member'));
});

test('removals the approving device has read hold on the device it lets in, as far as that device could sign them', async () => {
  const { provider, clock, a, b, c, d, e } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(e.id, 'sub-admin');
  await b.sync.admitMember(c.id, 'basic');
  await b.sync.admitMember(d.id, 'basic');
  const cBasic = text(provider, memberFile(c, b));
  clock.t += 1000;
  await a.sync.removeMember(c.id);
  for (const name of [...provider.files.keys()]) if (name.startsWith('members/removed-')) await provider.remove('t', name);
  await put(provider, memberFile(c, b), cBasic);
  const f = await joins(provider, clock, a);
  assert.deepEqual(await rolesOn(f, b, c, d), ['admin', undefined, 'basic'], 'the founder had read the removal, and its file is gone');

  // A sub-admin that claims removals of everyone: the device it lets in takes its word for basic members only.
  assert.equal((await e.sync.members()).role, 'sub-admin');
  const entry = [...e.kv.map.entries()].find(([, v]) => v.includes('"anchor"'))!;
  const memory = JSON.parse(entry[1]);
  memory.floors = { [b.id]: [MAX, MAX, MAX], [d.id]: [MAX, MAX, MAX], [a.id]: [MAX, MAX, MAX] };
  e.kv.map.set(entry[0], JSON.stringify(memory));
  const g = await joins(provider, clock, e);
  assert.deepEqual(await rolesOn(g, a, b, e, d), ['founder', 'admin', 'sub-admin', undefined]);
  clock.t += 1000;
  await a.sync.admitMember(b.id, 'sub-admin');
  assert.equal(await roleOf(g.sync, b), 'sub-admin', 'nothing it claimed above its own role was kept for later');

  // The same claims passed on in the founder's name: the founder did not sign them, so none is taken.
  const h = await joins(provider, clock, e);
  const held = [...h.kv.map.entries()].find(([, v]) => v.includes('"vouch"'))!;
  const m = JSON.parse(held[1]);
  assert.equal(m.vouch.by, e.id);
  m.vouch.by = a.id;
  h.kv.map.set(held[0], JSON.stringify(m));
  assert.deepEqual(await rolesOn(h, a, b, e, d), ['founder', 'sub-admin', 'sub-admin', 'basic']);
});

test('only a sub-admin or above lets a device into a membership, and names only a role below its own', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'sub-admin');
  await a.sync.admitMember(c.id, 'basic');
  const f = await device(provider, clock);
  const { code } = await f.sync.requestPairing('F');
  await assert.rejects(c.sync.approvePairing(code), refused('not-member'), 'a basic member');
  await assert.rejects(d.sync.approvePairing(code), refused('not-member'), 'a paired device that is no member');
  await assert.rejects(c.sync.startInvite('ABCDEFGHJK'), refused('not-member'));
  await assert.rejects(b.sync.approvePairing(code, { admit: 'sub-admin' }), refused('not-member'));
  await assert.rejects(b.sync.approvePairing(code, { admit: 'admin' }), refused('not-member'));
  await assert.rejects(a.sync.approvePairing(code, { admit: 'founder' as 'admin' }), TypeError);
  await assert.rejects(a.sync.approvePairing(code, { admit: 'basic', validDays: 0 }), TypeError);
  assert.equal([...provider.files.keys()].some((name) => name.endsWith('.grant')), false, 'nothing was granted');
  await b.sync.approvePairing(code, { admit: 'basic' });
  assert.equal(await f.sync.checkPairing(), 'paired');
});

test('a device let in with a role is admitted when the device that let it in next renews', async () => {
  const { provider, clock, a, b, c } = await account();
  await a.sync.admitMember(b.id, 'admin');
  const f = await joins(provider, clock, b, { admit: 'sub-admin', validDays: 30 });
  assert.equal((await f.sync.members()).role, undefined, 'paired, and not yet a member');
  assert.deepEqual(await a.sync.renewMembers(), [], 'another device has nothing to sign');
  assert.deepEqual(await b.sync.renewMembers(), [f.id]);
  const seen = (await c.sync.members()).members.find((m) => m.deviceId === f.id);
  assert.deepEqual([seen?.role, seen?.admittedBy, seen?.validUntil], ['sub-admin', b.id, clock.t + 30 * DAY]);
  assert.equal((await f.sync.members()).role, 'sub-admin');
  assert.deepEqual(await b.sync.renewMembers(), [], 'once');

  // Through an invite, and one whose device never finishes pairing in time.
  clock.t += 1000;
  const g = await device(provider, clock);
  const invite = await a.sync.startInvite('ABCDEFGHJK', { admit: 'basic' });
  await g.sync.requestPairing('G', { invite: invite.code });
  assert.notEqual(await a.sync.checkInvite(), 'waiting');
  await g.sync.checkPairing();
  g.id = (await g.sync.devices()).find((x) => x.thisDevice)!.deviceId;
  assert.deepEqual(await a.sync.renewMembers(), [g.id]);
  assert.equal(await roleOf(c.sync, g), 'basic');
  // One the approving device does not get round to for more than a week.
  const h = await joins(provider, clock, a, { admit: 'admin' });
  clock.t += 8 * DAY;
  assert.deepEqual((await a.sync.renewMembers()).filter((id) => id !== a.id), [], 'the role is not kept waiting past a week');
  assert.equal(await roleOf(c.sync, h), undefined);
  assert.equal([...provider.files.keys()].some((name) => name.endsWith('.joined')), false, 'and what the new devices left is cleared away');
});

test('a role set aside at pairing goes to the device that was paired, not to one that puts its key on the roster', async () => {
  const { provider, clock, a, b, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  // d is paired and no member. It watches the pairing folder for the new device's key.
  clock.t += 1000;
  const f = await device(provider, clock);
  const { code } = await f.sync.requestPairing('F');
  const request = json(provider, [...provider.files.keys()].find((name) => name.endsWith('.req'))!);
  await b.sync.approvePairing(code, { admit: 'sub-admin' });
  const key = await d.sync.accountKey();
  const own = json(provider, `devices/${d.id}.json`);
  const thief = async () => put(provider, `devices/${d.id}.json`, await rosterEntryOf(key, { id: d.id, name: 'D', pairedAt: own.pairedAt, pub: request.devicePub, sig: own.sig }));
  await thief();
  await b.sync.devices();
  assert.deepEqual(await b.sync.renewMembers(), [], 'the new device has not said who it is');
  await f.sync.checkPairing();
  f.id = (await f.sync.devices()).find((e) => e.thisDevice)!.deviceId;
  assert.deepEqual(await b.sync.renewMembers(), []);
  assert.deepEqual(await rolesOn(a, d, f), [undefined, undefined], 'the limit: d can keep the new device from being admitted this way, and cannot take its place');
});

test('what a newly paired device says of itself is believed only as that device wrote it', async () => {
  const { provider, clock, a, b, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  const f = await joins(provider, clock, b, { admit: 'sub-admin' });
  const joined = [...provider.files.keys()].find((name) => name.endsWith('.joined'))!;
  const real = text(provider, joined);
  const own = json(provider, `devices/${d.id}.json`);
  for (const changed of [{ deviceId: d.id, sig: own.sig }, { deviceId: d.id }, { sig: own.sig }]) {
    await put(provider, joined, JSON.stringify({ ...JSON.parse(real), ...changed }));
    assert.deepEqual(await b.sync.renewMembers(), []);
  }
  await provider.remove('t', joined);
  assert.deepEqual(await b.sync.renewMembers(), []);
  await put(provider, joined, real);
  assert.deepEqual(await b.sync.renewMembers(), [f.id]);
  assert.deepEqual(await rolesOn(a, d, f), [undefined, 'sub-admin']);
  assert.equal(provider.files.has(joined), false);
});

test('in a membership, cutting a device off or unlisting it follows the roles', async () => {
  const { a, b, c, d, e } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await a.sync.admitMember(c.id, 'sub-admin');
  await a.sync.admitMember(d.id, 'basic');
  for (const call of [(on: Sync, id: string) => on.revokeDevices([id]), (on: Sync, id: string) => on.removeDevice(id)]) {
    await assert.rejects(call(d.sync, e.id), refused('not-member'), 'a basic member');
    await assert.rejects(call(e.sync, d.id), refused('not-member'), 'a paired device that is no member');
    await assert.rejects(call(c.sync, b.id), refused('not-member'), 'a sub-admin and an admin');
    await assert.rejects(call(b.sync, a.id), refused('not-member'), 'an admin and the founder');
    await assert.rejects(call(c.sync, c.id === d.id ? '' : a.id), refused('not-member'));
  }
  assert.deepEqual((await a.sync.devices()).length, 5);
  assert.deepEqual((await c.sync.revokeDevices([e.id])).revoked, [e.id], 'a sub-admin cuts off a device that is no member');
  assert.equal(await e.sync.keyStatus(), 'rotated');
  assert.deepEqual((await b.sync.revokeDevices([d.id])).revoked, [d.id], 'and an admin a basic member');
});

test('someone who saw the pairing code cannot name the device a role goes to', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.admitMember(c.id, 'sub-admin');
  clock.t += 1000;
  const f = await device(provider, clock);
  const { code } = await f.sync.requestPairing('F');
  await b.sync.approvePairing(code, { admit: 'basic' });
  await f.sync.checkPairing();
  f.id = (await f.sync.devices()).find((e) => e.thisDevice)!.deviceId;
  const joined = [...provider.files.keys()].find((name) => name.endsWith('.joined'))!;
  const real = text(provider, joined);
  const slot = joined.slice('pairing/'.length, -'.joined'.length);
  // Every key the code alone gives: the secret, and what the pairing derives from it.
  const secret = fromBase32(code, 24)!.slice(8);
  // And the keys every paired device holds or can make: the account key, and nothing at all.
  const keys = [secret, await hkdf(secret, 'keepwell pair v1 mac'), await hkdf(secret, 'keepwell pair v1 joined'), await d.sync.accountKey(), new Uint8Array(32)];
  // A paired device that is no member names itself; then an existing sub-admin is named, to be lowered.
  for (const target of [d, c]) {
    const sig = sigOf(provider, target);
    for (const raw of keys) {
      const key = await crypto.subtle.importKey('raw', new Uint8Array(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const mac = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, fields('joined', 1, slot, target.id, sig))));
      await put(provider, joined, JSON.stringify({ format: 1, deviceId: target.id, sig, mac }));
      assert.deepEqual(await b.sync.renewMembers(), []);
    }
  }
  assert.deepEqual(await rolesOn(a, c, d, f), ['sub-admin', undefined, undefined]);
  await put(provider, joined, real);
  assert.deepEqual(await b.sync.renewMembers(), [f.id]);
  assert.deepEqual(await rolesOn(a, c, d, f), ['sub-admin', undefined, 'basic']);
});

test('a grant opens only at the length its format says, and only a format 3 grant carries a joined key', async () => {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const [key, vault, secret, joinedKey] = [1, 2, 3, 4].map((n) => new Uint8Array(n === 3 ? 16 : 32).fill(n)) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const requestId = await requestIdOf(pub);
  const plain = await openGrant(await sealGrant(key, vault, requestId, secret, pub), requestId, secret, pair.privateKey);
  assert.deepEqual(plain, { key, vaultKey: vault });
  const withMembers = await openGrant(await sealGrant(key, vault, requestId, secret, pub, undefined, { text: '{}', joinedKey }), requestId, secret, pair.privateKey);
  assert.deepEqual(withMembers, { key, vaultKey: vault, members: { text: '{}', joinedKey } });
  // Built by hand with a MAC that checks, at each length and in each format.
  const [keyId, vaultId] = [await keyIdOf(key), await vaultIdOf(vault)];
  const macKey = await crypto.subtle.importKey('raw', await hkdf(secret, 'keepwell pair v1 mac'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const built = async (format: 2 | 3, length: number) => {
    const bytes = new Uint8Array(length);
    bytes.set([...key, ...vault, ...joinedKey].slice(0, length));
    const sender = await sealTo({ to: pub, info: utf8('keepwell pair v2') });
    const g = { requestId, keyId, vaultId, ephemeral: b64url(sender.enc), sealed: b64url(await sender.seal(bytes, utf8(`keepwell pair v2\n${requestId}\n${keyId}\n${vaultId}`))) };
    const signed = format === 2 ? fields('grant', 2, g.requestId, g.keyId, g.vaultId, g.ephemeral, g.sealed) : fields('grant', 3, g.requestId, g.keyId, g.vaultId, g.ephemeral, g.sealed, '{}');
    const mac = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', macKey, signed)));
    return openGrant(JSON.stringify({ format, ...g, ...(format === 3 ? { members: '{}' } : {}), mac }), requestId, secret, pair.privateKey);
  };
  assert.notEqual(await built(2, 64), null);
  assert.notEqual(await built(3, 96), null);
  for (const [format, length] of [[2, 96], [2, 65], [3, 64], [3, 95], [3, 97], [3, 128]] as const) assert.equal(await built(format, length), null, `format ${format} at ${length} bytes`);
});
