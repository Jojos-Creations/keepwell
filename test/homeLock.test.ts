/** A home computer locked to an account's members: devices on `home()` against a real host on loopback. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncError, createHomeHost, createSync, home, memoryKeyStore } from '../src/index.js';
import type { HomeHost, SyncKv } from '../src/index.js';
import { folderFiles, serveHomeOnLan } from '../src/node.js';
import { newHomeKeyPair } from '../src/homeChannel.js';
import { readHomeInvite } from '../src/homeHost.js';
import { homeLockOf } from '../src/homeLock.js';
import { checkLockChange, lockTrial } from '../src/lock.js';
import { syncSpeaks } from '../src/formats.js';
import { sealRequest } from './helpers/kwh2.js';

const memoryKv = (map = new Map<string, string>()): SyncKv & { map: Map<string, string> } => ({ map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) });
const refusedByLock = (e: unknown) => e instanceof SyncError && e.code === 'not-member' && e.status === 403;

async function lanHome(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-home-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const kv = memoryKv();
  const host = createHomeHost({ files: folderFiles(dir), kv });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  return { host, kv, url: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}` };
}

async function deviceOn(host: HomeHost, url: string, name: string) {
  const sync = createSync({ provider: home({ folder: 'app', deviceName: name }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode(await host.invite({ urls: [url] }));
  return { sync, id: '' };
}
type Device = Awaited<ReturnType<typeof deviceOn>>;
const idOf = async (d: Device) => (await d.sync.devices()).find((x) => x.thisDevice)?.deviceId ?? '';

/** A founder and a basic member on one home computer, a device paired into the account that is no member, and a device paired with the computer alone. */
async function account(t: { after: (fn: () => Promise<void>) => void }) {
  const { host, url, kv } = await lanHome(t);
  const a = await deviceOn(host, url, 'Founder');
  await a.sync.setUpAccountKey('Founder');
  a.id = await idOf(a);
  const paired = async (name: string) => {
    const d = await deviceOn(host, url, name);
    const { code } = await d.sync.requestPairing(name);
    await a.sync.approvePairing(code);
    assert.equal(await d.sync.checkPairing(), 'paired');
    d.id = await idOf(d);
    return d;
  };
  const b = await paired('Member');
  const e = await paired('Not a member');
  const stranger = await deviceOn(host, url, 'Stranger');
  for (const d of [a, b, e]) await d.sync.devices();
  await a.sync.foundMembership();
  await a.sync.admitMember(b.id, 'basic');
  await b.sync.devices();
  return { host, url, kv, a, b, e, stranger, paired };
}

test('a founder locks a home computer: members go on syncing, a device that is no member is refused', async (t) => {
  const { a, b, e, stranger } = await account(t);
  const status = await a.sync.lockStore();
  assert.equal(status.locked, true);
  assert.equal(status.member, a.id);
  assert.equal(await a.sync.push({ name: 'notes', text: 'kept at home' }), null);
  // b proves itself on its first refusal, without the app doing anything.
  assert.deepEqual((await b.sync.pull()).map((d) => [d.name, d.text]), [['notes', 'kept at home']]);
  await assert.rejects(e.sync.pull(), refusedByLock);
  await assert.rejects(stranger.sync.pull(), refusedByLock);
  const seen = await b.sync.storeLock();
  assert.equal(seen?.locked, true);
  assert.equal(seen?.member, b.id);
});

test('only the founder locks and unlocks a home computer, and unlocking serves every paired device again', async (t) => {
  const { a, b, e } = await account(t);
  await assert.rejects(b.sync.lockStore(), (x: unknown) => x instanceof SyncError && x.code === 'not-member' && x.status === undefined);
  await a.sync.lockStore();
  await assert.rejects(b.sync.unlockStore(), (x: unknown) => x instanceof SyncError && x.code === 'not-member');
  await assert.rejects(e.sync.pull(), refusedByLock);
  await a.sync.unlockStore();
  assert.equal((await a.sync.storeLock())?.locked, false);
  await e.sync.pull();
});

test('a device paired into a locked home computer is let in on its pass until it is a member', async (t) => {
  const { a, paired } = await account(t);
  await a.sync.lockStore();
  await a.sync.push({ name: 'notes', text: 'for the new phone' });
  // Its pairing request is written and read while the computer does not serve it yet.
  const f = await paired('New phone');
  assert.deepEqual((await f.sync.pull()).map((d) => [d.name, d.text]), [['notes', 'for the new phone']]);
  assert.equal((await f.sync.storeLock())?.joining, true);
  await a.sync.admitMember(f.id, 'basic');
  assert.equal(await f.sync.push({ name: 'phone', text: 'here' }), null);
});

test('a locked home computer joins no other computer and starts no holders on one network', async (t) => {
  const { host, url, a } = await account(t);
  await a.sync.lockStore();
  const setUp = (x: unknown) => x instanceof SyncError && x.code === 'already-set-up';
  await assert.rejects(host.mesh(), setUp);
  const other = await lanHome(t);
  await assert.rejects(host.joinPartner(await other.host.invite({ urls: [other.url], partner: true })), setUp);
  assert.equal(typeof (await host.invite({ urls: [url], partner: true })), 'string');
});

test('a device the lock does not serve writes nothing but its pairing files', async (t) => {
  const { a, stranger } = await account(t);
  await a.sync.lockStore();
  await assert.rejects(stranger.sync.push({ name: 'notes', text: 'planted' }), refusedByLock);
  assert.deepEqual(await a.sync.pull(), []);
});

test('a recorded lock call that changes what the computer keeps is not applied again after a restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-home-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const kv = memoryKv();
  const files = folderFiles(dir);
  const clock = { t: 9_000_000 };
  const before = createHomeHost({ files, kv, now: () => clock.t });
  const invite = readHomeInvite(await before.invite({ urls: [] }));
  const homeKey = Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0));
  const device = await newHomeKeyPair();
  const ask = async (host: HomeHost, op: object) => {
    const r = await sealRequest(device, homeKey, new TextEncoder().encode(JSON.stringify(op)), clock.t);
    return { r, answer: JSON.parse(new TextDecoder().decode(await r.open((await host.handle(r.bytes))!))) };
  };
  assert.equal((await ask(before, { op: 'pair', secret: invite.secret })).answer.ok, true);
  clock.t += 1000;
  const { r, answer } = await ask(before, { op: 'lock', do: 'join', pass: {} });
  assert.equal(answer.ok, true);
  clock.t += 1000;
  const after = createHomeHost({ files, kv, now: () => clock.t });
  const replayed = JSON.parse(new TextDecoder().decode(await r.open((await after.handle(r.bytes))!)));
  assert.match(replayed.error.message, /before the home computer last started/);
  // A status call changes nothing, so it is answered.
  assert.equal((await ask(after, { op: 'lock', do: 'status' })).answer.locked, false);
});

test('a recorded unlock or offer is not applied again after a restart either', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-home-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const kv = memoryKv();
  const files = folderFiles(dir);
  const clock = { t: 9_000_000 };
  const before = createHomeHost({ files, kv, now: () => clock.t });
  const invite = readHomeInvite(await before.invite({ urls: [] }));
  const homeKey = Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0));
  const device = await newHomeKeyPair();
  const ask = async (host: HomeHost, op: object) => {
    const r = await sealRequest(device, homeKey, new TextEncoder().encode(JSON.stringify(op)), clock.t);
    return { r, answer: JSON.parse(new TextDecoder().decode(await r.open((await host.handle(r.bytes))!))) };
  };
  await ask(before, { op: 'pair', secret: invite.secret });
  const recorded = [];
  for (const op of [{ op: 'lock', do: 'off', release: {} }, { op: 'lock', do: 'offer', files: [] }]) {
    clock.t += 1000;
    recorded.push((await ask(before, op)).r);
  }
  clock.t += 1000;
  const after = createHomeHost({ files, kv, now: () => clock.t });
  for (const r of recorded) {
    const replayed = JSON.parse(new TextDecoder().decode(await r.open((await after.handle(r.bytes))!)));
    assert.match(replayed.error.message, /before the home computer last started/);
  }
});

const PREFIX = 'keepwell-home:';
const lockAt = (kv: SyncKv) => homeLockOf(kv, PREFIX, Date.now);

test('only the founder moves a lock: a change that does not check leaves the copy as it is', async (t) => {
  const { a, kv } = await account(t);
  await a.sync.lockStore();
  const locked = lockAt(kv);
  const { change: onChange, n } = await locked.summary();
  assert.equal(n, 1);
  const files = await locked.files();
  assert.equal(await locked.adopt({ by: a.id, n: 2, on: true, signature: 'junk' }, [], []), false);
  assert.equal(await locked.adopt({ by: a.id, n: 2, on: true, signature: 'junk' }, files, []), false);
  assert.equal(await locked.adopt({ ...onChange, n: 2 }, files, []), false);
  assert.equal(await locked.adopt({ by: a.id, n: 2, on: false, signature: 'junk' }, [], []), false);
  assert.equal(await locked.locked(), true);
  assert.equal((await locked.summary()).n, 1);

  // A count is good once: the founder's lock does not check again past the count it set.
  const trial = await lockTrial(files, Date.now());
  assert.notEqual(await checkLockChange(trial, onChange, 0, Date.now()), null);
  assert.equal(await checkLockChange(trial, onChange, 1, Date.now()), null);

  const stillLocked = memoryKv(new Map(kv.map));
  await a.sync.unlockStore();
  const unlocked = lockAt(kv);
  const { change: offChange, n: afterUnlock } = await unlocked.summary();
  assert.equal(afterUnlock, 2);
  assert.equal(await unlocked.adopt(onChange, files, []), false, 'the lock before the unlock does not apply again');
  assert.equal(await unlocked.locked(), false);

  // The founder's real unlock reaches a computer still locked, from a partner and from nothing else.
  const behind = lockAt(stillLocked);
  const asker = 'ab'.repeat(32);
  assert.deepEqual(await behind.run({ do: 'adopt', change: offChange }, asker, 'none', false), { adopted: false });
  assert.equal(await behind.locked(), true);
  assert.deepEqual(await behind.run({ do: 'adopt', change: offChange }, asker, 'none', true), { adopted: true });
  assert.equal(await behind.locked(), false);
});

test('a partner on a keepwell without the lock keeps the founder from locking', async (t) => {
  const { host, a } = await account(t);
  const invite = readHomeInvite(await host.invite({ urls: [], partner: true }));
  const formats = Object.fromEntries(Object.entries(syncSpeaks().formats).filter(([name]) => name !== 'home-lock'));
  const old = await newHomeKeyPair();
  const r = await sealRequest(old, Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0)), new TextEncoder().encode(JSON.stringify({ op: 'pair', secret: invite.secret, room: 'old-partner', speaks: { keepwell: '0.9.0', formats } })), Date.now());
  assert.equal(JSON.parse(new TextDecoder().decode(await r.open((await host.handle(r.bytes))!))).ok, true);
  await assert.rejects(a.sync.lockStore(), (e: unknown) => e instanceof SyncError && e.code === 'update-needed' && e.outdated === 'other-device');
  assert.equal((await a.sync.storeLock())?.locked, false);
});

test('a pass two partners hold bound to different keys is dropped on both, and neither takes it back', async (t) => {
  const { a, kv, paired } = await account(t);
  await a.sync.lockStore();
  const f = await paired('New phone');
  await f.sync.pull();
  const x = memoryKv(new Map(kv.map));
  const y = memoryKv(new Map(kv.map));
  const kept = JSON.parse(y.map.get(`${PREFIX}lock`) ?? '{}') as { passes: Record<string, { sig: string | null }> };
  const [hash] = Object.keys(kept.passes);
  assert.ok(hash && kept.passes[hash]?.sig, 'the new device used its pass');
  kept.passes[hash]!.sig = 'another key';
  y.map.set(`${PREFIX}lock`, JSON.stringify(kept));
  const lx = lockAt(x);
  const ly = lockAt(y);
  const sx = await lx.summary();
  assert.equal(await ly.adopt(sx.change, [], sx.passes, sx.dropped), true);
  const sy = await ly.summary();
  assert.deepEqual(sy.passes, []);
  assert.ok(hash in sy.dropped);
  assert.equal(await lx.adopt(sy.change, [], sy.passes, sy.dropped), true);
  assert.deepEqual((await lx.summary()).passes, []);
  // Both refuse it from here on, whatever the other still sends.
  assert.equal(await ly.adopt(sx.change, [], sx.passes, {}), false);
  assert.deepEqual((await ly.summary()).passes, []);
});

test('an unlocked computer that hears of an unlock moves its count, so the lock before it does not take later', async (t) => {
  const { a, kv } = await account(t);
  await a.sync.lockStore();
  const l = lockAt(kv);
  const { change: onChange } = await l.summary();
  const files = await l.files();
  await a.sync.unlockStore();
  const { change: offChange } = await lockAt(kv).summary();
  const fresh = lockAt(memoryKv());
  assert.equal(await fresh.adopt(offChange, [], []), true);
  assert.equal((await fresh.summary()).n, 2);
  assert.equal(await fresh.adopt(onChange, files, []), false);
  assert.equal(await fresh.locked(), false);
});

test('a device cannot hand back a dropped pass with join', async (t) => {
  const { a, kv, paired } = await account(t);
  await a.sync.lockStore();
  const f = await paired('New phone');
  await f.sync.pull();
  const x = memoryKv(new Map(kv.map));
  const y = memoryKv(new Map(kv.map));
  const kept = JSON.parse(y.map.get(`${PREFIX}lock`) ?? '{}') as { passes: Record<string, { sig: string | null }> };
  const [hash] = Object.keys(kept.passes);
  kept.passes[hash!]!.sig = 'another key';
  y.map.set(`${PREFIX}lock`, JSON.stringify(kept));
  const sx = await lockAt(x).summary();
  const ly = lockAt(y);
  assert.equal(await ly.adopt(sx.change, [], sx.passes, sx.dropped), true);
  assert.deepEqual(await ly.run({ do: 'join', pass: sx.passes[0]!.pass }, 'ab'.repeat(32), 'none', false), { taken: false });
  assert.deepEqual((await ly.summary()).passes, []);
});

test('a home computer serves a join pass a day from when it takes it, and a partner keeps that end', async (t) => {
  const { a, kv, paired } = await account(t);
  await a.sync.lockStore();
  const before = Date.now();
  const f = await paired('New phone');
  await f.sync.pull();
  const { passes } = await lockAt(kv).summary();
  assert.equal(passes.length, 1);
  const { pass, until } = passes[0]!;
  assert.ok(pass.until > Date.now() + 86_400_000, 'signed further ahead than it serves');
  assert.ok(pass.until <= Date.now() + 2 * 86_400_000, 'signed two days ahead at most');
  assert.ok(until >= before + 86_400_000 && until <= Date.now() + 86_400_000);

  // A partner that hears of the pass later serves it to the same end, not a day from when it heard.
  const other = memoryKv(new Map(kv.map));
  const kept = JSON.parse(other.map.get(`${PREFIX}lock`) ?? '{}') as { passes: Record<string, unknown> };
  kept.passes = {};
  other.map.set(`${PREFIX}lock`, JSON.stringify(kept));
  const later = homeLockOf(other, PREFIX, () => Date.now() + 3_600_000);
  const sx = await lockAt(kv).summary();
  assert.equal(await later.adopt(sx.change, [], sx.passes, sx.dropped), true);
  assert.equal((await later.summary()).passes[0]?.until, until);
});

test('a join pass sent again after its day is not served a second day', async (t) => {
  const { a, kv, paired } = await account(t);
  await a.sync.lockStore();
  const f = await paired('New phone');
  await f.sync.pull();
  const { pass } = (await lockAt(kv).summary()).passes[0]!;
  const hash = pass.hash;
  const asker = 'ab'.repeat(32);
  const dayOn = homeLockOf(kv, PREFIX, () => Date.now() + 86_400_000 + 60_000);
  assert.deepEqual((await dayOn.summary()).passes, [], 'its day is over');
  assert.deepEqual(await dayOn.run({ do: 'join', pass }, asker, 'none', false), { taken: true });
  const k = JSON.parse(kv.map.get(`${PREFIX}lock`) ?? '{}') as { passes: Record<string, { until: number }> };
  assert.ok((k.passes[hash]?.until ?? 0) <= Date.now() + 86_400_000, 'taken again, it keeps the end of its first day');
  assert.deepEqual((await dayOn.summary()).passes, []);

  // A partner that took the same pass later, still in its day, does not hand this computer a second day either.
  const other = memoryKv(new Map(kv.map));
  const kept = JSON.parse(other.map.get(`${PREFIX}lock`) ?? '{}') as { passes: Record<string, unknown> };
  kept.passes = {};
  other.map.set(`${PREFIX}lock`, JSON.stringify(kept));
  const later = homeLockOf(other, PREFIX, () => Date.now() + 3_600_000);
  assert.deepEqual(await later.run({ do: 'join', pass }, asker, 'none', false), { taken: true });
  const theirs = await homeLockOf(other, PREFIX, () => Date.now() + 86_400_000 + 60_000).summary();
  assert.equal(theirs.passes.length, 1);
  await dayOn.adopt(theirs.change, [], theirs.passes, theirs.dropped);
  assert.deepEqual((await dayOn.summary()).passes, []);
});
