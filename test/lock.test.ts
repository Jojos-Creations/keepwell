/** The store lock: what a store keeps of a membership, and which sign-ins it then takes for members. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';
import { b64url, fields } from '../src/bytes.js';
import { importSigningKey, newSigningKey, signAsDevice } from '../src/deviceSign.js';
import { LOCK_FILE_BYTES, LOCK_JOIN_MS, LOCK_JOIN_SERVES_MS, LOCK_SHELF_FILES, type LockShelf, checkLockJoinPass, checkLockJoining, checkLockProof, checkLockRelease, lockAdmits, lockJoinPass, lockJoinSecret, lockJoining, lockOffer, lockOn, lockProof, lockRelease, lockState } from '../src/lock.js';

const DAY = 86_400_000;
const memoryKv = () => {
  const map = new Map<string, string>();
  return { map, get: async (k: string) => map.get(k), set: async (k: string, v: string) => void map.set(k, v) } satisfies SyncKv & { map: Map<string, string> };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
type Memory = ReturnType<typeof memorySyncProvider>;

async function device(provider: SyncProvider, clock: { t: number }) {
  const keyStore = memoryKeyStore();
  const sync = createSync({ provider, kv: memoryKv(), keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return { sync, keyStore, id: '' };
}
type Device = Awaited<ReturnType<typeof device>>;

/** Devices a to e paired on one account: a the founder, b an admin, c a sub-admin, d basic, e paired and no member. */
async function account() {
  const provider = memorySyncProvider();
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
  const { founderCode } = await a.sync.foundMembership();
  await a.sync.admitMember(all.b.id, 'admin');
  await all.b.sync.admitMember(all.c.id, 'sub-admin');
  await all.c.sync.admitMember(all.d.id, 'basic');
  return { provider, clock, code: founderCode, ...all };
}

/** A store's copy in memory, with the files and the remembered text open to the test. */
function shelfOf(clock: { t: number }) {
  const files = new Map<string, string>();
  const kept = { text: undefined as string | undefined };
  const shelf: LockShelf = {
    list: async () => [...files.keys()].map((name) => ({ name })),
    read: async (name) => files.get(name) ?? null,
    put: async (name, text) => void files.set(name, text),
    drop: async (name) => void files.delete(name),
    load: async () => kept.text,
    save: async (text) => void (kept.text = text),
    now: () => clock.t,
  };
  return { shelf, files, kept };
}
const text = (p: Memory, name: string) => Buffer.from(p.files.get(name)!.bytes).toString();
const json = (p: Memory, name: string) => JSON.parse(text(p, name));
/** Every membership file in the account folder, as a device would offer them. */
const memberFiles = (p: Memory) => [...p.files.keys()].filter((name) => name.startsWith('members/')).map((name) => ({ name, text: text(p, name) }));
const signerOf = async (p: Memory, x: Device) => importSigningKey((await x.keyStore.get(`sign:${x.id}`))!, json(p, `devices/${x.id}.json`).sig);
const signAs = (p: Memory, x: Device) => async (data: Uint8Array) => signAsDevice(await signerOf(p, x), data);
/** Locks a shelf as an account's founder does: the first files a store keeps come with the founder's proof. */
const lockAs = async (shelf: LockShelf, p: Memory, founder: Device, files = memberFiles(p)) => {
  const group = json(p, 'members/founder.json').group as string;
  const state = await lockOn(shelf, files, await lockProof(signAs(p, founder), group, founder.id, 'locking'), 'locking');
  if (typeof state === 'string') throw new Error(`the shelf did not lock: ${state}`);
  return { state, kept: (await shelf.list()).map((f) => f.name) };
};
const rolesIn = (state: { members: Readonly<Record<string, { role: string }>> }, ...of: Device[]) => of.map((d) => state.members[d.id]?.role);

test('a store offered the membership keeps what checks and knows every member by role', async () => {
  const { provider, clock, a, b, c, d, e } = await account();
  const { shelf, files } = shelfOf(clock);
  assert.deepEqual(await lockState(shelf), { group: null, members: {} }, 'nothing offered, nothing locked');
  assert.deepEqual(await lockOffer(shelf, memberFiles(provider)), { kept: [], state: { group: null, members: {} } }, 'an offer does not lock a store');
  assert.equal(files.size, 0);

  const offered = memberFiles(provider);
  const { kept, state } = await lockAs(shelf, provider, a, offered);
  assert.deepEqual(kept.sort(), offered.map((f) => f.name).sort());
  assert.equal(state.group, json(provider, 'members/founder.json').group);
  assert.deepEqual(rolesIn(state, a, b, c, d, e), ['founder', 'admin', 'sub-admin', 'basic', undefined]);
  assert.equal(state.members[d.id]?.sig, json(provider, `devices/${d.id}.json`).sig);
  assert.equal(files.size, offered.length);
  assert.deepEqual(await lockState(shelf), state, 'the same read from the copy alone');
  assert.deepEqual((await lockOffer(shelf, offered)).kept, [], 'offered again, nothing is new');
});

test('files are kept whatever order one offer lists them in, and a record waits for its signer across offers', async () => {
  const { provider, clock, a, b, c, d } = await account();
  const all = memberFiles(provider);
  const one = shelfOf(clock);
  assert.deepEqual(rolesIn((await lockAs(one.shelf, provider, a, [...all].reverse())).state, a, b, c, d), ['founder', 'admin', 'sub-admin', 'basic']);

  const two = shelfOf(clock);
  const founder = all.filter((f) => f.name === 'members/founder.json');
  const ofC = all.filter((f) => f.name.startsWith(`members/device-${c.id}.`));
  await lockAs(two.shelf, provider, a, founder);
  assert.deepEqual((await lockOffer(two.shelf, ofC)).kept, [], 'signed by b, whom the store has not been shown');
  assert.equal(two.files.size, 1);
  const { state } = await lockOffer(two.shelf, all);
  assert.deepEqual(rolesIn(state, a, b, c, d), ['founder', 'admin', 'sub-admin', 'basic']);
});

test('a store keeps nothing that does not check, whoever offers it', async () => {
  const { provider, clock, a, b, d, e } = await account();
  const { shelf, files } = shelfOf(clock);
  await lockAs(shelf, provider, a);
  const before = new Map(files);
  const group = json(provider, 'members/founder.json').group as string;
  const now = clock.t;
  const record = async (by: Device, target: Device, role: string, as: Device, version = now + 5) => {
    const r = { group, deviceId: target.id, sig: json(provider, `devices/${target.id}.json`).sig as string, name: 'x', role, by: by.id, version, joinedAt: now, issuedAt: now, validUntil: now + 90 * DAY };
    const signature = b64url(await signAsDevice(await signerOf(provider, as), fields('member', 1, r.group, r.deviceId, r.sig, r.name, r.role, r.by, r.version, r.joinedAt, r.issuedAt, r.validUntil)));
    return { name: `members/device-${target.id}.${by.id}.json`, text: JSON.stringify({ format: 1, ...r, signature }) };
  };
  const junk = [
    await record(d, e, 'basic', d), // a basic member admits nobody
    await record(a, e, 'admin', d), // the founder's name, a basic member's key
    await record(d, d, 'admin', d), // itself, raised
    { name: `members/device-${e.id}.${a.id}.json`, text: '{"format":1}' },
    { name: 'members/ask-x.json', text: '{}' },
    { name: 'members/policy.x.json', text: '{}' },
    { name: 'devices/x.json', text: '{}' },
    { name: `members/device-${e.id}.${b.id}.json`, text: (await record(b, e, 'basic', b)).text + ' '.repeat(LOCK_FILE_BYTES) },
  ];
  const { kept, state } = await lockOffer(shelf, junk);
  assert.deepEqual(kept, []);
  assert.deepEqual(files, before);
  assert.equal(state.members[e.id], undefined);
  assert.equal(state.members[a.id]?.role, 'founder');

  // An admin's lesser record for the founder checks, as it does on a device, and like there it changes nothing.
  const lesser = await record(b, a, 'basic', b);
  const withLesser = await lockOffer(shelf, [lesser]);
  assert.deepEqual(withLesser.kept, [lesser.name]);
  assert.equal(withLesser.state.members[a.id]?.role, 'founder');

  // The same admission, signed by one who may: kept.
  const good = await record(b, e, 'basic', b);
  assert.deepEqual((await lockOffer(shelf, [good])).kept, [good.name]);
  // An earlier version of a kept record does not come back over it, and a later one does.
  const earlier = await record(b, e, 'sub-admin', b, now + 1);
  assert.deepEqual((await lockOffer(shelf, [earlier])).kept, []);
  assert.equal((await lockState(shelf)).members[e.id]?.role, 'basic');
  const later = await record(b, e, 'sub-admin', b, now + 9);
  assert.equal((await lockOffer(shelf, [earlier, later, good])).state.members[e.id]?.role, 'sub-admin');
});

test('the first founder a store is shown is its founder, and it moves only on the founder code', async () => {
  const { provider, clock, a, b, c, d, code } = await account();
  const { shelf, files } = shelfOf(clock);
  await lockAs(shelf, provider, a);

  // Another founder, well formed and signed by its own key: not this membership's.
  const other = memorySyncProvider();
  const stranger = await device(other, clock);
  await stranger.sync.setUpAccountKey('Stranger');
  await stranger.sync.foundMembership();
  const { kept, state } = await lockOffer(shelf, memberFiles(other));
  assert.deepEqual(kept, []);
  assert.equal(state.members[a.id]?.role, 'founder');

  // b takes the founder's place with the code. The store follows, and keeps what b signed again in its own name.
  clock.t += 1000;
  await b.sync.becomeFounder(code);
  const moved = await lockOffer(shelf, memberFiles(provider));
  assert.equal(moved.state.members[b.id]?.role, 'founder');
  assert.equal(moved.state.members[a.id], undefined, 'the earlier founder has no record');
  assert.deepEqual(rolesIn(moved.state, c, d), ['sub-admin', 'basic']);
  assert.equal(files.has('members/founder.json'), true);

  // The earlier founder's record, offered again, does not move the store back.
  const again = await lockOffer(shelf, [{ name: 'members/founder.json', text: JSON.stringify({ ...json(provider, 'members/founder.json'), n: 0 }) }]);
  assert.deepEqual(again.kept, []);
  assert.equal(again.state.members[b.id]?.role, 'founder');
});

test('a removal refuses the member at once and for good, though the copy is rolled back', async () => {
  const { provider, clock, a, b, c, d } = await account();
  const { shelf, files } = shelfOf(clock);
  await lockAs(shelf, provider, a);
  const before = new Map(files);
  assert.equal(lockAdmits(await lockState(shelf), d.id, clock.t), true);

  clock.t += 1000;
  await b.sync.removeMember(c.id);
  const { state } = await lockOffer(shelf, memberFiles(provider));
  assert.equal(lockAdmits(state, c.id, clock.t), false);
  assert.deepEqual(rolesIn(state, a, b, c, d), ['founder', 'admin', undefined, 'basic'], 'd was admitted by c, and b signed for it again');
  assert.equal([...files.keys()].some((name) => name.startsWith(`members/device-${c.id}.`)), false, 'the removed record is dropped from the copy');

  // The copy's files as they were before the removal, with the removal gone: the store still remembers it.
  files.clear();
  for (const [name, body] of before) files.set(name, body);
  assert.equal((await lockState(shelf)).members[c.id], undefined);
  assert.equal((await lockOffer(shelf, [...before].map(([name, body]) => ({ name, text: body })))).state.members[c.id], undefined);
});

test('a member whose time has run out is refused until a renewed record is offered, the founder included', async () => {
  const { provider, clock, a, d } = await account();
  const { shelf } = shelfOf(clock);
  await lockAs(shelf, provider, a);
  clock.t += 91 * DAY;
  const lapsed = await lockState(shelf);
  assert.equal(lockAdmits(lapsed, a.id, clock.t), false);
  assert.equal(lockAdmits(lapsed, d.id, clock.t), false);
  assert.equal(await checkLockProof(lapsed, await lockProof(signAs(provider, a), lapsed.group!, a.id, 'token'), 'token', clock.t), null);

  // The founder signs its own record again, lapsed or not, and any sign-in may offer it.
  assert.deepEqual(await a.sync.renewMembers(), [a.id]);
  const { kept, state } = await lockOffer(shelf, memberFiles(provider));
  assert.deepEqual(kept, ['members/founder.json']);
  assert.equal(lockAdmits(state, a.id, clock.t), true);
  assert.equal(lockAdmits(state, d.id, clock.t), false, 'the others wait to be admitted again');
});

test('a proof is one member\'s signature over one access token', async () => {
  const { provider, clock, a, d, e } = await account();
  const { shelf } = shelfOf(clock);
  const { state } = await lockAs(shelf, provider, a);
  const group = state.group!;
  const proof = await lockProof(signAs(provider, d), group, d.id, 'token-1');
  assert.deepEqual(await checkLockProof(state, proof, 'token-1', clock.t), { deviceId: d.id, role: 'basic' });
  assert.equal(await checkLockProof(state, proof, 'token-2', clock.t), null, 'another sign-in cannot reuse it');
  assert.equal(await checkLockProof(state, { ...proof, deviceId: a.id }, 'token-1', clock.t), null, 'nor name another member');
  assert.equal(await checkLockProof(state, await lockProof(signAs(provider, e), group, e.id, 'token-1'), 'token-1', clock.t), null, 'paired, not a member');
  assert.equal(await checkLockProof(state, await lockProof(signAs(provider, e), group, d.id, 'token-1'), 'token-1', clock.t), null, 'a member named, another key');
  assert.equal(await checkLockProof(state, await lockProof(signAs(provider, d), 'f'.repeat(32), d.id, 'token-1'), 'token-1', clock.t), null, 'another membership');
  assert.equal(await checkLockProof(state, proof, 'token-1', state.members[d.id]!.validUntil + 1), null, 'its time has run out');
  for (const bad of [null, undefined, 'x', {}, { deviceId: d.id }, { deviceId: d.id, signature: 7 }, { deviceId: '__proto__', signature: proof.signature }, { deviceId: d.id, signature: '!!' }]) assert.equal(await checkLockProof(state, bad, 'token-1', clock.t), null);
  assert.equal(await checkLockProof({ group: null, members: {} }, proof, 'token-1', clock.t), null, 'no lock, no proof');
});

test('a join pass signed up to seven days ahead lets one newly paired device in for a day at most, on the word of a sub-admin or above', async () => {
  const { provider, clock, a, b, c, d } = await account();
  const { shelf } = shelfOf(clock);
  const { state } = await lockAs(shelf, provider, a);
  const group = state.group!;
  const { secret, hash } = await lockJoinSecret(new Uint8Array(32).fill(7));
  assert.notEqual((await lockJoinSecret(new Uint8Array(32).fill(8))).hash, hash);
  const until = clock.t + LOCK_JOIN_MS;

  const pass = await lockJoinPass(signAs(provider, c), group, c.id, hash, until);
  assert.deepEqual(await checkLockJoinPass(state, pass, clock.t), { hash, until: clock.t + LOCK_JOIN_SERVES_MS, by: c.id });
  const short = clock.t + 3_600_000;
  assert.deepEqual(await checkLockJoinPass(state, await lockJoinPass(signAs(provider, c), group, c.id, hash, short), clock.t), { hash, until: short, by: c.id }, 'a pass that ends sooner keeps its end');
  assert.equal(await checkLockJoinPass(state, await lockJoinPass(signAs(provider, d), group, d.id, hash, until), clock.t), null, 'a basic member lets nobody in');
  assert.equal(await checkLockJoinPass(state, await lockJoinPass(signAs(provider, d), group, c.id, hash, until), clock.t), null, 'nor in a sub-admin\'s name');
  assert.equal(await checkLockJoinPass(state, await lockJoinPass(signAs(provider, b), group, b.id, hash, until + 1), clock.t), null, 'longer than seven days');
  assert.equal(await checkLockJoinPass(state, { ...pass, until: until - 1 }, clock.t), null, 'the end is signed');
  assert.equal(await checkLockJoinPass(state, { ...pass, hash: 'A'.repeat(64) }, clock.t), null);
  assert.equal(await checkLockJoinPass(state, pass, until), null, 'ended');
  assert.equal(await checkLockJoinPass(state, pass, state.members[c.id]!.validUntil + 1), null, 'its signer has lapsed');

  // The new device has a signing key and no record yet.
  const fresh = await newSigningKey();
  const sign = (data: Uint8Array) => signAsDevice(fresh.privateKey, data);
  const joining = await lockJoining(sign, group, secret, fresh.sig, 'token-1');
  assert.deepEqual(await checkLockJoining(state, joining, 'token-1'), { hash, sig: fresh.sig });
  assert.equal(await checkLockJoining(state, joining, 'token-2'), null);
  const thief = await newSigningKey();
  assert.equal(await checkLockJoining(state, { ...joining, sig: thief.sig }, 'token-1'), null, 'the secret alone, under another key');
  for (const bad of [null, {}, { secret, sig: fresh.sig }, { secret: '!!', sig: fresh.sig, signature: joining.signature }]) assert.equal(await checkLockJoining(state, bad, 'token-1'), null);
});

test('only the founder releases the lock, and only with the sign-in it signed for', async () => {
  const { provider, clock, a, b } = await account();
  const { shelf } = shelfOf(clock);
  const { state } = await lockAs(shelf, provider, a);
  const group = state.group!;
  const release = await lockRelease(signAs(provider, a), group, a.id, 'token-1');
  assert.equal(await checkLockRelease(state, release, 'token-1', clock.t), true);
  assert.equal(await checkLockRelease(state, release, 'token-2', clock.t), false);
  assert.equal(await checkLockRelease(state, await lockRelease(signAs(provider, b), group, b.id, 'token-1'), 'token-1', clock.t), false, 'an admin');
  assert.equal(await checkLockRelease(state, await lockRelease(signAs(provider, b), group, a.id, 'token-1'), 'token-1', clock.t), false);
  // A proof is not a release: the two are signed over different words.
  assert.equal(await checkLockRelease(state, await lockProof(signAs(provider, a), group, a.id, 'token-1'), 'token-1', clock.t), false);
});

test('only the founder locks an account, and an account is locked once', async () => {
  const { provider, clock, a, b } = await account();
  const { shelf, files, kept } = shelfOf(clock);
  const all = memberFiles(provider);
  const group = json(provider, 'members/founder.json').group as string;
  const byAdmin = await lockProof(signAs(provider, b), group, b.id, 'token-1');
  assert.equal(await lockOn(shelf, all, byAdmin, 'token-1'), 'not-founder');
  const byFounder = await lockProof(signAs(provider, a), group, a.id, 'token-1');
  assert.equal(await lockOn(shelf, all, byFounder, 'token-2'), 'not-founder', 'a proof for another sign-in');
  assert.equal(await lockOn(shelf, all.filter((f) => f.name !== 'members/founder.json'), byFounder, 'token-1'), 'not-founder');
  assert.equal(files.size, 0);
  assert.equal(kept.text, undefined, 'a refused lock leaves the store knowing nothing');

  const state = await lockOn(shelf, all, byFounder, 'token-1');
  assert.notEqual(typeof state, 'string');
  assert.deepEqual(state, await lockState(shelf));
  assert.equal(files.size, all.length);
  assert.equal(await lockOn(shelf, all, byFounder, 'token-1'), 'locked');
});

const removalFile = async (p: Memory, signer: Device, group: string, deviceId: string, below: number, under: string, n: number) => {
  const u = { group, deviceId, below, under, by: signer.id, n };
  const signature = b64url(await signAsDevice(await signerOf(p, signer), fields('member removed', 1, u.group, u.deviceId, u.below, u.under, u.by, u.n)));
  return { name: `members/removed-${signer.id}-${n}.json`, text: JSON.stringify({ format: 1, ...u, signature }) };
};
const recordFor = async (p: Memory, by: Device, deviceId: string, sig: string, role: string, version: number, now: number, group: string) => {
  const r = { group, deviceId, sig, name: 'x', role, by: by.id, version, joinedAt: now, issuedAt: now, validUntil: now + 90 * DAY };
  const signature = b64url(await signAsDevice(await signerOf(p, by), fields('member', 1, r.group, r.deviceId, r.sig, r.name, r.role, r.by, r.version, r.joinedAt, r.issuedAt, r.validUntil)));
  return { name: `members/device-${deviceId}.${by.id}.json`, text: JSON.stringify({ format: 1, ...r, signature }) };
};

test('a stranger cannot lock a store by offering it a membership of their own', async () => {
  const { provider, clock, a } = await account();
  const other = memorySyncProvider();
  const stranger = await device(other, clock);
  await stranger.sync.setUpAccountKey('Stranger');
  await stranger.sync.foundMembership();
  const { shelf, files, kept } = shelfOf(clock);
  assert.deepEqual(await lockOffer(shelf, memberFiles(other)), { kept: [], state: { group: null, members: {} } });
  assert.equal(files.size, 0);
  assert.equal(kept.text, undefined);
  assert.equal((await lockAs(shelf, provider, a)).state.members[a.id]?.role, 'founder');
});

test('a device id that names something every object has is a member, and a removed one, like any other', async () => {
  const { provider, clock, a, c } = await account();
  const { shelf, files } = shelfOf(clock);
  const { state } = await lockAs(shelf, provider, a);
  const group = state.group as string;
  for (const [at, id] of ['__proto__', 'constructor'].entries()) {
    const key = await newSigningKey();
    const record = await recordFor(provider, c, id, key.sig, 'basic', clock.t + 5, clock.t, group);
    assert.equal(Object.hasOwn((await lockOffer(shelf, [record])).state.members, id), true, id);
    const before = new Map(files);
    const removal = await removalFile(provider, c, group, id, clock.t + 100, 'sub-admin', 900 + at);
    const removed = await lockOffer(shelf, [removal]);
    assert.deepEqual(removed.kept, [removal.name], id);
    assert.equal(Object.hasOwn(removed.state.members, id), false, id);
    // Nothing leaks onto what every object and array inherits from, where it would reach every other account.
    assert.equal(({} as Record<string, unknown>)[0], undefined, id);
    assert.equal(([] as unknown[])[0], undefined, id);
    assert.equal((Object as unknown as Record<string, unknown>)[0], undefined, id);
    // The copy put back as it was before the removal: the store remembers, as for any other device.
    files.clear();
    for (const [name, body] of before) files.set(name, body);
    assert.equal(Object.hasOwn((await lockState(shelf)).members, id), false, `${id} stays removed`);
    assert.deepEqual((await lockOffer(shelf, [record])).kept, [], `${id} is not taken back`);
  }
});

test('of two records offered at one new path the later version is kept, wherever it is listed', async () => {
  const { provider, clock, a, b, e } = await account();
  const { shelf, files } = shelfOf(clock);
  const { state } = await lockAs(shelf, provider, a);
  const sig = json(provider, `devices/${e.id}.json`).sig as string;
  const later = await recordFor(provider, b, e.id, sig, 'sub-admin', clock.t + 9, clock.t, state.group as string);
  const earlier = await recordFor(provider, b, e.id, sig, 'basic', clock.t + 5, clock.t, state.group as string);
  assert.equal((await lockOffer(shelf, [later, earlier])).state.members[e.id]?.role, 'sub-admin');
  assert.equal(files.get(later.name), later.text);
});

test('an offered removal is kept in the copy, once', async () => {
  const { provider, clock, a, b, d } = await account();
  const { shelf, files } = shelfOf(clock);
  const { state } = await lockAs(shelf, provider, a);
  const removal = await removalFile(provider, b, state.group as string, d.id, clock.t + 100, 'admin', 77);
  const first = await lockOffer(shelf, [removal, { ...removal }]);
  assert.deepEqual(first.kept, [removal.name]);
  assert.equal(first.state.members[d.id], undefined);
  assert.equal(files.get(removal.name), removal.text);
  assert.deepEqual((await lockOffer(shelf, [removal])).kept, []);
});

test('an offer that is not a list of files keeps nothing and does not throw', async () => {
  const { provider, clock, a } = await account();
  const { shelf, files } = shelfOf(clock);
  await lockAs(shelf, provider, a);
  const size = files.size;
  for (const bad of [null, undefined, 5, 'x', {}, [null, 5, [], { name: 5, text: 'x' }, { name: 'members/founder.json', text: null }, { name: 'members/founder.json', text: '{"format":1,"__proto__":{"x":1}}' }, { name: 'members/founder.json', text: '[]' }, { name: 'members/founder.json', text: 'null' }]]) {
    assert.deepEqual((await lockOffer(shelf, bad as never)).kept, []);
  }
  assert.equal(files.size, size);
  const empty = shelfOf(clock);
  assert.equal(await lockOn(empty.shelf, null as never, null, 't'), 'not-founder');
  assert.equal(empty.files.size, 0);
});

test('a full copy takes no file at a new path, and still takes a later version at a path it holds', async () => {
  const { provider, clock, a, b, e } = await account();
  const { shelf, files } = shelfOf(clock);
  const { state } = await lockAs(shelf, provider, a);
  const sig = json(provider, `devices/${e.id}.json`).sig as string;
  const held = await recordFor(provider, b, e.id, sig, 'basic', clock.t + 5, clock.t, state.group as string);
  assert.deepEqual((await lockOffer(shelf, [held])).kept, [held.name]);
  const real = new Map(files);
  const fill = () => {
    for (let i = 0; files.size < LOCK_SHELF_FILES; i++) files.set(`members/device-filler${i}.x.json`, '{}');
  };
  fill();
  const removal = await removalFile(provider, b, state.group as string, e.id, clock.t + 1, 'admin', 5);
  assert.deepEqual((await lockOffer(shelf, [removal])).kept, [], 'no room at a new path');
  assert.deepEqual([...files.keys()].sort(), [...real.keys()].sort(), 'what does not check is dropped, and what checks stays');
  fill();
  const newer = await recordFor(provider, b, e.id, sig, 'sub-admin', clock.t + 9, clock.t, state.group as string);
  assert.deepEqual((await lockOffer(shelf, [newer])).kept, [newer.name]);
  assert.equal(files.get(newer.name), newer.text);
});
