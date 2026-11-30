/** The policy: one statement signed by an admin or the founder, and what a device refuses to take as one. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';
import { b64url, fields } from '../src/bytes.js';
import { readFileSync } from 'node:fs';
import { importSigningKey, signAsDevice, verifyDeviceSignature } from '../src/deviceSign.js';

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
  const { founderCode } = await a.sync.foundMembership();
  await a.sync.admitMember(all.b.id, 'basic');
  await a.sync.admitMember(all.c.id, 'sub-admin');
  await a.sync.admitMember(all.d.id, 'admin');
  // Each member publishes the public key area keys are sealed to.
  for (const d of [all.a, all.b, all.c, all.d]) await d.sync.syncAreas();
  clock.t += 1000;
  return { provider, clock, founderCode, ...all };
}
const groupOf = (p: Memory): string => json(p, 'members/founder.json').group;
const signerOf = async (p: Memory, x: Device) => importSigningKey((await x.keyStore.get(`sign:${x.id}`))!, json(p, `devices/${x.id}.json`).sig);
const DEFAULTS = { memberDays: 90, placement: { on: 'every-device' }, areas: {}, version: 0, setBy: undefined };
/** A policy signed by `by` with its real key (or `as`'s) and put at the path that names `by`. */
const plant = async (p: Memory, by: Device, version: number, body: unknown, over: { group?: string; as?: Device; at?: Device } = {}) => {
  const r = { group: over.group ?? groupOf(p), version, by: by.id, policy: typeof body === 'string' ? body : JSON.stringify(body) };
  const signature = b64url(await signAsDevice(await signerOf(p, over.as ?? by), fields('policy', 1, r.group, r.version, r.by, r.policy)));
  await put(p, `members/policy.${(over.at ?? by).id}.json`, JSON.stringify({ format: 1, ...r, signature }));
};
const LOOSE = { memberDays: 366, placement: { on: 'spread', copies: 1 }, areas: {} };

test('an account has the default policy until an admin or the founder sets one, and every device then reads it', async () => {
  const provider = memorySyncProvider();
  const lone = await device(provider, { t: 1_767_225_600_000 });
  await lone.sync.setUpAccountKey('Mac');
  assert.deepEqual(await lone.sync.policy(), DEFAULTS);
  await assert.rejects(lone.sync.setPolicy({ memberDays: 30 }), refused('not-member'));

  const { clock, a, b, c, d, e } = await account();
  assert.deepEqual(await b.sync.policy(), DEFAULTS);
  for (const x of [b, c, e]) await assert.rejects(x.sync.setPolicy({ memberDays: 30 }), refused('not-member'));
  const set = await a.sync.setPolicy({ memberDays: 30, areas: { photos: { on: 'spread', copies: 2 } } });
  assert.deepEqual(set, { memberDays: 30, placement: { on: 'every-device' }, areas: { photos: { on: 'spread', copies: 2 } }, version: clock.t, setBy: a.id });
  for (const x of [b, c, d, e]) assert.deepEqual(await x.sync.policy(), set);
  // A part left out stays; an admin changes it too, with a higher number.
  const next = await d.sync.setPolicy({ placement: { on: 'spread', copies: 3 } });
  assert.deepEqual(next, { memberDays: 30, placement: { on: 'spread', copies: 3 }, areas: { photos: { on: 'spread', copies: 2 } }, version: clock.t + 1, setBy: d.id });
  assert.deepEqual(await b.sync.policy(), next);
  for (const bad of [{ memberDays: 0 }, { memberDays: 367 }, { memberDays: 1.5 }, { placement: { on: 'spread', copies: 0 } }, { placement: { on: 'spread', copies: 17 } }, { placement: { on: 'nowhere' } }, { areas: { 'Not A Name': { on: 'every-device' } } }]) await assert.rejects(a.sync.setPolicy(bad as never), TypeError);
  assert.deepEqual(await b.sync.policy(), next);
});

test('a membership signed with no time named lasts as long as the policy says', async () => {
  const { clock, a, b, c, d } = await account();
  await a.sync.setPolicy({ memberDays: 30 });
  clock.t += 1000;
  await a.sync.admitMember(b.id, 'basic');
  await a.sync.admitMember(c.id, 'sub-admin', { validDays: 10 });
  const until = async (x: Device) => (await a.sync.members()).members.find((m) => m.deviceId === x.id)!.validUntil;
  assert.equal(await until(b), clock.t + 30 * DAY);
  assert.equal(await until(c), clock.t + 10 * DAY);
  assert.equal(await until(d), clock.t - 2000 + 90 * DAY, 'signed before the policy');
});

test('the policy\'s time reaches a renewal, a device let in with a role by a code or an invite, and a founder taking over', async () => {
  const { provider, clock, founderCode, a, b, e } = await account();
  await a.sync.setPolicy({ memberDays: 12 });
  const until = async (id: string) => (await a.sync.members()).members.find((m) => m.deviceId === id)?.validUntil;
  const idOf = async (x: Device) => (await x.sync.devices()).find((y) => y.thisDevice)!.deviceId;

  clock.t += 1000;
  const f = await device(provider, clock);
  const { code } = await f.sync.requestPairing('F');
  await a.sync.approvePairing(code, { admit: 'basic' });
  await f.sync.checkPairing();
  assert.deepEqual(await a.sync.renewMembers(), [await idOf(f)]);
  assert.equal(await until(await idOf(f)), clock.t + 12 * DAY);

  clock.t += 1000;
  const g = await device(provider, clock);
  const invite = await a.sync.startInvite('ABCDEFGHJK', { admit: 'basic' });
  await g.sync.requestPairing('G', { invite: invite.code });
  assert.notEqual(await a.sync.checkInvite(), 'waiting');
  await g.sync.checkPairing();
  assert.deepEqual(await a.sync.renewMembers(), [await idOf(g)]);
  assert.equal(await until(await idOf(g)), clock.t + 12 * DAY);

  // b was admitted for 90 days before the policy, and asks in the second half of them.
  clock.t += 50 * DAY;
  await b.sync.renewMembers();
  assert.deepEqual(await a.sync.renewMembers(), [a.id, b.id]);
  assert.equal(await until(b.id), clock.t + 12 * DAY);
  assert.equal(await until(a.id), clock.t + 12 * DAY);

  clock.t += 1000;
  await e.sync.becomeFounder(founderCode);
  assert.equal((await e.sync.members()).members.find((m) => m.deviceId === e.id)?.validUntil, clock.t + 12 * DAY);
});

test('a policy counts only signed by an admin or the founder, in this membership, with values a device knows', async () => {
  const { provider, clock, a, b, c, d } = await account();
  const real = await a.sync.setPolicy({ memberDays: 30 });
  for (const x of [b, c]) await plant(provider, x, clock.t + DAY, LOOSE);
  await plant(provider, d, clock.t + DAY, LOOSE, { as: c });
  assert.deepEqual(await b.sync.policy(), real);
  await plant(provider, d, clock.t + DAY, LOOSE, { group: 'another-group' });
  assert.deepEqual(await b.sync.policy(), real);
  await plant(provider, d, clock.t + 367 * DAY, LOOSE);
  assert.deepEqual(await b.sync.policy(), real, 'a number no clock explains');
  for (const body of ['junk', { ...LOOSE, placement: { on: 'the-moon' } }, { ...LOOSE, memberDays: 9999 }, { ...LOOSE, areas: { 'Bad Name': { on: 'every-device' } } }, { memberDays: 30 }, { ...LOOSE, areas: [] }, { ...LOOSE, mustFollow: 'something new' }, { ...LOOSE, placement: { on: 'every-device', copies: 3 } }, { ...LOOSE, placement: { on: 'spread', copies: 2, region: 'eu' } }, { ...LOOSE, areas: { photos: { on: 'every-device', onlyOn: 'wifi' } } }]) {
    await plant(provider, d, clock.t + DAY, body);
    assert.deepEqual(await b.sync.policy(), real);
  }
  // Nor the same values spelled another way, or a key given twice, which two parsers could read differently.
  for (const spelled of ['{"memberDays":400,"memberDays":366,"placement":{"on":"spread","copies":1},"areas":{}}', '{"placement":{"on":"spread","copies":1},"memberDays":366,"areas":{}}', '{"memberDays":366, "placement":{"on":"spread","copies":1},"areas":{}}', '{"memberDays":3.66e2,"placement":{"on":"spread","copies":1},"areas":{}}', '{"memberDays":366,"placement":{"on":"spread","copies":1},"areas":{"b":{"on":"every-device"},"a":{"on":"every-device"}}}']) {
    await plant(provider, d, clock.t + DAY, spelled);
    assert.deepEqual(await b.sync.policy(), real);
  }
  // Nor one at a path that names another signer, though the admin did sign it.
  await provider.remove('t', `members/policy.${d.id}.json`);
  await plant(provider, d, clock.t + DAY, LOOSE, { at: c });
  assert.deepEqual(await b.sync.policy(), real);
  await provider.remove('t', `members/policy.${c.id}.json`);
  // The signature is over the policy's exact bytes: the same values spelled another way do not carry it.
  await plant(provider, d, clock.t + DAY, LOOSE);
  const file = json(provider, `members/policy.${d.id}.json`);
  await put(provider, `members/policy.${d.id}.json`, JSON.stringify({ ...file, policy: JSON.stringify({ ...LOOSE, memberDays: 365 }) }));
  assert.deepEqual(await b.sync.policy(), real);
  await put(provider, `members/policy.${d.id}.json`, JSON.stringify({ ...file, version: file.version + 1 }));
  assert.deepEqual(await b.sync.policy(), real);
  // An admin's real policy with a later number does count.
  await put(provider, `members/policy.${d.id}.json`, JSON.stringify(file));
  assert.deepEqual(await b.sync.policy(), { ...LOOSE, version: clock.t + DAY, setBy: d.id });
});

test('the folder cannot put an earlier policy back, and an admin that read the later one puts it in the folder again', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.setPolicy({ memberDays: 366 });
  const early = Buffer.from(provider.files.get(`members/policy.${a.id}.json`)!.bytes).toString();
  clock.t += 1000;
  const later = await a.sync.setPolicy({ memberDays: 30 });
  for (const x of [b, d]) assert.deepEqual(await x.sync.policy(), later);
  await put(provider, `members/policy.${a.id}.json`, early);
  for (const x of [b, d]) assert.deepEqual(await x.sync.policy(), later);
  assert.equal((await c.sync.policy()).memberDays, 366, 'a device that had not read the later one takes what the folder shows');
  await provider.remove('t', `members/policy.${a.id}.json`);
  assert.deepEqual(await b.sync.policy(), later);
  // A basic member cannot put it back; the admin does, under its own name and a higher number.
  clock.t += 1000;
  await b.sync.syncAreas();
  assert.deepEqual(names(provider, /^members\/policy\./), []);
  await d.sync.syncAreas();
  assert.deepEqual(names(provider, /^members\/policy\./), [`members/policy.${d.id}.json`]);
  assert.deepEqual(await c.sync.policy(), { ...later, version: clock.t, setBy: d.id });
});

test('areas are spelled in code unit order by name, names that are numbers too, and a remembered policy spelled otherwise is dropped', async () => {
  const { provider, a, b } = await account();
  const every = { on: 'every-device' } as const;
  const set = await a.sync.setPolicy({ areas: { '9': every, '10': { on: 'spread', copies: 2 }, '01': every, b: every, a: every } });
  const file = json(provider, `members/policy.${a.id}.json`);
  assert.equal(file.policy, '{"memberDays":90,"placement":{"on":"every-device"},"areas":{"01":{"on":"every-device"},"10":{"on":"spread","copies":2},"9":{"on":"every-device"},"a":{"on":"every-device"},"b":{"on":"every-device"}}}');
  assert.deepEqual(await b.sync.policy(), set);
  assert.deepEqual(Object.keys(set.areas).sort(), ['01', '10', '9', 'a', 'b']);
  // What b remembers is respelled with another value and a later number; unsigned as memory is, it is not taken.
  const entry = [...b.kv.map.keys()].find((k) => b.kv.map.get(k)?.includes('"policy"'))!;
  b.kv.map.set(entry, JSON.stringify({ ...JSON.parse(b.kv.map.get(entry)!), version: set.version + DAY, policy: '{"memberDays":5, "placement":{"on":"every-device"},"areas":{}}' }));
  assert.deepEqual(await b.sync.policy(), set);
});

test('a policy numbered 0 is none, since 0 is how a device says the account has no policy', async () => {
  const { provider, b, d } = await account();
  await plant(provider, d, 0, LOOSE);
  assert.deepEqual(await b.sync.policy(), DEFAULTS);
  await plant(provider, d, 1, LOOSE);
  assert.deepEqual(await b.sync.policy(), { ...LOOSE, version: 1, setBy: d.id });
});

test('of two policies with one number every device ends on the lower signer\'s, whichever it read first', async () => {
  const { provider, clock, a, b, c, d } = await account();
  const [low, high] = a.id < d.id ? [a, d] : [d, a];
  const at = clock.t + 1000;
  await plant(provider, high, at, { ...LOOSE, memberDays: 200 });
  assert.equal((await b.sync.policy()).setBy, high.id);
  await plant(provider, low, at, { ...LOOSE, memberDays: 100 });
  for (const x of [b, c]) assert.deepEqual(await x.sync.policy(), { ...LOOSE, memberDays: 100, version: at, setBy: low.id });
  // And it does not move back when the lower one's file goes.
  await provider.remove('t', `members/policy.${low.id}.json`);
  assert.equal((await b.sync.policy()).setBy, low.id);
});

test('an admin that finds the policy in the folder signs nothing, and a policy remembered from another membership is not one', async () => {
  const { provider, clock, a, b, d } = await account();
  const set = await a.sync.setPolicy({ memberDays: 30 });
  clock.t += 1000;
  for (const x of [a, d, a, d]) await x.sync.syncAreas();
  assert.deepEqual(names(provider, /^members\/policy\./), [`members/policy.${a.id}.json`]);
  assert.deepEqual(await b.sync.policy(), set);
  // What b remembers is made another membership's, with a later number, and the folder's is taken over it.
  const entry = [...b.kv.map.keys()].find((k) => b.kv.map.get(k)?.includes('"policy"'))!;
  b.kv.map.set(entry, JSON.stringify({ ...JSON.parse(b.kv.map.get(entry)!), group: 'another-group', version: set.version + DAY }));
  assert.deepEqual(await b.sync.policy(), set);
  await provider.remove('t', `members/policy.${a.id}.json`);
  assert.deepEqual(await b.sync.policy(), set, 'remembered again from the folder');
});

test('a policy falls with its signer, and no earlier one is taken in its place', async () => {
  const { provider, clock, a, b, d } = await account();
  await a.sync.setPolicy({ memberDays: 366 });
  clock.t += 1000;
  const theirs = await d.sync.setPolicy({ memberDays: 30 });
  assert.deepEqual(await b.sync.policy(), theirs);
  clock.t += 1000;
  await a.sync.admitMember(d.id, 'basic');
  assert.deepEqual(await b.sync.policy(), DEFAULTS, 'not the founder\'s earlier one');
  assert.equal(names(provider, /^members\/policy\./).length, 2);
  // The founder's next sync signs the one it remembered again.
  await a.sync.syncAreas();
  assert.deepEqual(await b.sync.policy(), { ...theirs, version: clock.t, setBy: a.id });
});

test('the vector: a policy checks as the spec says, and no changed one does', async () => {
  const v = JSON.parse(readFileSync(new URL('./vectors/policy.json', import.meta.url), 'utf8'));
  const f = v.file;
  const signed = (x: typeof f) => verifyDeviceSignature(v.signingKey, Buffer.from(f.signature, 'base64url'), fields('policy', 1, x.group, x.version, x.by, x.policy));
  assert.equal(await signed(f), true);
  assert.equal(v.path, `members/policy.${f.by}.json`);
  assert.deepEqual(JSON.parse(f.policy), { memberDays: 30, placement: { on: 'every-device' }, areas: { photos: { on: 'spread', copies: 2 } } });
    for (const change of [{ group: 'x' }, { version: f.version + 1 }, { by: 'devB' }, { policy: f.policy.replace('30', '31') }, { policy: `${f.policy} ` }]) assert.equal(await signed({ ...f, ...change }), false);
});
