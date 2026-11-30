/** Devices against a store that locks: `createSync` on Tiamat Drive, and the fake server in `lockServer.ts`. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, directSends, fileShares, linkedDevices, memoryKeyStore, memorySyncProvider, tiamat, trustedAccounts } from '../src/index.js';
import { trustEntries } from '../src/trust.js';
import type { SyncKv } from '../src/index.js';
import { b64url, fields } from '../src/bytes.js';
import { newSigningKey, signAsDevice } from '../src/deviceSign.js';
import { readRosterEntry, rosterEntryOf } from '../src/account.js';
import { internalsOf } from '../src/engine.js';
import { SYNC_FORMATS, speaksText } from '../src/formats.js';
import { sealedProvider } from '../src/sealed.js';
import { lockingServer } from './lockServer.js';

const DAY = 86_400_000;
const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
type Server = ReturnType<typeof lockingServer>;
const refusedByStore = (e: unknown) => e instanceof SyncError && e.code === 'not-member' && e.status === 403;
const notMember = (e: unknown) => e instanceof SyncError && e.code === 'not-member';

/** A device signed in to a server; `twin` starts it with another device's storage, so the two share an id and keys. */
async function device(server: Server, clock: { t: number }, twin?: { kv: { map: Map<string, string> }; keyStore: ReturnType<typeof memoryKeyStore> }) {
  const provider = tiamat({ clientId: 'app', folder: 'app', fetch: server.fetch, webSocket: server.webSocket });
  const kv = memoryKv();
  const keyStore = memoryKeyStore();
  for (const [k, v] of twin?.kv.map ?? []) if (/:device(sig|key)?$/.test(k)) kv.map.set(k, v);
  for (const [k, v] of twin?.keyStore.keys ?? []) if (/^(sign|device):/.test(k)) await keyStore.set(k, v);
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return { sync, kv, keyStore, id: '' };
}
type Device = Awaited<ReturnType<typeof device>>;
const idOf = async (d: Device) => (await d.sync.devices()).find((x) => x.thisDevice)?.deviceId ?? '';
const pair = async (server: Server, clock: { t: number }, approver: Device, name: string, options?: Parameters<Device['sync']['approvePairing']>[1]) => {
  clock.t += 1000;
  const d = await device(server, clock);
  const { code } = await d.sync.requestPairing(name);
  await approver.sync.approvePairing(code, options);
  assert.equal(await d.sync.checkPairing(), 'paired');
  d.id = await idOf(d);
  return d;
};

/** One account on Tiamat Drive: a the founder, b an admin, c a sub-admin, d basic, e paired and no member. */
async function account() {
  const clock = { t: 1_767_225_600_000 };
  const server = lockingServer(clock);
  const a = await device(server, clock);
  const recovery = await a.sync.setUpAccountKey('Founder phone');
  a.id = await idOf(a);
  const all = { a, b: await pair(server, clock, a, 'B'), c: await pair(server, clock, a, 'C'), d: await pair(server, clock, a, 'D'), e: await pair(server, clock, a, 'E') };
  for (const d of Object.values(all)) await d.sync.devices();
  const { founderCode } = await a.sync.foundMembership();
  await a.sync.admitMember(all.b.id, 'admin');
  await all.b.sync.admitMember(all.c.id, 'sub-admin');
  await all.c.sync.admitMember(all.d.id, 'basic');
  return { server, clock, code: founderCode, recovery, ...all };
}
const pulled = new WeakMap<Device, Map<string, string>>();
/** What a device has been handed for a document by its syncs so far, after one more. */
const textAt = async (d: Device, name: string) => {
  const seen = pulled.get(d) ?? new Map<string, string>();
  pulled.set(d, seen);
  for (const doc of await d.sync.pull()) seen.set(doc.name, doc.text);
  return seen.get(name);
};
/** Who the copy's founder record names, and how many days it was made to last. */
const founderDays = (server: Server) => {
  const r = JSON.parse(server.files.get('members/founder.json') ?? '{}') as { deviceId: string; issuedAt: number; validUntil: number };
  return [r.deviceId, (r.validUntil - r.issuedAt) / DAY];
};

const rolesAt = async (server: Server, ...of: Device[]) => {
  const { members } = await server.state();
  return of.map((d) => members[d.id]?.role);
};

test('a provider whose store cannot lock says so, and Tiamat Drive is not locked until the founder locks it', async () => {
  const plain = createSync({ provider: memorySyncProvider(), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb' });
  assert.equal(await plain.storeLock(), null);
  await assert.rejects(plain.lockStore(), TypeError);
  await assert.rejects(plain.unlockStore(), TypeError);

  const { server, a, b, e } = await account();
  assert.deepEqual(await a.sync.storeLock(), { locked: false, group: null, member: null, joining: false, files: [] });
  await e.sync.push({ name: 'note.json', text: 'from a device that is no member' });
  await assert.rejects(b.sync.lockStore(), notMember, 'an admin is not the founder');
  assert.equal(server.isLocked(), false);
  await a.sync.unlockStore();
  assert.equal(server.files.size, 0, 'nothing is copied to a store that is not locked');
});

test('once the founder locks the store, members sync as before and every other device is refused', async () => {
  const { server, a, b, c, d, e } = await account();
  await e.sync.push({ name: 'before.json', text: 'e' });
  const status = await a.sync.lockStore();
  assert.deepEqual([status.locked, status.member, status.joining], [true, a.id, false]);
  assert.deepEqual(await rolesAt(server, a, b, c, d, e), ['founder', 'admin', 'sub-admin', 'basic', undefined]);
  assert.equal((await a.sync.lockStore()).locked, true, 'locking a locked store changes nothing');

  // Members prove themselves without being asked to.
  await d.sync.push({ name: 'note.json', text: 'from d' });
  assert.equal(await textAt(b, 'note.json'), 'from d');
  assert.equal((await d.sync.storeLock())?.member, d.id);

  // e holds the account key and a sign-in, and is no member.
  server.refused.length = 0;
  await assert.rejects(e.sync.pull(), refusedByStore);
  await assert.rejects(e.sync.push({ name: 'note.json', text: 'from e' }), refusedByStore);
  await assert.rejects(e.sync.devices(), refusedByStore);
  assert.ok(server.refused.length >= 3);
  assert.deepEqual([(await e.sync.storeLock())?.locked, (await e.sync.storeLock())?.member], [true, null]);
  assert.equal(await e.sync.keyStatus(), 'paired', 'the account file stays readable');
  assert.equal(await textAt(b, 'note.json'), 'from d');

  // Only the founder unlocks; then e is served again.
  await assert.rejects(b.sync.unlockStore(), notMember);
  await assert.rejects(e.sync.unlockStore(), notMember);
  await a.sync.unlockStore();
  assert.equal(await textAt(e, 'note.json'), 'from d');
  assert.equal(server.files.size, 0);
});

test('a device admitted after the lock is served, and one removed is refused at once', async () => {
  const { server, a, b, c, d, e } = await account();
  await a.sync.lockStore();
  await assert.rejects(e.sync.pull(), refusedByStore);
  await c.sync.admitMember(e.id, 'basic');
  assert.deepEqual(await rolesAt(server, e), ['basic'], 'the admitting device hands the store the record');
  await e.sync.push({ name: 'note.json', text: 'from e' });

  await d.sync.pull();
  await b.sync.removeMember(d.id);
  assert.deepEqual(await rolesAt(server, d), [undefined]);
  await assert.rejects(d.sync.pull(), (err) => err instanceof SyncError && (err.code === 'not-member' || err.code === 'not-paired'));
  await assert.rejects(d.sync.devices(), (err) => err instanceof SyncError);
  assert.ok(server.refused.length > 0, 'the store itself turned d away');
  await e.sync.pull();
  assert.deepEqual(await e.sync.documents(), ['note.json']);
});

test('a membership change the store could not be told of is owed, and the next sync tells it', async () => {
  const { server, a, c, e } = await account();
  await a.sync.lockStore();
  server.failing.offers = true;
  await c.sync.admitMember(e.id, 'basic');
  assert.equal((await c.sync.members()).members.find((m) => m.deviceId === e.id)?.role, 'basic', 'the admission stands');
  await assert.rejects(e.sync.pull(), refusedByStore);
  await c.sync.pull();
  await assert.rejects(e.sync.pull(), refusedByStore, 'still owed while the store cannot take it');
  server.failing.offers = false;
  await c.sync.pull();
  await e.sync.pull();
  assert.deepEqual(await rolesAt(server, e), ['basic']);
});

test('a device paired on a locked store is served on the approver\'s pass, for a day at most, until it is a member', async () => {
  const { server, clock, a, c, d } = await account();
  await a.sync.lockStore();

  // A basic member lets nobody in, locked or not.
  const turnedAway = await device(server, clock);
  const asked = await turnedAway.sync.requestPairing('Turned away');
  await assert.rejects(d.sync.approvePairing(asked.code), notMember);

  const f = await pair(server, clock, c, 'F');
  assert.equal(server.passes.size, 1);
  // The store serves a day from when it takes the pass, though the device signs it further ahead.
  for (const pass of server.passes.values()) assert.equal(pass.until, clock.t + DAY);
  await f.sync.push({ name: 'note.json', text: 'from f' });
  assert.deepEqual([(await f.sync.storeLock())?.member, (await f.sync.storeLock())?.joining], [null, true]);
  assert.equal(await textAt(a, 'note.json'), 'from f');
  assert.equal((await a.sync.devices()).some((x) => x.deviceId === f.id), true, 'it enrolled itself on the roster');

  // A new sign-in of the same device is served on the same pass.
  clock.t += 2 * 3_600_000;
  await f.sync.pull();

  clock.t += 20 * 3_600_000;
  await f.sync.pull();
  clock.t += 3 * 3_600_000;
  await assert.rejects(f.sync.pull(), refusedByStore, 'the pass has ended and nobody admitted it');
  await c.sync.admitMember(f.id, 'basic');
  await f.sync.pull();
  assert.equal((await f.sync.storeLock())?.member, f.id);

  // Paired with a role named: a member as soon as the approver's next renewal admits it, with no pass left to end.
  const g = await pair(server, clock, a, 'G', { admit: 'sub-admin' });
  await g.sync.pull();
  await a.sync.renewMembers();
  assert.deepEqual(await rolesAt(server, g), ['sub-admin']);
  clock.t += 8 * DAY;
  await g.sync.pull();
  assert.equal((await g.sync.storeLock())?.member, g.id);
});

test('a founder whose own membership ran out signs it again against the store\'s copy and is served', async () => {
  const { server, clock, a, b } = await account();
  await a.sync.lockStore();
  await a.sync.push({ name: 'note.json', text: 'kept' });
  clock.t += 200 * DAY;
  assert.deepEqual(await rolesAt(server, a, b), ['founder', 'admin']);
  await assert.rejects(b.sync.pull(), refusedByStore, 'an admin whose time ran out waits for someone above it');
  await a.sync.pull();
  assert.deepEqual(await a.sync.documents(), ['note.json']);
  assert.equal((await a.sync.storeLock())?.member, a.id);
  const me = (await a.sync.members()).members.find((m) => m.deviceId === a.id);
  assert.equal(me?.expired, false, 'the folder holds the record it signed against the copy');
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.pull();
});

test('the founder code makes a device the store refuses the founder, against the copy', async () => {
  const { server, a, c, e, code } = await account();
  await a.sync.lockStore();
  await assert.rejects(e.sync.pull(), refusedByStore);
  await assert.rejects(e.sync.becomeFounder('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA'), (err) => err instanceof SyncError && err.code === 'wrong-code');
  await assert.rejects(e.sync.pull(), refusedByStore);
  await e.sync.becomeFounder(code);
  assert.deepEqual(await rolesAt(server, e, a), ['founder', undefined]);
  await e.sync.pull();
  assert.equal((await e.sync.members()).role, 'founder');
  assert.equal((await e.sync.storeLock())?.member, e.id);
  await assert.rejects(a.sync.pull(), refusedByStore, 'the earlier founder is no member now');
  // e held no founder of its own, so it kept none of the members the earlier founder's line had signed.
  await assert.rejects(c.sync.pull(), refusedByStore);
  await e.sync.devices();
  await e.sync.admitMember(c.id, 'sub-admin');
  // What it signed against the copy reaches the folder, where every other member reads it.
  const seenByC = await c.sync.members();
  assert.equal(seenByC.members.find((m) => m.role === 'founder')?.deviceId, e.id);
  assert.equal(seenByC.role, 'sub-admin');
  await e.sync.unlockStore();
  await a.sync.pull();
});

test('a device that recovers the account key on a locked store is served once it takes the founder role with the founder code', async () => {
  const { server, clock, a, code, recovery } = await account();
  await a.sync.push({ name: 'note.json', text: 'kept' });
  await a.sync.lockStore();
  clock.t += 1000;
  const h = await device(server, clock);
  await assert.rejects(h.sync.recoverAccountKey(recovery, 'Replacement'), refusedByStore, 'the recovery code alone makes no member');
  await h.sync.becomeFounder(code);
  await h.sync.recoverAccountKey(recovery, 'Replacement');
  assert.equal(await textAt(h, 'note.json'), 'kept');
  h.id = await idOf(h);
  assert.deepEqual(await rolesAt(server, h, a), ['founder', undefined]);
  assert.equal((await h.sync.members()).role, 'founder');
});

test('a membership write that lands while its answer is lost still leaves the copy owed', async () => {
  const { server, a, c, e } = await account();
  await a.sync.lockStore();
  await c.sync.pull();
  let lost = false;
  server.failing.answer = (method, path) => {
    if (lost || method !== 'PUT' || !path.includes('/v1/store/o/')) return false;
    lost = true;
    return true;
  };
  await assert.rejects(c.sync.admitMember(e.id, 'basic'));
  server.failing.answer = null;
  assert.equal(lost, true);
  assert.equal((await c.sync.members()).members.find((m) => m.deviceId === e.id)?.role, 'basic', 'the record reached the folder');
  await c.sync.pull();
  assert.deepEqual(await rolesAt(server, e), ['basic'], 'the next sync handed the copy what the folder holds');
});

test('a founder record signed against the copy reaches the folder, where every other member reads it', async () => {
  const { clock, a, b } = await account();
  await a.sync.lockStore();
  clock.t += 200 * DAY;
  await a.sync.pull();
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.pull();
  const founder = (await b.sync.members()).members.find((m) => m.role === 'founder');
  assert.deepEqual([founder?.deviceId, founder?.expired], [a.id, false]);
});

test('a founder record the store made up is not remembered by a device that reads the copy first', async () => {
  const { server, clock, a, code, recovery } = await account();
  await a.sync.lockStore();
  const other = await account();
  await other.a.sync.lockStore();
  const forged = other.server.files.get('members/founder.json') ?? '';
  const real = server.files.get('members/founder.json') ?? '';
  assert.notEqual((JSON.parse(forged) as { group: string }).group, (JSON.parse(real) as { group: string }).group);
  clock.t += 1000;
  const h = await device(server, clock);
  await assert.rejects(h.sync.recoverAccountKey(recovery, 'Replacement'), refusedByStore);
  server.files.set('members/founder.json', forged);
  await assert.rejects(h.sync.becomeFounder(code));
  assert.equal([...h.kv.map.values()].some((text) => text.includes((JSON.parse(forged) as { group: string }).group)), false, 'nothing of the forged founder was kept');
  server.files.set('members/founder.json', real);
  await h.sync.becomeFounder(code);
  assert.equal((await h.sync.members()).role, 'founder');
});

test('a server from before the lock, or one whose lock cannot answer, holds up neither a pairing nor a sync', async () => {
  for (const status of ['missing', 'network', 'html'] as const) {
    const { server, clock, a } = await account();
    server.failing.status = status;
    const f = await pair(server, clock, a, 'F');
    await a.sync.devices();
    await assert.doesNotReject(a.sync.admitMember(f.id, 'basic'), status);
    await a.sync.push({ name: 'x.json', text: '1' });
    await assert.doesNotReject(a.sync.pull(), status);
    if (status === 'missing') {
      assert.equal((await a.sync.storeLock())?.locked, false);
      const before = server.refused.length;
      await a.sync.pull();
      assert.equal(server.refused.length, before);
    }
  }
});

test('an approval on a store this device has seen locked fails while the store cannot say whether it still is', async () => {
  const { server, clock, a } = await account();
  await a.sync.lockStore();
  server.failing.status = 'network';
  clock.t += 1000;
  const f = await device(server, clock);
  const { code } = await f.sync.requestPairing('F');
  await assert.rejects(a.sync.approvePairing(code));
  server.failing.status = null;
  await a.sync.approvePairing(code);
  assert.equal(await f.sync.checkPairing(), 'paired');
  assert.equal((await f.sync.storeLock())?.joining, true);
});

test('a refusal from Tiamat Drive that is not the lock\'s stays an http error', async () => {
  const { server, a } = await account();
  const inner = server.fetch;
  const provider = tiamat({ clientId: 'app', folder: 'app', fetch: (async (i: string | URL | Request, init?: RequestInit) => (String(i).includes('/v1/store?') || String(i).endsWith('/v1/store') ? Response.json({ error: 'forbidden' }, { status: 403 }) : inner(i, init))) as typeof fetch, webSocket: server.webSocket });
  await assert.rejects(provider.list('t'), (e: unknown) => e instanceof SyncError && e.code === 'http' && e.status === 403);
  void a;
});

test('a device that has read no membership takes no founder from the copy, whatever the store answers', async () => {
  const { server, clock, a, e } = await account();
  // e was paired before the membership was founded and has read none since, so it holds no founder to check one against.
  assert.equal([...e.kv.map.keys()].some((k) => k.endsWith('members')), false);
  // A twin of e, with its id and signing key, joins a membership a hostile store founded.
  const other = await account();
  other.clock.t = clock.t;
  const twin = await device(other.server, other.clock, e);
  const asked = await twin.sync.requestPairing('E');
  await other.a.sync.approvePairing(asked.code);
  assert.equal(await twin.sync.checkPairing(), 'paired');
  await other.a.sync.devices();
  assert.equal(await idOf(twin), e.id);
  assert.deepEqual(twin.keyStore.keys.get(`sign:${e.id}`), e.keyStore.keys.get(`sign:${e.id}`));
  await other.a.sync.admitMember(e.id, 'basic', { validDays: 10 });
  await a.sync.lockStore();
  await other.a.sync.lockStore();
  // The record made for the twin is due, so the membership code would answer the forged copy with a file of its own.
  clock.t += 6 * DAY;
  const forged = (JSON.parse(other.server.files.get('members/founder.json') ?? '{}') as { group: string }).group;
  server.files.clear();
  for (const [name, text] of other.server.files) server.files.set(name, text);
  assert.equal([...server.files.keys()].some((name) => name.startsWith(`members/device-${e.id}.`)), true, 'the forged copy names e a member');
  // And the store says it serves e as soon as e has offered it anything.
  server.failing.lies = true;
  const from = server.calls.length;
  await assert.rejects(e.sync.pull(), refusedByStore);
  assert.deepEqual(server.calls.slice(from).filter((call) => call === 'POST /files'), [], 'e signed nothing against the copy');
  assert.deepEqual([...e.kv.map].filter(([, text]) => text.includes(forged)).map(([k]) => k), [], 'nothing of the forged founder was kept');
});

test('what is noted for the folder while the copy is being settled is not forgotten with what was settled', async () => {
  const { server, clock, a, c, d } = await account();
  await a.sync.lockStore();
  clock.t += 200 * DAY;
  const entry = () => [...a.kv.map.keys()].find((k) => k.endsWith('storelock')) ?? '';
  const notes = () => JSON.parse(a.kv.map.get(entry()) ?? '{}') as { folder?: { name: string; text: string | null }[] };
  // Stands in for a call that wrote to the copy alone during the settling: d's record is to leave the folder.
  const late = { name: `members/device-${d.id}.${c.id}.json`, text: null };
  let added = false;
  // Settling asks the store for its state after it has written what it found noted, so a note made then came too late for it.
  server.failing.asked = () => {
    if (added || !notes().folder?.length) return;
    added = true;
    a.kv.map.set(entry(), JSON.stringify({ ...notes(), folder: [...(notes().folder ?? []), late] }));
  };
  await a.sync.pull();
  server.failing.asked = null;
  assert.equal(added, true);
  await a.sync.pull();
  assert.deepEqual(notes().folder ?? [], []);
  assert.equal((await a.sync.members()).members.some((m) => m.deviceId === d.id), false, 'the late note reached the folder');
});

test('a founder record made up by the store that copies the real founder code leaves the new founder signing nothing for it', async () => {
  const { server, clock, a, c, code, recovery } = await account();
  await a.sync.lockStore();
  const real = JSON.parse(server.files.get('members/founder.json') ?? '{}') as { group: string; code: string; codeNonce: string; codeSealed: string; n: number; handover: string };
  const forger = await newSigningKey();
  const t = clock.t;
  const record = { format: 1, group: real.group, deviceId: 'forger', sig: forger.sig, name: '', role: 'founder', by: 'forger', version: t, joinedAt: t, issuedAt: t, validUntil: t + 3 * DAY, code: real.code, codeNonce: real.codeNonce, codeSealed: real.codeSealed, n: real.n, handover: real.handover };
  const signed = (data: Uint8Array) => signAsDevice(forger.privateKey, data);
  const recordBytes = fields('member', 1, record.group, 'forger', forger.sig, '', 'founder', 'forger', t, t, t, t + 3 * DAY, record.code, record.codeNonce, record.codeSealed, record.n, record.handover);
  const removal = { group: real.group, deviceId: c.id, below: Number.MAX_SAFE_INTEGER, under: 'admin', by: 'forger', n: 1 };
  const removalBytes = fields('member removed', 1, removal.group, removal.deviceId, removal.below, removal.under, removal.by, removal.n);
  clock.t += 1000;
  const h = await device(server, clock);
  await assert.rejects(h.sync.recoverAccountKey(recovery, 'Replacement'), refusedByStore);
  server.files.set('members/founder.json', JSON.stringify({ ...record, signature: b64url(await signed(recordBytes)) }));
  server.files.set('members/removed-forger-1.json', JSON.stringify({ format: 1, ...removal, signature: b64url(await signed(removalBytes)) }));
  await h.sync.becomeFounder(code);
  await h.sync.recoverAccountKey(recovery, 'Replacement');
  h.id = await idOf(h);
  assert.deepEqual([...server.files.keys()].filter((name) => name.startsWith(`members/removed-${h.id}-`)), [], 'h signed no removal');
  assert.equal([...h.kv.map.values()].some((text) => text.includes(forger.sig)), false, 'h keeps nothing of the made-up founder');
  // The made-up record was to last three days; h's own lasts as long as a founder's record does unless the app says.
  const own = JSON.parse(server.files.get('members/founder.json') ?? '{}') as { deviceId: string; issuedAt: number; validUntil: number };
  assert.deepEqual([own.deviceId, own.validUntil - own.issuedAt], [h.id, 90 * DAY]);
  await h.sync.admitMember(c.id, 'sub-admin');
  assert.equal((await c.sync.members()).role, 'sub-admin');
});

test('the founder code against a copy that will not serve the device keeps nothing, and is tried once', async () => {
  const { server, a, e, code } = await account();
  await a.sync.lockStore();
  await assert.rejects(e.sync.pull(), refusedByStore);
  const membersBefore = [...e.kv.map].filter(([k]) => k.endsWith('members'));
  // Two proofs refused, e's own before the copy and the one after it: the copy has taken what e signed by then, so a
  // retry would be served, and must not be made.
  server.failing.proofs = 2;
  const from = server.calls.length;
  await assert.rejects(e.sync.becomeFounder(code), notMember);
  server.failing.proofs = 0;
  assert.equal(server.calls.slice(from).filter((call) => call === 'POST /files').length, 1, 'the copy was offered once, not again on a retry');
  assert.deepEqual([...e.kv.map].filter(([k]) => k.endsWith('members')), membersBefore);
  const notes = JSON.parse([...e.kv.map].find(([k]) => k.endsWith('storelock'))?.[1] ?? '{}') as { folder?: unknown[] };
  assert.deepEqual(notes.folder ?? [], [], 'nothing unserved is owed to the folder');
  await e.sync.becomeFounder(code);
  // Served now, so e holds itself as the founder.
  const held = (key: string) => [...e.kv.map].find(([k]) => k.endsWith(key))?.[1] ?? '';
  assert.equal((JSON.parse(held(':members')) as { anchor?: { founder?: string } }).anchor?.founder, held(':devicesig'));
  assert.equal((await e.sync.storeLock())?.member, await idOf(e));
});

test('a refusal that is not the store\'s never sends a membership call to the copy', async () => {
  const { server, a, b } = await account();
  await assert.rejects(b.sync.becomeFounder('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA'), (err) => err instanceof SyncError && err.code === 'wrong-code');
  await a.sync.lockStore();
  await b.sync.pull();
  const from = server.calls.length;
  await assert.rejects(b.sync.becomeFounder('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA'), (err) => err instanceof SyncError && err.code === 'wrong-code');
  assert.deepEqual(server.calls.slice(from).filter((call) => call.startsWith('GET')), [], 'a wrong code read from the folder stays there');
  // A refusal the library makes itself, in an account with no membership: it carries no status and stays where it is.
  const clock = { t: Date.now() };
  const bare = lockingServer(clock);
  const alone = await device(bare, clock);
  await alone.sync.setUpAccountKey('Only phone');
  await assert.rejects(alone.sync.becomeFounder('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA'), (err) => err instanceof SyncError && err.code === 'not-member' && err.status === undefined);
  assert.deepEqual(bare.calls, []);
});

test('a founder record made up by the store cannot spend the founder changes the founder code has left', async () => {
  const { server, clock, a, code, recovery } = await account();
  await a.sync.lockStore();
  const realText = server.files.get('members/founder.json') ?? '';
  const real = JSON.parse(realText) as { group: string; code: string; codeNonce: string; codeSealed: string };
  const forger = await newSigningKey();
  const t = clock.t;
  // Numbered as if the founder had changed many times; the founder code's key never said so.
  const n = 50;
  const record = { format: 1, group: real.group, deviceId: 'forger', sig: forger.sig, name: '', role: 'founder', by: 'forger', version: t, joinedAt: t, issuedAt: t, validUntil: t + 90 * DAY, code: real.code, codeNonce: real.codeNonce, codeSealed: real.codeSealed, n, handover: 'AA' };
  const bytes = fields('member', 1, record.group, 'forger', forger.sig, '', 'founder', 'forger', t, t, t, t + 90 * DAY, record.code, record.codeNonce, record.codeSealed, n, record.handover);
  clock.t += 1000;
  const h = await device(server, clock);
  await assert.rejects(h.sync.recoverAccountKey(recovery, 'Replacement'), refusedByStore);
  server.files.set('members/founder.json', JSON.stringify({ ...record, signature: b64url(await signAsDevice(forger.privateKey, bytes)) }));
  await assert.rejects(h.sync.becomeFounder(code), refusedByStore);
  server.files.set('members/founder.json', realText);
  await h.sync.becomeFounder(code);
  await h.sync.recoverAccountKey(recovery, 'Replacement');
  const taken = JSON.parse(server.files.get('members/founder.json') ?? '{}') as { deviceId: string; n: number };
  assert.deepEqual([taken.deviceId, taken.n], [await idOf(h), 1]);
});

test('a founder whose time ran out signs its record again for as long as it was made to last', async () => {
  const clock = { t: 1_767_225_600_000 };
  const server = lockingServer(clock);
  const a = await device(server, clock);
  await a.sync.setUpAccountKey('Founder');
  a.id = await idOf(a);
  await a.sync.foundMembership({ validDays: 30 });
  await a.sync.lockStore();
  assert.deepEqual(founderDays(server), [a.id, 30]);
  clock.t += 40 * DAY;
  await a.sync.pull();
  assert.equal((await a.sync.storeLock())?.member, a.id);
  assert.deepEqual(founderDays(server), [a.id, 30]);
});

test('the founder code against the copy takes the length the app gives', async () => {
  const { server, clock, a, b, code } = await account();
  await a.sync.lockStore();
  clock.t += 200 * DAY;
  await assert.rejects(b.sync.pull(), refusedByStore);
  await b.sync.becomeFounder(code, { validDays: 10 });
  assert.deepEqual(founderDays(server), [b.id, 10]);
});

test('once the store is unlocked, a store that cannot answer holds up no approval', async () => {
  const { server, clock, a } = await account();
  await a.sync.lockStore();
  await a.sync.unlockStore();
  server.failing.status = 'network';
  clock.t += 1000;
  const f = await device(server, clock);
  const { code } = await f.sync.requestPairing('F');
  await a.sync.approvePairing(code);
  assert.equal(await f.sync.checkPairing(), 'paired');
});

test('an approver whose own record the copy is still owed settles it, then gives the pass', async () => {
  const { server, clock, a, code } = await account();
  await a.sync.lockStore();
  const f = await pair(server, clock, a, 'F');
  await f.sync.devices();
  server.failing.offers = true;
  await f.sync.becomeFounder(code);
  server.failing.offers = false;
  assert.notEqual(founderDays(server)[0], f.id, 'the copy has not taken the new founder yet');
  clock.t += 1000;
  const g = await device(server, clock);
  const { code: gc } = await g.sync.requestPairing('G');
  await f.sync.approvePairing(gc);
  assert.equal(await g.sync.checkPairing(), 'paired');
  assert.equal((await g.sync.storeLock())?.joining, true);
});


test('a first founder\'s record that its own device did not sign is turned away before any membership call runs on it', async () => {
  const { server, clock, a, code, recovery } = await account();
  await a.sync.lockStore();
  const realText = server.files.get('members/founder.json') ?? '';
  const real = JSON.parse(realText) as { group: string; code: string; codeNonce: string; codeSealed: string };
  const forger = await newSigningKey();
  const other = await newSigningKey();
  const t = clock.t;
  const forge = async (by: string, signer: CryptoKey) => {
    const record = { format: 1, group: real.group, deviceId: 'forger', sig: forger.sig, name: '', role: 'founder', by, version: t, joinedAt: t, issuedAt: t, validUntil: t + 90 * DAY, code: real.code, codeNonce: real.codeNonce, codeSealed: real.codeSealed, n: 0, handover: '' };
    const bytes = fields('member', 1, record.group, 'forger', forger.sig, '', 'founder', by, t, t, t, t + 90 * DAY, record.code, record.codeNonce, record.codeSealed, 0, '');
    return JSON.stringify({ ...record, signature: b64url(await signAsDevice(signer, bytes)) });
  };
  clock.t += 1000;
  const h = await device(server, clock);
  await assert.rejects(h.sync.recoverAccountKey(recovery, 'Replacement'), refusedByStore);
  // Signed by a key the record does not name, and named as signed by another device.
  for (const forged of [await forge('forger', other.privateKey), await forge('someone', forger.privateKey)]) {
    server.files.set('members/founder.json', forged);
    await assert.rejects(h.sync.becomeFounder(code), refusedByStore);
  }
  server.files.set('members/founder.json', realText);
  await h.sync.becomeFounder(code);
  await h.sync.recoverAccountKey(recovery, 'Replacement');
  assert.equal((await h.sync.storeLock())?.member, await idOf(h));
});

test('a device served on what it signed against the copy remembers it at once, before the folder has it', async () => {
  const clock = { t: 1_767_225_600_000 };
  const server = lockingServer(clock);
  const real = server.fetch;
  let failPuts = false;
  server.fetch = (async (i: string | URL | Request, init?: RequestInit) => (failPuts && (init?.method ?? 'GET') === 'PUT' && String(i).includes('/v1/store/o/') ? new Response('down', { status: 503 }) : real(i, init))) as typeof fetch;
  const a = await device(server, clock);
  await a.sync.setUpAccountKey('Founder');
  a.id = await idOf(a);
  const e = await pair(server, clock, a, 'E');
  await e.sync.devices();
  const { founderCode } = await a.sync.foundMembership();
  await a.sync.lockStore();
  await assert.rejects(e.sync.pull(), refusedByStore);
  failPuts = true;
  await e.sync.becomeFounder(founderCode);
  const held = (key: string) => [...e.kv.map].find(([k]) => k.endsWith(key))?.[1] ?? '{}';
  assert.equal((JSON.parse(held(':members')) as { anchor?: { founder?: string } }).anchor?.founder, held(':devicesig'));
  assert.equal((await e.sync.members()).role, 'founder');
  failPuts = false;
});

/** A founder a and devices b, e on a server whose answers the test can bend; b is an admin. */
async function bentAccount(clock: { t: number } = { t: 1_767_225_600_000 }) {
  const server = lockingServer(clock);
  const real = server.fetch;
  const bend: { answer: ((url: string, method: string, body: string) => Response | null) | null } = { answer: null };
  server.fetch = (async (i: string | URL | Request, init?: RequestInit) => bend.answer?.(String(i), init?.method ?? 'GET', typeof init?.body === 'string' ? init.body : '') ?? real(i, init)) as typeof fetch;
  const a = await device(server, clock);
  await a.sync.setUpAccountKey('Founder');
  a.id = await idOf(a);
  const b = await pair(server, clock, a, 'B');
  const c = await pair(server, clock, a, 'C');
  for (const x of [b, c]) await x.sync.devices();
  const { founderCode } = await a.sync.foundMembership();
  await a.sync.admitMember(b.id, 'admin');
  await b.sync.admitMember(c.id, 'sub-admin');
  await b.sync.devices();
  return { server, clock, bend, a, b, c, code: founderCode };
}

test('a refusal from Tiamat Drive that is not the lock\'s never sends a call to the copy, on a locked store', async () => {
  const { server, bend, a, b, code } = await bentAccount();
  await a.sync.lockStore();
  await b.sync.pull();
  bend.answer = (url, method) => (method === 'GET' && url.includes('/v1/store/o/') ? Response.json({ error: 'forbidden' }, { status: 403 }) : null);
  const from = server.calls.length;
  await assert.rejects(b.sync.becomeFounder(code), (err) => err instanceof SyncError && err.code === 'http' && err.status === 403);
  bend.answer = null;
  assert.deepEqual(server.calls.slice(from).filter((call) => call === 'POST /files'), []);
  assert.equal(founderDays(server)[0], a.id);
});

test('a device that holds the founder keeps, against the copy, the members whose keys it pinned', async () => {
  const { server, clock, a, b, code } = await bentAccount();
  const d = await pair(server, clock, a, 'D');
  await d.sync.devices();
  await a.sync.devices();
  await b.sync.devices();
  await a.sync.admitMember(d.id, 'basic', { validDays: 300 });
  await a.sync.lockStore();
  clock.t += 200 * DAY;
  await assert.rejects(b.sync.pull(), refusedByStore);
  await b.sync.becomeFounder(code);
  assert.deepEqual(await rolesAt(server, b, d, a), ['founder', 'basic', undefined]);
  // What b signed against the copy is in the folder at once, where d reads it.
  assert.equal((await d.sync.members()).members.find((m) => m.role === 'founder')?.deviceId, b.id);
});

test('a founder renewing against the copy on a clock that moves keeps its record\'s length', async () => {
  let t = 1_767_225_600_000;
  const clock = {
    get t() {
      t += 3;
      return t;
    },
    set t(v: number) {
      t = v;
    },
  };
  const server = lockingServer(clock);
  const a = await device(server, clock);
  await a.sync.setUpAccountKey('Founder');
  a.id = await idOf(a);
  await a.sync.foundMembership({ validDays: 30 });
  await a.sync.lockStore();
  clock.t += 40 * DAY;
  await a.sync.pull();
  assert.equal((await a.sync.storeLock())?.member, a.id);
  const r = JSON.parse(server.files.get('members/founder.json') ?? '{}') as { validUntil: number; issuedAt: number };
  assert.equal(Math.round((r.validUntil - r.issuedAt) / DAY), 30);
  assert.ok(r.validUntil - r.issuedAt > 29.5 * DAY, `lasts ${(r.validUntil - r.issuedAt) / DAY} days`);
});

test('a founder record in the copy that does not read gives the founder code the usual length', async () => {
  for (const odd of ['not json', JSON.stringify({ issuedAt: 0, validUntil: 1000 }), JSON.stringify({ issuedAt: '0', validUntil: String(10 * DAY) })]) {
    const { server, clock, a, b, code } = await bentAccount();
    await a.sync.lockStore();
    clock.t += 200 * DAY;
    await assert.rejects(b.sync.pull(), refusedByStore);
    server.files.set('members/founder.json', odd);
    await b.sync.becomeFounder(code);
    assert.deepEqual(founderDays(server), [b.id, 90], odd);
  }
});

test('an approval the locked store refuses the pass for writes no grant', async () => {
  const { server, clock, bend, a } = await bentAccount();
  await a.sync.lockStore();
  clock.t += 1000;
  const f = await device(server, clock);
  const { code } = await f.sync.requestPairing('F');
  bend.answer = (url, method) => (method === 'POST' && url.endsWith('/v1/store/lock/join') ? Response.json({ error: 'not_member' }, { status: 403 }) : null);
  await assert.rejects(a.sync.approvePairing(code), notMember);
  bend.answer = null;
  assert.equal(await f.sync.checkPairing(), 'waiting');
});

test('a renewal against the copy that is not served keeps what earlier calls still owe the folder', async () => {
  const { server, clock, bend, a, b, code } = await bentAccount();
  const d = await pair(server, clock, a, 'D');
  await d.sync.devices();
  await a.sync.devices();
  await b.sync.devices();
  await a.sync.admitMember(d.id, 'basic', { validDays: 300 });
  await a.sync.lockStore();
  clock.t += 200 * DAY;
  await assert.rejects(b.sync.pull(), refusedByStore);
  bend.answer = (url, method) => (method === 'PUT' && url.includes('/v1/store/o/') ? new Response('down', { status: 503 }) : null);
  await b.sync.becomeFounder(code);
  const notes = () => JSON.parse([...b.kv.map].find(([k]) => k.endsWith('storelock'))?.[1] ?? '{}') as { folder?: { name: string }[] };
  const owed = () => (notes().folder ?? []).map((f) => f.name).filter((n) => n !== 'members/founder.json').sort();
  const before = owed();
  assert.ok(before.length > 0, 'the takeover left member records owed to the folder');
  clock.t += 100 * DAY;
  server.failing.proofs = 2;
  await assert.rejects(b.sync.pull(), refusedByStore);
  server.failing.proofs = 0;
  bend.answer = null;
  assert.deepEqual(owed(), before);
});

test('a record noted for the folder never replaces a later one the device wrote there since', async () => {
  const { server, clock, bend, a, b, c, code } = await bentAccount();
  await a.sync.lockStore();
  clock.t += 200 * DAY;
  await assert.rejects(b.sync.pull(), refusedByStore);
  bend.answer = (url, method) => (method === 'PUT' && url.includes('/v1/store/o/') ? new Response('down', { status: 503 }) : null);
  await b.sync.becomeFounder(code);
  bend.answer = null;
  void a;
  clock.t += 60 * DAY;
  await b.sync.renewMembers();
  const copy = JSON.parse(server.files.get('members/founder.json') ?? '{}') as { validUntil: number };
  await c.sync.pull().catch(() => undefined);
  const founder = (await b.sync.members()).members.find((m) => m.role === 'founder');
  assert.equal(founder?.validUntil, copy.validUntil);
  assert.ok((founder?.validUntil ?? 0) > clock.t + 80 * DAY);
});

test('what the copy is offered is only the membership\'s copied files, never a member\'s ask', async () => {
  const { clock, bend, a, b } = await bentAccount();
  const offered: string[] = [];
  bend.answer = (url, method, body) => {
    if (method === 'POST' && /\/v1\/store\/lock\/(files|on)$/.test(url)) for (const f of (JSON.parse(body) as { files: { name: string }[] }).files) offered.push(f.name);
    return null;
  };
  clock.t += 50 * DAY;
  await b.sync.renewMembers();
  await a.sync.lockStore();
  await b.sync.renewMembers();
  await a.sync.renewMembers();
  bend.answer = null;
  assert.ok(offered.some((n) => n.startsWith(`members/device-${b.id}.`)), 'the renewal was offered');
  assert.deepEqual(offered.filter((n) => !/^members\/(founder|device-[^/]+|removed-[^/]+)\.json$/.test(n)), []);
});

test('locking an account with no membership is refused on the device, with no call to the store', async () => {
  const clock = { t: 1_767_225_600_000 };
  const server = lockingServer(clock);
  const a = await device(server, clock);
  await a.sync.setUpAccountKey('Only phone');
  await assert.rejects(a.sync.lockStore(), (err) => err instanceof SyncError && err.code === 'not-member' && err.status === undefined);
  assert.deepEqual(server.calls, []);
  assert.equal(server.isLocked(), false);
});

test('a device holding no founder takes the founder\'s place from a record the founder code handed over to', async () => {
  const { server, clock, a, e, code, recovery } = await account();
  await a.sync.lockStore();
  await e.sync.becomeFounder(code);
  assert.equal((JSON.parse(server.files.get('members/founder.json') ?? '{}') as { n: number }).n, 1);
  clock.t += 1000;
  const h = await device(server, clock);
  await assert.rejects(h.sync.recoverAccountKey(recovery, 'Replacement'), refusedByStore);
  await h.sync.becomeFounder(code);
  await h.sync.recoverAccountKey(recovery, 'Replacement');
  const taken = JSON.parse(server.files.get('members/founder.json') ?? '{}') as { deviceId: string; n: number };
  assert.deepEqual([taken.deviceId, taken.n], [await idOf(h), 2]);
});

test('a device with no key store, on a provider that seals nothing and whose store locks, is refused as the store refused it', async () => {
  const { server, clock, a } = await account();
  await a.sync.lockStore();
  clock.t += 1000;
  const provider = { ...tiamat({ clientId: 'app', folder: 'app', fetch: server.fetch, webSocket: server.webSocket }), sealed: undefined };
  const bare = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => clock.t });
  const url = new URL(await bare.signInUrl());
  await bare.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  await assert.rejects(bare.pull(), refusedByStore);
});

test('a copy with no founder\'s record leaves a device that holds none as the store refused it', async () => {
  const { server, clock, a, code, recovery } = await account();
  await a.sync.lockStore();
  clock.t += 1000;
  const h = await device(server, clock);
  await assert.rejects(h.sync.recoverAccountKey(recovery, 'Replacement'), refusedByStore);
  const realText = server.files.get('members/founder.json') ?? '';
  server.files.delete('members/founder.json');
  await assert.rejects(h.sync.becomeFounder(code), refusedByStore);
  server.files.set('members/founder.json', realText);
  await h.sync.becomeFounder(code);
});

test('no file over the copy\'s limit is ever offered to it', async () => {
  const { server, clock, bend, a } = await bentAccount();
  const texts: string[] = [];
  bend.answer = (url, method, body) => {
    if (method === 'POST' && /\/v1\/store\/lock\/(files|on)$/.test(url)) for (const f of (JSON.parse(body) as { files: { text: string }[] }).files) texts.push(f.text);
    return null;
  };
  const long = async (name: string) => {
    const x = await pair(server, clock, a, name.padEnd(4000, 'x'));
    await x.sync.devices();
    await a.sync.devices();
    await a.sync.admitMember(x.id, 'basic');
    return x;
  };
  await long('X');
  await a.sync.lockStore();
  await long('Y');
  bend.answer = null;
  assert.ok(texts.length > 0);
  assert.deepEqual(texts.filter((t) => new TextEncoder().encode(t).length > 4096).length, 0);
});


test('a founder change signed against the copy still reaches the folder when the store is unlocked before it got there', async () => {
  const clock = { t: 1_767_225_600_000 };
  const server = lockingServer(clock);
  const real = server.fetch;
  let failPuts = false;
  server.fetch = (async (i: string | URL | Request, init?: RequestInit) => (failPuts && (init?.method ?? 'GET') === 'PUT' && String(i).includes('/v1/store/o/') ? new Response('down', { status: 503 }) : real(i, init))) as typeof fetch;
  const a = await device(server, clock);
  const { code: _r } = { code: await a.sync.setUpAccountKey('Founder') };
  a.id = await idOf(a);
  const c = await pair(server, clock, a, 'C');
  const e = await pair(server, clock, a, 'E');
  await c.sync.devices();
  await e.sync.devices();
  const { founderCode } = await a.sync.foundMembership();
  await a.sync.admitMember(c.id, 'admin');
  await a.sync.lockStore();
  await assert.rejects(e.sync.pull(), refusedByStore);
  failPuts = true;
  await e.sync.becomeFounder(founderCode);
  failPuts = false;
  assert.equal(founderDays(server)[0], e.id, 'the copy took the new founder');
  await e.sync.unlockStore();
  await e.sync.pull();
  const seenByC = await c.sync.members();
  assert.equal(seenByC.members.find((m) => m.role === 'founder')?.deviceId, e.id, 'the folder holds the founder the device now acts as');
});


test('a member\'s sharing call on a sign-in the locked store has not proved yet is proved for, not refused', async () => {
  const { server, a, b } = await account();
  await a.sync.lockStore();
  await b.sync.pull();
  // The store forgets every proof, as for a sign-in refreshed since it proved.
  server.proofs.clear();
  const from = server.calls.length;
  server.refused.length = 0;
  const err = await fileShares(b.sync, { fetch: server.fetch }).list().then(() => null, (e: unknown) => e);
  assert.ok(!(err instanceof SyncError && err.status === 403), `refused: ${String(err)}`);
  assert.deepEqual(server.refused, ['GET /v1/shares'], 'refused once, before the proof');
  assert.ok(server.calls.slice(from).includes('POST /prove'));
});

test('more membership files than one offer holds reach the copy in turns, each once and no turn over the limit', async () => {
  const clock = { t: 1_767_225_600_000 };
  const server = lockingServer(clock);
  const real = server.fetch;
  const offers: string[][] = [];
  server.fetch = (async (i: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(i)).pathname;
    if (init?.method === 'POST' && (path === '/v1/store/lock/on' || path === '/v1/store/lock/files')) offers.push((JSON.parse(String(init.body)) as { files: { name: string }[] }).files.map((f) => f.name));
    return real(i, init);
  }) as typeof fetch;
  const a = await device(server, clock);
  await a.sync.setUpAccountKey('Founder');
  a.id = await idOf(a);
  const b = await pair(server, clock, a, 'B');
  await b.sync.devices();
  await a.sync.foundMembership();
  const key = await a.sync.accountKey();
  const raw = tiamat({ clientId: 'app', folder: 'app', fetch: server.fetch, webSocket: server.webSocket }).account;
  assert.ok(raw);
  const folder = sealedProvider(raw, async () => key);
  const token = await a.sync.accessToken();
  const plant = async (from: number, count: number) => {
    const names = Array.from({ length: count }, (_, n) => `members/removed-x${from + n}.json`);
    for (const name of names) await folder.write(token, name, new TextEncoder().encode('{}'), null, Date.now());
    return names;
  };
  const sent = (names: string[]) => names.map((name) => offers.flat().filter((n) => n === name).length);

  const first = await plant(0, 600);
  await a.sync.lockStore();
  assert.ok(offers.length >= 3 && offers.every((o) => o.length <= 256), `turns of ${offers.map((o) => o.length)}`);
  assert.equal(offers[0]?.[0], 'members/founder.json');
  assert.deepEqual(sent(first), first.map(() => 1));

  offers.length = 0;
  const second = await plant(600, 300);
  // An admission settles the copy, which offers what it does not hold yet.
  await a.sync.admitMember(b.id, 'sub-admin');
  assert.ok(offers.length >= 2 && offers.every((o) => o.length <= 256), `turns of ${offers.map((o) => o.length)}`);
  assert.deepEqual(sent(second), second.map(() => 1));
});

test('a founder change signed against the copy reaches the folder in the unlock itself, before any later sync', async () => {
  const clock = { t: 1_767_225_600_000 };
  const server = lockingServer(clock);
  const real = server.fetch;
  let failPuts = false;
  server.fetch = (async (i: string | URL | Request, init?: RequestInit) => (failPuts && (init?.method ?? 'GET') === 'PUT' && String(i).includes('/v1/store/o/') ? new Response('down', { status: 503 }) : real(i, init))) as typeof fetch;
  const a = await device(server, clock);
  await a.sync.setUpAccountKey('Founder');
  a.id = await idOf(a);
  const c = await pair(server, clock, a, 'C');
  const e = await pair(server, clock, a, 'E');
  await c.sync.devices();
  await e.sync.devices();
  const { founderCode } = await a.sync.foundMembership();
  await a.sync.admitMember(c.id, 'admin');
  await a.sync.lockStore();
  await assert.rejects(e.sync.pull(), refusedByStore);
  failPuts = true;
  await e.sync.becomeFounder(founderCode);
  failPuts = false;
  assert.equal(founderDays(server)[0], e.id, 'the copy took the new founder');
  await e.sync.unlockStore();
  const seenByC = await c.sync.members();
  assert.equal(seenByC.members.find((m) => m.role === 'founder')?.deviceId, e.id, 'the folder holds the founder the device now acts as');
});

test('a member\'s trust and send calls on a sign-in the locked store has not proved yet are proved for, not refused', async () => {
  const { server, a, b } = await account();
  await a.sync.lockStore();
  await b.sync.pull();
  for (const [route, ask] of [
    ['GET /v1/trust', () => trustedAccounts(b.sync, { fetch: server.fetch }).list()],
    ['GET /v1/sends', () => directSends(b.sync, { fetch: server.fetch }).sent()],
  ] as const) {
    server.proofs.clear();
    const from = server.calls.length;
    server.refused.length = 0;
    const err = await ask().then(() => null, (e: unknown) => e);
    assert.ok(!(err instanceof SyncError && err.status === 403), `${route} refused: ${String(err)}`);
    assert.deepEqual(server.refused, [route], 'refused once, before the proof');
    assert.ok(server.calls.slice(from).includes('POST /prove'));
  }
});

test('a member\'s linked-devices calls on a sign-in the locked store has not proved yet are proved for, not refused', async () => {
  const { server, a, b } = await account();
  await a.sync.lockStore();
  await b.sync.pull();
  server.proofs.clear();
  const from = server.calls.length;
  server.refused.length = 0;
  const err = await linkedDevices(b.sync, { fetch: server.fetch }).devices().then(() => null, (e: unknown) => e);
  assert.ok(!(err instanceof SyncError && err.status === 403), `refused: ${String(err)}`);
  assert.deepEqual(server.refused, ['GET /v1/linked/devices'], 'refused once, before the proof');
  assert.ok(server.calls.slice(from).includes('POST /prove'));
});

test('a received send is read and finished on a sign-in the locked store has not proved yet', async () => {
  const { server, a, b } = await account();
  const origin = 'https://account.trytiamat.com';
  // The account server's trust and send routes behind the lock's gate: the sender is another account the gate never sees.
  const entries = new Map<string, { owner: string; kind: string; tokenHash: string | null; sealed: string }>();
  const sends = new Map<string, { owner: string; fileId: string; recipient: string | null; trustId: string | null; offer: string; accepted: boolean }>();
  const objects = new Map<string, Uint8Array>([[`files/${'0'.repeat(32)}/head`, new Uint8Array([1, 2, 3])]]);
  const sha = async (bytes: Uint8Array) => Buffer.from(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))).toString('hex');
  const routes = async (me: string, url: URL, method: string, body: Record<string, unknown>): Promise<Response> => {
    const path = url.pathname;
    if (path === '/v1/trust' && method === 'GET') return Response.json({ trust: [...entries].filter(([, e]) => e.owner === me).map(([id, e]) => ({ id, kind: e.kind, sealed: e.sealed, createdAt: 0, expiresAt: null })) });
    const trust = /^\/v1\/trust\/([0-9a-f]{32})$/.exec(path);
    if (trust?.[1] && method === 'PUT') {
      entries.set(trust[1], { owner: me, kind: body.kind as string, tokenHash: (body.tokenHash as string) ?? null, sealed: body.sealed as string });
      return new Response(null, { status: 204 });
    }
    if (path === '/v1/sends' && method === 'POST') {
      const hash = await sha(Buffer.from(body.token as string, 'base64url'));
      const found = [...entries].find(([, e]) => e.kind === 'sender' && e.tokenHash === hash);
      const id = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex');
      sends.set(id, { owner: me, fileId: body.fileId as string, recipient: found?.[1].owner ?? null, trustId: found?.[0] ?? null, offer: body.offer as string, accepted: false });
      return Response.json({ id, expiresAt: Date.now() + DAY });
    }
    if (path === '/v1/sends/inbox') return Response.json({ offers: [...sends].filter(([, s]) => s.recipient === me && !s.accepted).map(([id, s]) => ({ id, fileId: s.fileId, trustId: s.trustId, offer: s.offer, createdAt: 0, expiresAt: Date.now() + DAY })) });
    const one = /^\/v1\/sends\/([0-9a-f]{32})(?:\/(accept|o\/.+))?$/.exec(path);
    const s = one?.[1] ? sends.get(one[1]) : undefined;
    if (one && !one[2] && method === 'DELETE') {
      if (s?.recipient === me) Object.assign(s, { recipient: null, accepted: false });
      return new Response(null, { status: 204 });
    }
    if (!one || !s || s.recipient !== me) return Response.json({ error: 'not_found' }, { status: 404 });
    if (one[2] === 'accept') {
      s.accepted = true;
      return new Response(null, { status: 204 });
    }
    const bytes = s.accepted ? objects.get(decodeURIComponent((one[2] as string).slice(2))) : undefined;
    return bytes ? new Response(new Uint8Array(bytes)) : Response.json({ error: 'no_object' }, { status: 404 });
  };
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (!/^\/v1\/(trust|sends)(\/|$)/.test(url.pathname)) return server.fetch(input, init);
    const method = init.method ?? 'GET';
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const auth = new Headers(init.headers).get('authorization') ?? '';
    if (auth === 'Bearer sender') return routes('sender', url, method, body);
    const gate = await server.fetch(`${origin}/v1/gate${url.pathname}`, { headers: { authorization: auth } });
    if (gate.status === 401 || gate.status === 403) return gate;
    return routes('member', url, method, body);
  }) as typeof fetch;
  const senderKey = crypto.getRandomValues(new Uint8Array(32));
  const sender = { accessToken: async () => 'sender', accountKey: async () => senderKey, retiredKeys: async () => ({ keys: [], lockedFiles: new Set<string>() }) } as unknown as Parameters<typeof directSends>[0];
  const token = crypto.getRandomValues(new Uint8Array(32));
  const pairKey = crypto.getRandomValues(new Uint8Array(32));
  const to = await trustEntries(sender, { fetch: fetchFn }).save('destination', token, { name: 'B', pairKey, token }, null);
  await trustEntries(b.sync, { fetch: fetchFn }).save('sender', token, { name: 'Sender', pairKey, token: null }, null);
  const fileKey = crypto.getRandomValues(new Uint8Array(32));
  await directSends(sender, { fetch: fetchFn }).send({ to: to.id, fileId: '0'.repeat(32), fileKey, name: 'a.txt', size: 3 });
  await a.sync.lockStore();
  await b.sync.pull();
  const [offer] = await directSends(b.sync, { fetch: fetchFn }).offers();
  assert.ok(offer);
  const file = await offer.accept();
  server.proofs.clear();
  server.refused.length = 0;
  assert.deepEqual(await file.read('head'), new Uint8Array([1, 2, 3]));
  assert.equal(server.refused.length, 1, 'the read was refused once, before the proof');
  server.proofs.clear();
  server.refused.length = 0;
  await file.done();
  assert.equal(server.refused.length, 1, 'finishing was refused once, before the proof');
  assert.equal([...sends.values()][0]?.recipient, null, 'the send was finished');
});

/** Rewrites `d`'s roster entry as a build that states `speaks` would (undefined: a build before statements). */
async function stateAs(_server: Server, owner: Device, d: Device, speaks: string | undefined) {
  const key = await owner.sync.accountKey();
  // The owner's own view of the account folder, so the rewrite counts as one more write it made.
  const folder = internalsOf(owner.sync).root;
  const token = await owner.sync.accessToken();
  const path = `devices/${d.id}.json`;
  const file = await folder.read(token, path);
  assert.ok(file);
  const entry = await readRosterEntry(path, file.bytes, key);
  assert.ok(entry?.signed);
  await folder.write(token, path, new TextEncoder().encode(await rosterEntryOf(key, { ...entry, speaks })), file.rev, Date.now());
}

test('the founder cannot lock while a member runs a build that cannot prove itself to a locked store', async () => {
  const { server, a, b, c } = await account();
  const older = JSON.stringify({ keepwell: '0.8.0', formats: Object.fromEntries(Object.entries(SYNC_FORMATS).filter(([name]) => name !== 'store-lock')) });
  await stateAs(server, a, b, older);
  await stateAs(server, a, c, undefined);
  const from = server.calls.length;
  const err = await a.sync.lockStore().then(() => null, (e: unknown) => e);
  assert.ok(err instanceof SyncError && err.code === 'update-needed' && err.outdated === 'other-device', String(err));
  assert.match(err.message, /\bB\b/);
  assert.match(err.message, /\bC\b/);
  assert.deepEqual(server.calls.slice(from), [], 'nothing reached the lock');
  assert.equal(server.isLocked(), false);
  // Once they run this build, they state it, and the lock goes ahead.
  await stateAs(server, a, b, speaksText());
  await stateAs(server, a, c, speaksText());
  await a.sync.lockStore();
  assert.equal(server.isLocked(), true);
});

test('a paired device that is no member, or a member whose record ran out, does not hold up the lock', async () => {
  const { server, clock, a, d, e } = await account();
  await stateAs(server, a, e, undefined);
  await a.sync.lockStore();
  assert.equal(server.isLocked(), true);
  await a.sync.unlockStore();
  const f = await pair(server, clock, a, 'F');
  await f.sync.devices();
  await a.sync.admitMember(f.id, 'basic', { validDays: 1 });
  clock.t += 2 * DAY;
  await a.sync.renewMembers();
  await stateAs(server, a, f, undefined);
  await stateAs(server, a, d, undefined);
  const err = await a.sync.lockStore().then(() => null, (x: unknown) => x);
  assert.ok(err instanceof SyncError && err.code === 'update-needed', String(err));
  assert.match(err.message, /\bD\b/);
  assert.doesNotMatch(err.message, /\bF\b/);
});

test('a device that is not the founder is told so, even while a member is behind', async () => {
  const { server, a, b, d } = await account();
  await stateAs(server, a, d, undefined);
  await assert.rejects(b.sync.lockStore(), notMember);
  await assert.rejects(d.sync.lockStore(), notMember);
  assert.equal(server.isLocked(), false);
});

test('the founder\'s own roster entry, stated by an older build, does not hold up its lock', async () => {
  const { server, a } = await account();
  await stateAs(server, a, a, undefined);
  await a.sync.lockStore();
  assert.equal(server.isLocked(), true);
});

test('a member whose device left the device list holds up the lock until it is removed as a member', async () => {
  const { server, a, d } = await account();
  await a.sync.removeDevice(d.id);
  const err = await a.sync.lockStore().then(() => null, (e: unknown) => e);
  assert.ok(err instanceof SyncError && err.code === 'update-needed', String(err));
  assert.match(err.message, /\bD\b.*remove it as a member/);
  await a.sync.removeMember(d.id, { pin: null });
  await a.sync.lockStore();
  assert.equal(server.isLocked(), true);
});
